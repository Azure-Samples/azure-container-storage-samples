#!/usr/bin/env python3
"""Refresh public VM configuration snapshots using Azure's Resource SKUs API."""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen

from network_data import COMMIT, fetch_network_specs


ROOT = Path(__file__).resolve().parents[1]
SKU_SOURCE = "https://learn.microsoft.com/rest/api/compute/resource-skus/list"
PRICE_SOURCE = "https://prices.azure.com/api/retail/prices"
REGION_PATTERN = re.compile(r"[a-z][a-z0-9]{1,39}")
SIZE_PATTERN = re.compile(r"(Standard|Basic)_([A-Za-z]+)[0-9][A-Za-z0-9_-]*")


def azure_json(az, arguments, subscription=None):
    command = [az, *arguments, "--only-show-errors", "--output", "json"]
    if subscription:
        command.extend(["--subscription", subscription])
    result = subprocess.run(command, capture_output=True, text=True, timeout=600)
    if result.returncode:
        raise RuntimeError(f"Azure CLI failed: {result.stderr.strip()}")
    return json.loads(result.stdout)


def public_catalog(region):
    """Corroborate product names without publishing subscription-only previews."""
    query = urlencode({
        "api-version": "2023-01-01-preview",
        "$filter": f"serviceName eq 'Virtual Machines' and armRegionName eq '{region}'",
    })
    url = f"{PRICE_SOURCE}?{query}"
    names = set()
    visited = set()
    while url:
        parsed = urlsplit(url)
        if (parsed.scheme != "https" or parsed.hostname != "prices.azure.com" or
                parsed.port not in (None, 443) or parsed.username or parsed.password or url in visited):
            raise ValueError("Invalid or repeated public catalog pagination URL.")
        visited.add(url)
        for attempt in range(4):
            try:
                with urlopen(url, timeout=90) as response:
                    page = json.load(response)
                break
            except HTTPError as error:
                if error.code not in (429, 500, 502, 503, 504) or attempt == 3:
                    raise
                time.sleep(2 ** (attempt + 1))
        items = page.get("Items")
        if not isinstance(items, list):
            raise ValueError("The public catalog response has no Items array.")
        for item in items:
            if item.get("armRegionName") == region and item.get("armSkuName"):
                names.add(item["armSkuName"])
        url = page.get("NextPageLink")
    if not names:
        raise ValueError(f"No public VM catalog entries found for {region}. No files written.")
    return names


def number(capabilities, name):
    value = capabilities.get(name)
    if value is None or value == "":
        return None
    result = float(value)
    if not math.isfinite(result) or result < 0:
        raise ValueError(f"Invalid numeric capability: {name}")
    return int(result) if result.is_integer() else result


def boolean(capabilities, name):
    value = capabilities.get(name)
    if value is None:
        return None
    if str(value).lower() not in ("true", "false"):
        raise ValueError(f"Invalid boolean capability: {name}")
    return str(value).lower() == "true"


def normalize(sku, region, network_specs):
    name = sku["name"]
    match = SIZE_PATTERN.fullmatch(name)
    if not match:
        raise ValueError("Unrecognized public VM size naming format.")
    caps = {item["name"]: item["value"] for item in sku.get("capabilities", [])}
    total_mib = number(caps, "NvmeDiskSizeInMiB")
    per_disk_mib = number(caps, "NvmeSizePerDiskInMiB")
    temp_mib = number(caps, "MaxResourceVolumeMB")
    count = None
    if total_mib == 0:
        count = 0
    elif total_mib is not None and per_disk_mib:
        candidate = round(total_mib / per_disk_mib)
        if candidate > 0 and abs(total_mib - candidate * per_disk_mib) <= candidate:
            count = candidate
    network = network_specs.get(name)
    return {
        "name": name,
        "region": region,
        "series": f"{match[1]}_{match[2]}",
        "family": sku.get("family"),
        "vcpus": number(caps, "vCPUs"),
        "availableVcpus": number(caps, "vCPUsAvailable"),
        "memoryGiB": number(caps, "MemoryGB"),
        "localNvmeGiB": round(total_mib / 1024, 3) if total_mib is not None else None,
        "localNvmeDisks": count,
        "tempStorageGiB": round(temp_mib / 1024, 3) if temp_mib is not None else None,
        "networkMbps": network["networkMbps"] if network else None,
        "networkStatus": network["networkStatus"] if network else "unknown",
        "networkSources": network["networkSources"] if network else [],
        "maxNics": number(caps, "MaxNetworkInterfaces"),
        "acceleratedNetworking": boolean(caps, "AcceleratedNetworkingEnabled"),
        "rdma": boolean(caps, "RdmaEnabled"),
        "architecture": caps.get("CpuArchitectureType"),
        "maxDataDisks": number(caps, "MaxDataDiskCount"),
        "premiumStorage": boolean(caps, "PremiumIO"),
        "gpus": number(caps, "GPUs"),
    }


