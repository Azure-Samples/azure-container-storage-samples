"""Import per-size network facts from public Microsoft documentation."""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import html
import json
import math
import re
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


REPOSITORY = "MicrosoftDocs/azure-compute-docs"
PREFIX = "articles/virtual-machines/sizes/"
COMMIT = re.compile(r"[0-9a-f]{40}")
SIZE = re.compile(r"(?:Standard|Basic)_[A-Za-z0-9][A-Za-z0-9_-]*")


def fetch_text(url):
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc not in
            {"api.github.com", "raw.githubusercontent.com"}):
        raise ValueError("Unexpected documentation source URL.")
    request = Request(url, headers={"User-Agent": "dacs-vm-explorer"})
    for attempt in range(4):
        try:
            with urlopen(request, timeout=90) as response:
                return response.read().decode("utf-8")
        except HTTPError as error:
            if error.code not in (429, 500, 502, 503, 504) or attempt == 3:
                raise
            time.sleep(2 ** (attempt + 1))


def parse_network_table(path, text, revision, fetched_at):
    in_network = False
    network_level = 0
    bandwidth_index = None
    unit = None
    facts = []
    section_found = False
    header_found = False
    unavailable_table = False
    for line_number, line in enumerate(text.splitlines(), 1):
        heading = re.match(r"^(#{1,6})\s+", line)
        if heading:
            if "#tab/sizenetwork" in line:
                in_network = section_found = True
                network_level = len(heading[1])
                bandwidth_index = None
                unavailable_table = False
            elif in_network and len(heading[1]) <= network_level:
                in_network = False
                bandwidth_index = None
        if not in_network or not line.strip().startswith("|"):
            continue
        cells = [html.unescape(cell.strip()) for cell in line.strip().strip("|").split("|")]
        if not any(cells):
            continue
        if cells[0].lower() == "size name":
            candidates = [index for index, cell in enumerate(cells) if "bandwidth" in cell.lower()]
            nic_only = len(cells) == 2 and "nics" in cells[1].lower()
            multiple_fabrics = (any("front-end" in cell.lower() for cell in cells) and
                                any("scale-up" in cell.lower() for cell in cells))
            if (not candidates and nic_only) or (len(candidates) > 1 and multiple_fabrics):
                unavailable_table = True
                continue
            if len(candidates) != 1:
                raise ValueError(f"Ambiguous network header in {path}:{line_number}.")
            bandwidth_index = candidates[0]
            if not re.match(r"^(?:Max(?:\s+Network)?\s+Bandwidth|Expected\s+Network\s+(?:Bandwidth|Performance))\b",
                            cells[bandwidth_index], re.IGNORECASE):
                raise ValueError(f"Unsupported outbound bandwidth header in {path}:{line_number}.")
            match = re.search(r"\((M|G)b(?:ps|/s)\)", re.sub(r"\s+", "", cells[bandwidth_index]))
            if not match:
                raise ValueError(f"Unsupported network unit in {path}:{line_number}.")
            unit = f"{match[1]}bps"
            header_found = True
            continue
        if all(re.fullmatch(r"[:\-\s]+", cell) for cell in cells):
            continue
        if unavailable_table:
            continue
        if bandwidth_index is None or len(cells) <= bandwidth_index:
            raise ValueError(f"Unexpected network table layout in {path}:{line_number}.")
        name = cells[0].replace("\\_", "_")
        name = re.sub(r"<sup>.*?</sup>", "", name).strip("* ")
        if not SIZE.fullmatch(name):
            raise ValueError(f"Unexpected VM name in {path}:{line_number}.")
        raw = cells[bandwidth_index]
        if not raw or len(raw) > 200:
            raise ValueError(f"Missing or invalid network value in {path}:{line_number}.")
        scalar = re.fullmatch(r"(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]+)?", raw)
        mbps = float(raw.replace(",", "")) * (1000 if unit == "Gbps" else 1) if scalar else None
        if mbps is not None and (not math.isfinite(mbps) or mbps <= 0):
            raise ValueError(f"Invalid network bandwidth in {path}:{line_number}.")
        facts.append((name, {
            "mbps": mbps, "text": raw, "unit": unit,
            "source": "https://learn.microsoft.com/azure/" + path.removeprefix("articles/").removesuffix(".md"),
            "document": f"https://github.com/{REPOSITORY}/blob/{revision}/{path}?plain=1#L{line_number}",
            "commit": revision, "fetchedAt": fetched_at,
        }))
    if section_found and not unavailable_table and (not header_found or not facts):
        raise ValueError(f"No supported per-size network table found in {path}.")
    return facts


def merge_network_facts(facts):
    grouped = defaultdict(list)
    for name, fact in facts:
        grouped[name].append(fact)
    specs = {}
    for name, sources in sorted(grouped.items()):
        signatures = {
            (source["mbps"], None, None) if source["mbps"] is not None else
            (None, source["text"], source["unit"])
            for source in sources
        }
        status = "conflict" if len(signatures) > 1 else "qualified" if sources[0]["mbps"] is None else "exact"
        specs[name] = {
            "networkMbps": sources[0]["mbps"] if status == "exact" else None,
            "networkStatus": status,
            "networkSources": sources,
        }
    return specs


def fetch_network_specs(revision=None):
    if revision is None:
        revision = json.loads(fetch_text(f"https://api.github.com/repos/{REPOSITORY}/commits/main"))["sha"]
    if not isinstance(revision, str) or not COMMIT.fullmatch(revision):
        raise ValueError("The documentation revision must be a full lowercase Git commit SHA.")
    tree = json.loads(fetch_text(f"https://api.github.com/repos/{REPOSITORY}/git/trees/{revision}?recursive=1"))
    if tree.get("truncated") or not isinstance(tree.get("tree"), list):
        raise ValueError("The documentation tree is incomplete. No data will be written.")
    paths = sorted(entry["path"] for entry in tree["tree"]
                   if entry.get("type") == "blob" and entry["path"].startswith(PREFIX)
                   and entry["path"].endswith("-series.md"))
    if not paths or any(not re.fullmatch(r"[a-z0-9/-]+\.md", path) or ".." in path for path in paths):
        raise ValueError("No valid public VM series source paths were found.")
    fetched_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    print(f"Importing network tables from {len(paths)} public series pages at {revision}...", flush=True)

    def fetch(path):
        text = fetch_text(f"https://raw.githubusercontent.com/{REPOSITORY}/{revision}/{path}")
        return path, parse_network_table(path, text, revision, fetched_at)

    facts = []
    unsupported = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        for path, rows in pool.map(fetch, paths):
            facts.extend(rows)
            if not rows:
                unsupported.append(path)
    if not facts:
        raise ValueError("No per-size network facts were imported.")
    if unsupported:
        print(f"Network coverage warning: {len(unsupported)} series pages have no supported single-bandwidth table "
              "(for example, NIC-only or multi-fabric tables).", flush=True)
    return merge_network_facts(facts)
