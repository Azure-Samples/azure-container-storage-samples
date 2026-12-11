# DACS Azure VM explorer

Use this static sample to shortlist Azure virtual machine sizes for DACS cache servers. Compare vCPUs, memory, local NVMe capacity and disk count, and documented network bandwidth. The sample does not certify DACS support or promise deployment availability or performance.

## What you can do

- Filter by region, VM series, size name, and minimum hardware requirements.
- Choose columns and sort every configuration column numerically or alphabetically. Unknown values sort last in both directions. Qualified and conflicting bandwidth figures sort after exact numbers.
- Compare up to four VM sizes, export the filtered view to CSV, and share a URL that preserves filters, columns, and sorting.
- Inspect each VM's network source rows, pinned source revision, and retrieval time.

The original design uses a navy header, teal accents, neutral surfaces, system fonts, a filter sidebar, and a dense comparison table. It supports keyboard navigation, visible focus, screen-reader status announcements, and narrow screens. It does not load external scripts, fonts, analytics, or services in the browser.

## Files

```text
azure_vm_configs/
  AGENT.md
  jobs/
    update_vm_data.py
    network_data.py
    deploy_static_site.py
  site/
    index.html
    404.html
    assets/
    data/
      manifest.json
      eastus/
        Standard_L.json
        ...
```

Only deploy `site/`. Keep credentials, raw API responses, deployment identifiers, and local test artifacts outside this directory tree.

## Run locally

You need a current browser and Python 3.10 or later. You do not need packages, a build step, or Azure credentials to view the bundled snapshot.

From this sample's directory, run:

```console
python -m http.server 8000 --bind 127.0.0.1 --directory site
```

Open `http://localhost:8000`. You can also open `site/index.html` with an HTTP-based HTML preview extension, such as VS Code Live Preview. Direct `file://` access cannot fetch the regional JSON files; the page displays instructions instead of partial or empty results.

## Refresh VM configurations

Install [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) and sign in to an Azure public-cloud subscription with permission to read Microsoft.Compute SKUs and subscription locations:

```console
az login
python jobs/update_vm_data.py --subscription YOUR_SUBSCRIPTION_ID --regions eastus
```

Refresh multiple regions in one run:

```console
python jobs/update_vm_data.py --subscription YOUR_SUBSCRIPTION_ID --regions eastus westus2 westeurope
```

Use `--az PATH` if Azure CLI is not on your executable search path. Use `--output PATH` to generate a separate data directory for inspection. You do not need to install Python packages. The job never changes your default subscription.

The job also retrieves public Microsoft VM network tables. It uses Python's standard library, not GitHub CLI or browser scraping. By default, it resolves the public documentation repository's current `main` commit once, then pins every source request to that revision. To reproduce a documentation snapshot, pass `--network-revision YOUR_40_CHARACTER_COMMIT_SHA`. Azure inventory and public catalog results still reflect the time of the new API requests.

The importer makes two anonymous GitHub API requests per run, or one when you supply a revision, plus raw document requests. GitHub rate limits and Internet connectivity apply. A failed request, truncated tree, or unexpected Network table format fails the refresh explicitly before it writes new data. The job warns about pages without a supported single-bandwidth table, including recognized NIC-only and multi-fabric tables. These pages do not provide an imported outbound figure. Do not treat successful partial source coverage as complete coverage of every Azure VM size.