def build_region(skus, region, display_name, public_names, specs, updated):
    groups = defaultdict(list)
    seen = set()
    api_count = 0
    omitted = 0
    for sku in skus:
        if (sku.get("resourceType") != "virtualMachines" or
                region not in (location.lower() for location in sku.get("locations", []))):
            continue
        api_count += 1
        if sku.get("name") not in public_names:
            omitted += 1
            continue
        record = normalize(sku, region, specs)
        if record["name"] in seen:
            raise ValueError("Duplicate VM size returned by the SKU API.")
        seen.add(record["name"])
        groups[record["series"]].append(record)
    if not groups:
        raise ValueError(f"No corroborated VM SKUs found in {region}. No files written.")
    documents = {}
    entries = []
    for series, sizes in sorted(groups.items()):
        sizes.sort(key=lambda size: size["name"])
        relative = f"{region}/{series}.json"
        documents[relative] = {
            "schemaVersion": 2, "region": region, "series": series,
            "updatedAt": updated, "source": SKU_SOURCE, "sizes": sizes,
        }
        entries.append({"name": series, "path": relative, "count": len(sizes)})
    metadata = {
        "name": region, "displayName": display_name, "updatedAt": updated,
        "count": len(seen), "apiSkuCount": api_count, "unlistedSkuCount": omitted,
        "series": entries,
    }
    return metadata, documents


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, suffix=".tmp",
                                         encoding="utf-8", newline="\n", delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(value, handle, indent=2, ensure_ascii=True, allow_nan=False)
            handle.write("\n")
        os.replace(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--regions", nargs="+", default=["eastus"], help="Azure region names.")
    parser.add_argument("--subscription", help="Subscription name or ID; never written to data.")
    parser.add_argument("--az", default="az", help="Azure CLI executable.")
    parser.add_argument("--output", type=Path, default=ROOT / "site" / "data")
    parser.add_argument("--network-revision", help="Pin Microsoft network documentation to a full Git commit SHA.")
    args = parser.parse_args(argv)
    regions = sorted(set(args.regions))
    if not all(REGION_PATTERN.fullmatch(region) for region in regions):
        parser.error("Use Azure region identifiers, for example eastus or westeurope.")
    if args.network_revision and not COMMIT.fullmatch(args.network_revision):
        parser.error("--network-revision requires a full lowercase Git commit SHA.")
    az = shutil.which(args.az)
    if not az:
        parser.error("Azure CLI was not found. Install Azure CLI or pass --az PATH.")
    account = azure_json(az, ["account", "show"], args.subscription)
    if account["environmentName"] != "AzureCloud":
        raise ValueError("This public catalog sample currently supports AzureCloud only.")
    locations = azure_json(az, [
        "rest", "--method", "get", "--url",
        f"https://management.azure.com/subscriptions/{account['id']}/locations?api-version=2022-12-01",
    ])["value"]
    display_names = {item["name"]: item["displayName"] for item in locations}
    for region in regions:
        if region not in display_names:
            parser.error(f"Region {region} is not present in the selected subscription's location list.")
    updated = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    output = args.output.resolve()
    manifest_path = output / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {
        "schemaVersion": 1, "regions": [],
    }
    if manifest.get("schemaVersion") != 1 or not isinstance(manifest.get("regions"), list):
        raise ValueError("Unsupported existing data manifest.")
    specs = fetch_network_specs(args.network_revision)
    metadata = {entry["name"]: entry for entry in manifest["regions"]}
    pending = {}
    for region in regions:
        print(f"Fetching all {region} VM SKUs and corroborating public product names...", flush=True)
        skus = azure_json(az, [
            "vm", "list-skus", "--location", region,
            "--resource-type", "virtualMachines", "--all",
        ], args.subscription)
        public_names = public_catalog(region)
        entry, documents = build_region(skus, region, display_names[region], public_names, specs, updated)
        metadata[region] = entry
        pending.update(documents)
        print(f"{region}: {entry['count']} public sizes; {entry['unlistedSkuCount']} unlisted SKUs omitted.", flush=True)
        statuses = defaultdict(int)
        for document in documents.values():
            for size in document["sizes"]:
                statuses[size["networkStatus"]] += 1
        print(f"Network coverage: {dict(sorted(statuses.items()))}.", flush=True)
    for relative, document in pending.items():
        atomic_json(output / relative, document)
    manifest.update({
        "updatedAt": updated, "skuSource": SKU_SOURCE, "publicCatalogSource": PRICE_SOURCE,
        "regions": [
            {key: metadata[name][key] for key in ("name", "displayName", "updatedAt", "count", "series")}
            for name in sorted(metadata)
        ],
    })
    atomic_json(manifest_path, manifest)
    print(f"Updated {len(regions)} region(s). Review the generated data before publishing.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.TimeoutExpired, URLError) as error:
        print(f"Refresh failed: {error}", file=sys.stderr)
        sys.exit(1)