The job calls `az vm list-skus --resource-type virtualMachines --all`, which uses the [Azure Resource SKUs API](https://learn.microsoft.com/rest/api/compute/resource-skus/list) and follows its pagination through Azure CLI. It matches API location names case-insensitively and writes lowercase region identifiers. It includes restricted SKUs rather than treating subscription restrictions as hardware differences. For publication safety, it corroborates product names against the anonymous [Azure Retail Prices API](https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices), follows every catalog page, and excludes names that are not publicly listed. It does not save prices. This public catalog is a publication gate, not a pricing feature.

The snapshot contains every corroborated VM size returned for the requested region in the collecting subscription. It is not a universal Azure inventory: private previews, products absent from the public catalog, and products not returned to that subscription are excluded. The manifest reports only the included public size count. The job reports the number of unlisted SKUs to your local terminal, not to the website or generated files.

Each broad VM series has one file, such as `site/data/eastus/Standard_L.json`. A series is the prefix before the first digit in the size name, so Standard_L includes multiple L-series generations. Every file contains `schemaVersion`, `region`, `series`, `updatedAt` in UTC, `source`, and a `sizes` array. Newly generated series files use schema version 2; the manifest remains version 1. The page also reads older version 1 series files and labels their manual network review dates as legacy provenance.

The manifest lists available regions and files; refreshes preserve regions you did not request. Unreferenced old series files are not loaded by the page. A failed fetch or validation does not start writing a new snapshot. Files are replaced atomically, and the manifest is written last. Back up the data before refreshing if you need rollback.

### Interpret the fields

| Field | Meaning |
| --- | --- |
| vCPUs | The API's `vCPUs`; available vCPUs are a separate optional column for constrained-core sizes. |
| Memory | `MemoryGB`, displayed in GiB as used by Azure VM specifications. |
| Local NVMe capacity | `NvmeDiskSizeInMiB / 1024`, summed across the local NVMe disks by the API. |
| Local NVMe disk count | Total NVMe capacity divided by `NvmeSizePerDiskInMiB`, only when the rounded count is consistent within MiB rounding. |
| Temp resource disk | `MaxResourceVolumeMB / 1024`; this is not a substitute for reported local NVMe capacity. |
| Expected outbound bandwidth | Exact per-size figures imported from Microsoft documentation, normalized to Mbps and aggregated across the VM's NICs. This is not a measured throughput result. |

`null` means no exact numeric value is available, not zero or unsupported. The refresh job does not infer local NVMe from a VM name, a managed-disk NVMe controller, or a generic temporary disk. Minimum filters exclude unknown values. Bandwidth minimum filters also exclude qualified and conflicting figures. CSV exports leave unknown fields empty but preserve qualified text, conflicts, status, and source metadata when you include the bandwidth column.

### Network data sources and qualifications

The SKU API does not consistently expose network bandwidth. The refresh job imports per-size **Network** tables from the [public Microsoft VM documentation source](https://github.com/MicrosoftDocs/azure-compute-docs/tree/main/articles/virtual-machines/sizes) and joins only exact SKU names. It does not infer values from vCPU count, NIC count, a similar VM name, or a series-wide maximum. Backend RDMA tables remain separate and do not supply the outbound bandwidth column.

Each version 2 record has:

- `networkMbps`: a positive numeric value only for an unambiguous exact figure; otherwise `null`.
- `networkStatus`: `exact`, `qualified`, `conflict`, or `unknown`.
- `networkSources`: the matching source facts. Each fact preserves its original `text` and `unit`, normalized `mbps` when exact, Microsoft Learn `source`, pinned GitHub `document` row, `commit`, and UTC `fetchedAt`.

The importer accepts documented bit-rate units Mbps, Mb/s, Gbps, and Gb/s, and normalizes exact numbers to Mbps. It does not confuse MB/s with Mb/s. For example, a qualified `16,000+` figure remains qualified rather than becoming an exact maximum or a guaranteed minimum. If sources disagree, the record preserves every source and leaves the numeric value unresolved. Source typos or unmatched legacy sizes remain unknown; the importer does not silently correct names.

Select a VM name to inspect provenance and the reason a value is qualified, conflicting, or unknown. A retrieval timestamp records an automated import, not a human review or performance measurement. The former hand-maintained `--network-specs` input is replaced by automatic imports and the optional `--network-revision` pin.

Pinned source row links open the public GitHub Markdown source view (`?plain=1#L...`) so the referenced line is visible without signing in. The page also corrects links from older snapshots when loading them, including links in CSV exports. The pinned commit, source path, and line number remain unchanged.

The network facts are attributed to Microsoft documentation under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The importer extracts factual table cells, normalizes exact bit rates, and does not bundle documentation prose or author metadata.

Expected bandwidth is aggregate outbound traffic across all NICs, not per-NIC bandwidth or guaranteed application throughput. Benchmark your workload and verify current [network bandwidth guidance](https://learn.microsoft.com/azure/virtual-network/virtual-machine-network-throughput). For measured network throughput, use [Microsoft NTTTCP](https://learn.microsoft.com/troubleshoot/azure/virtual-network/virtual-network-bandwidth-testing) on representative configurations, then test the DACS workload separately. Local disks are ephemeral; plan for cache loss and recovery.

## Deploy to Azure Storage

You need an existing general-purpose v2 storage account with public network access for the intended audience. The commands in this section create billable resources if you use the optional creation step. Storage account names must be globally unique and contain 3-24 lowercase letters and digits. Hyphens are not allowed.

Optional: create a resource group and a dedicated account. Replace the example account name and subscription placeholder:

```console
az group create --name vm-explorer-rg --location eastus --subscription YOUR_SUBSCRIPTION_ID
az storage account create --name YOUR_UNIQUE_ACCOUNT_NAME --resource-group vm-explorer-rg --location eastus --kind StorageV2 --sku Standard_LRS --https-only true --min-tls-version TLS1_2 --allow-blob-public-access false --subscription YOUR_SUBSCRIPTION_ID
```

Give the deploying identity **Storage Blob Data Contributor** on the dedicated account. Role assignments can take several minutes to propagate. The deploy job uses Microsoft Entra authentication; it does not request or save account keys or SAS tokens.

```console
python jobs/deploy_static_site.py --account YOUR_UNIQUE_ACCOUNT_NAME --subscription YOUR_SUBSCRIPTION_ID
az storage account show --name YOUR_UNIQUE_ACCOUNT_NAME --resource-group vm-explorer-rg --subscription YOUR_SUBSCRIPTION_ID --query primaryEndpoints.web --output tsv
```

The deployment job enables static website hosting with `index.html` and `404.html`, uploads only `site/`, sets explicit MIME types, disables stale browser caching with `Cache-Control: no-cache`, and uploads the manifest last. It overwrites matching website blobs but does not delete unrelated blobs. Use a dedicated account or review the target before running it. Retry after an interrupted deployment, then check the region loads without an inconsistent-snapshot error.

Azure Storage's static website endpoint serves these files anonymously, even when ordinary blob anonymous access is disabled. Never put secrets in `site/`. HTTPS is required in the creation example. For custom domains, access controls, or additional HTTP response headers, consider Azure Front Door separately.

### Check a deployment

1. Open the account's `primaryEndpoints.web` URL.
2. Verify the region, refresh timestamp, and size count.
3. Filter to Standard_L and inspect Standard_L8s_v3. If present in your snapshot, it should report 8 vCPUs, 64 GiB of memory, one local NVMe disk, and a sourced network specification.
4. Sort a numeric column in both directions, hide and restore a column, compare two sizes, and export CSV.
5. Test a narrow viewport and keyboard navigation. Check the browser console and network panel for errors.
6. Confirm only public configurations are present. Review the upstream diff before publishing.

## Publication and maintenance

The generated files use explicit hardware-field and regional-metadata allowlists. They exclude subscription and tenant IDs, resource IDs, restrictions, user identities, tokens, raw API responses, and counts of unlisted products. The public catalog gate also avoids publishing subscription-only product names. Credentials are used only by your local Azure CLI.

Do not add deployment-specific account names, subscription IDs, internal URLs, customer information, logs, or local execution paths to this sample. Review generated content before you publish it. Do not copy code, styles, or datasets from third-party VM comparison websites.

Possible future enhancements include additional reviewed source formats for unmatched legacy sizes, public pricing as a separately labeled data source, capacity-planning inputs for replication and headroom, and automated scheduled refreshes with review before publication. None of these should turn hardware metadata into a DACS support or performance guarantee.