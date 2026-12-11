"use strict";

(() => {
  const columns = [
    {key: "name", label: "VM size", type: "text"},
    {key: "vcpus", label: "vCPUs", type: "number"},
    {key: "memoryGiB", label: "Memory (GiB)", type: "number"},
    {key: "localNvmeGiB", label: "Local NVMe (GiB)", type: "number"},
    {key: "localNvmeDisks", label: "NVMe disks", type: "number"},
    {key: "networkMbps", label: "Expected outbound bandwidth (Mbps)", type: "number"},
    {key: "series", label: "Series", type: "text"},
    {key: "family", label: "SKU family", type: "text"},
    {key: "region", label: "Region", type: "text"},
    {key: "availableVcpus", label: "Available vCPUs", type: "number"},
    {key: "tempStorageGiB", label: "Temp resource disk (GiB)", type: "number"},
    {key: "maxNics", label: "Max NICs", type: "number"},
    {key: "acceleratedNetworking", label: "Accelerated networking", type: "boolean"},
    {key: "rdma", label: "RDMA", type: "boolean"},
    {key: "architecture", label: "CPU architecture", type: "text"},
    {key: "maxDataDisks", label: "Max data disks", type: "number"},
    {key: "premiumStorage", label: "Premium storage", type: "boolean"},
    {key: "gpus", label: "GPUs", type: "number"},
  ];
  const defaults = columns.slice(0, 6).map(column => column.key);
  const filterIds = ["search", "series", "min-cpu", "min-memory", "min-nvme", "min-network", "nvme-only", "accelerated-only"];
  const numericFilters = {"min-cpu": "vcpus", "min-memory": "memoryGiB", "min-nvme": "localNvmeGiB", "min-network": "networkMbps"};
  const params = new URLSearchParams(location.search);
  const $ = id => document.getElementById(id);
  const formatNumber = new Intl.NumberFormat("en-US", {maximumFractionDigits: 2});
  const collator = new Intl.Collator("en", {numeric: true, sensitivity: "base"});
  const requestedColumns = (params.get("columns") || defaults.join(",")).split(",");
  let visible = columns.filter(column => column.key === "name" || requestedColumns.includes(column.key));
  let sortKey = columns.some(column => column.key === params.get("sort")) ? params.get("sort") : "name";
  let descending = params.get("direction") === "desc";
  let manifest;
  let regionData;
  let records = [];
  let filtered = [];
  let page = 1;
  let loaded = false;
  let request;
  const selected = new Set();

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function display(value) {
    if (value === null || value === undefined) return "Unknown";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    return typeof value === "number" ? formatNumber.format(value) : String(value);
  }

  function networkDisplay(size) {
    if (size.networkStatus === "exact") return display(size.networkMbps);
    if (size.networkStatus === "conflict") return "Conflicting sources";
    if (size.networkStatus === "qualified") {
      const source = size.networkSources[0];
      return `${source.text}${source.unit === "Gbps" ? " Gbps" : ""} (qualified)`;
    }
    return "Unknown";
  }

  function columnDisplay(size, column) {
    return column.key === "networkMbps" ? networkDisplay(size) : display(size[column.key]);
  }

  function upgradeLegacySize(size) {
    return {
      ...size,
      networkStatus: size.networkMbps === null || size.networkMbps === undefined ? "unknown" : "exact",
      networkSources: size.networkSource ? [{
        mbps: size.networkMbps, text: String(size.networkMbps), unit: "Mbps",
        source: size.networkSource, reviewedAt: size.networkReviewedAt,
      }] : [],
    };
  }

  function fail(error) {
    $("error").textContent = `${error.message} Check the bundled data files and serve the site over HTTP(S), then reload.`;
    $("error").hidden = false;
    $("status").textContent = "The inventory could not be loaded. No partial results are shown.";
    renderRows();
  }

  async function getJson(path, signal) {
    const response = await fetch(path, {signal, cache: "no-cache"});
    if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status}).`);
    return response.json();
  }

  function validateSize(size, entry, region, legacy) {
    if (!size || !/^(Standard|Basic)_[A-Za-z0-9_-]+$/.test(size.name) ||
        size.region !== region || size.series !== entry.name) {
      throw new Error("A VM record does not match its series or region.");
    }
    for (const column of columns) {
      const value = size[column.key];
      if (value === null || value === undefined) continue;
      if (column.type === "number" && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
        throw new Error(`Invalid numeric data in ${column.label}.`);
      }
      if (column.type === "boolean" && typeof value !== "boolean") throw new Error("Invalid feature data.");
      if (column.type === "text" && typeof value !== "string") throw new Error("Invalid text data.");
    }
    if (!["exact", "qualified", "conflict", "unknown"].includes(size.networkStatus) || !Array.isArray(size.networkSources)) {
      throw new Error("Invalid network data status.");
    }
    const sources = size.networkSources;
    for (const source of sources) {
      const url = new URL(source.source);
      if (url.origin !== "https://learn.microsoft.com" || url.username || url.password ||
          typeof source.text !== "string" || !source.text || source.text.length > 200 ||
          !["Mbps", "Gbps"].includes(source.unit) ||
          (source.mbps !== null && (typeof source.mbps !== "number" || !Number.isFinite(source.mbps) || source.mbps <= 0))) {
        throw new Error("Invalid network provenance.");
      }
      if (legacy) {
        if (!Number.isFinite(Date.parse(source.reviewedAt))) throw new Error("Invalid legacy network review date.");
      } else {
        if (!/^[0-9a-f]{40}$/.test(source.commit) || !Number.isFinite(Date.parse(source.fetchedAt)) ||
            !source.document?.startsWith(`https://github.com/MicrosoftDocs/azure-compute-docs/blob/${source.commit}/articles/virtual-machines/sizes/`)) {
          throw new Error("Invalid network source revision or retrieval date.");
        }
        const documentUrl = new URL(source.document);
        documentUrl.searchParams.set("plain", "1");
        source.document = documentUrl.href;
      }
    }
    const signatures = new Set(sources.map(source => source.mbps === null
      ? JSON.stringify([null, source.text, source.unit]) : String(source.mbps)));
    if ((size.networkStatus === "exact" && (!(size.networkMbps > 0) || !sources.length ||
          sources.some(source => source.mbps !== size.networkMbps))) ||
        (size.networkStatus !== "exact" && size.networkMbps !== null) ||
        (size.networkStatus === "unknown" && sources.length !== 0) ||
        (size.networkStatus === "qualified" && (signatures.size !== 1 || sources.some(source => source.mbps !== null))) ||
        (size.networkStatus === "conflict" && signatures.size < 2)) {
      throw new Error("Network values do not match their source status.");
    }
  }

  function updateUrl() {
    const url = new URL(location.href);
    url.search = "";
    url.searchParams.set("region", $("region").value);
    for (const id of filterIds) {
      const input = $(id);
      if (input.type === "checkbox") {
        if (input.checked) url.searchParams.set(id, "1");
      } else if (input.value) url.searchParams.set(id, input.value);
    }
    url.searchParams.set("columns", visible.map(column => column.key).join(","));
    url.searchParams.set("sort", sortKey);
    url.searchParams.set("direction", descending ? "desc" : "asc");
    history.replaceState(null, "", url);
  }

  function renderColumnPicker() {
    $("columns").replaceChildren(element("legend", "Visible columns"));
    for (const column of columns) {
      const label = element("label", undefined, "check");
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.value = column.key;
      checkbox.checked = visible.includes(column);
      checkbox.disabled = column.key === "name";
      checkbox.addEventListener("change", () => {
        const checked = [...$("columns").querySelectorAll("input:checked")].map(input => input.value);
        visible = columns.filter(item => checked.includes(item.key));
        render();
      });
      label.append(checkbox, document.createTextNode(column.label));
      $("columns").append(label);
    }
  }

  function comparator(left, right) {
    const a = left[sortKey];
    const b = right[sortKey];
    const aMissing = a === null || a === undefined;
    const bMissing = b === null || b === undefined;
    if (aMissing !== bMissing) return aMissing ? 1 : -1;
    let order = 0;
    if (!aMissing) order = typeof a === "string" ? collator.compare(a, b) : Number(a) - Number(b);
    return order ? order * (descending ? -1 : 1) : collator.compare(left.name, right.name);
  }

  function matches(size) {
    if ($("series").value && size.series !== $("series").value) return false;
    if ($("search").value && !size.name.toLowerCase().includes($("search").value.trim().toLowerCase())) return false;
    for (const [id, key] of Object.entries(numericFilters)) {
      if ($(id).value !== "" && (size[key] === null || size[key] === undefined || size[key] < Number($(id).value))) return false;
    }
    if ($("nvme-only").checked && !(size.localNvmeGiB > 0)) return false;
    return !$("accelerated-only").checked || size.acceleratedNetworking === true;
  }

  function renderHead() {
    const row = element("tr");
    row.append(element("th", "Compare"));
    for (const column of visible) {
      const th = element("th");
      th.scope = "col";
      th.setAttribute("aria-sort", sortKey === column.key ? (descending ? "descending" : "ascending") : "none");
      const button = element("button", `${column.label} ${sortKey === column.key ? (descending ? "\u2193" : "\u2191") : "\u2195"}`);
      button.type = "button";
      button.dataset.sort = column.key;
      button.setAttribute("aria-label", `Sort by ${column.label}`);
      button.addEventListener("click", () => {
        descending = sortKey === column.key ? !descending : false;
        sortKey = column.key;
        page = 1;
        render();
        $("table-head").querySelector(`[data-sort="${column.key}"]`).focus();
      });
      th.append(button);
      row.append(th);
    }
    $("table-head").replaceChildren(row);
  }

  function renderRows() {
    const limit = Number($("page-size").value);
    const start = (page - 1) * limit;
    const rows = document.createDocumentFragment();
    for (const size of filtered.slice(start, start + limit)) {
      const row = element("tr", undefined, selected.has(size.name) ? "selected" : "");
      const checkCell = element("td");
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.checked = selected.has(size.name);
      checkbox.disabled = selected.size >= 4 && !checkbox.checked;
      checkbox.setAttribute("aria-label", `Compare ${size.name}`);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selected.add(size.name);
        else selected.delete(size.name);
        render();
        $("table-body").querySelector(`input[aria-label="Compare ${size.name}"]`).focus();
      });
      checkCell.append(checkbox);
      row.append(checkCell);
      for (const column of visible) {
        const value = size[column.key];
        const td = element("td");
        if (column.key === "name") {
          const button = element("button", size.name, "size-link");
          button.type = "button";
          button.addEventListener("click", () => showDetails(size));
          td.append(button);
        } else {
          td.textContent = columnDisplay(size, column);
          if (value === null || value === undefined) td.className = "unknown";
          if (column.key === "networkMbps" && size.networkStatus !== "exact") {
            td.title = "Only exact figures participate in numeric bandwidth filters. Select the VM name to inspect sources.";
          }
          if (column.key === "localNvmeGiB" && value > 0) td.className = "nvme-value";
        }
        row.append(td);
      }
      rows.append(row);
    }
    if (!rows.childNodes.length) {
      const row = element("tr");
      const emptyText = loaded ? "No VM sizes match these filters. Try reducing a minimum or resetting your view."
        : $("error").hidden ? "Loading the regional inventory..." : "VM inventory unavailable. Resolve the data error and reload.";
      const cell = element("td", emptyText, "empty-state");
      cell.colSpan = visible.length + 1;
      row.append(cell);
      rows.append(row);
    }
    $("table-body").replaceChildren(rows);
    $("page-info").textContent = filtered.length ? `${start + 1}-${Math.min(start + limit, filtered.length)} of ${formatNumber.format(filtered.length)} sizes` : "0 sizes";
    $("previous").disabled = page <= 1;
    $("next").disabled = start + limit >= filtered.length;
  }

  function renderComparison() {
    $("comparison").hidden = selected.size === 0;
    const shortlist = records.filter(size => selected.has(size.name));
    const head = element("thead");
    const names = element("tr");
    names.append(element("th", "Configuration"));
    for (const size of shortlist) {
      const th = element("th", size.name);
      th.scope = "col";
      const remove = element("button", "Remove", "button");
      remove.type = "button";
      remove.setAttribute("aria-label", `Remove ${size.name} from comparison`);
      remove.addEventListener("click", () => {
        selected.delete(size.name);
        render();
      });
      th.append(remove);
      names.append(th);
    }
    head.append(names);
    const body = element("tbody");
    for (const column of columns.filter(item => item.key !== "name" && item.key !== "family")) {
      const row = element("tr");
      const th = element("th", column.label);
      th.scope = "row";
      row.append(th);
      for (const size of shortlist) row.append(element("td", columnDisplay(size, column)));
      body.append(row);
    }
    $("comparison-table").replaceChildren(head, body);
    $("results-caption").textContent = selected.size ? `${selected.size} of 4 selected. Compare your shortlist below the table.` : "Select up to four sizes to compare.";
  }

  function render() {
    const valid = $("filters").checkValidity();
    filtered = valid ? records.filter(matches).sort(comparator) : [];
    const limit = Number($("page-size").value);
    page = Math.max(1, Math.min(page, Math.ceil(filtered.length / limit)));
    $("matching-count").textContent = formatNumber.format(filtered.length);
    $("nvme-count").textContent = formatNumber.format(filtered.filter(size => size.localNvmeGiB > 0).length);
    $("total-count").textContent = `of ${formatNumber.format(records.length)} public sizes in this region`;
    if (loaded) {
      const networkCounts = Object.fromEntries(["exact", "qualified", "conflict", "unknown"].map(
        status => [status, filtered.filter(size => size.networkStatus === status).length]));
      $("status").textContent = valid
        ? `${formatNumber.format(filtered.length)} matching sizes. Network figures: ${formatNumber.format(networkCounts.exact)} exact, ${networkCounts.qualified} qualified, ${networkCounts.conflict} conflicting, ${formatNumber.format(networkCounts.unknown)} unknown. Only publicly listed product names are included.`
        : "Enter non-negative numbers for minimum requirements.";
    }
    $("export").disabled = !filtered.length;
    renderHead();
    renderRows();
    renderComparison();
    if (loaded) updateUrl();
  }

  function showDetails(size) {
    $("dialog-title").textContent = size.name;
    const dl = element("dl");
    for (const column of columns.filter(item => item.key !== "name")) {
      dl.append(element("dt", column.label), element("dd", columnDisplay(size, column)));
    }
    const note = element("p", "Hardware fields come from the Azure Resource SKUs API. Unknown values were not reported or could not be derived reliably.");
    const network = element("section");
    network.append(element("h3", "Network provenance"));
    const explanations = {
      exact: "Matching sources provide an exact documented figure. This is expected aggregate outbound bandwidth across all NICs, not guaranteed application throughput.",
      qualified: "The documentation qualifies this value. The original wording is preserved; no exact bandwidth is assumed. Numeric minimum filters exclude this value.",
      conflict: "Public documentation sources disagree. No bandwidth value is selected. Numeric minimum filters exclude this size until the sources are resolved.",
      unknown: "No supported per-size network specification matched this exact SKU name. Unknown does not mean zero.",
    };
    network.append(element("p", explanations[size.networkStatus]));
    for (const source of size.networkSources) {
      const paragraph = element("p", `${source.text} ${source.unit} - `);
      const learn = element("a", "Microsoft Learn specification");
      learn.href = source.source;
      paragraph.append(learn);
      if (source.document) {
        const documentLink = element("a", "Pinned source row");
        documentLink.href = source.document;
        paragraph.append(document.createTextNode(" | "), documentLink);
        paragraph.append(element("br"), document.createTextNode(`Retrieved ${source.fetchedAt}. Source commit ${source.commit}.`));
      } else {
        paragraph.append(element("br"), document.createTextNode(`Legacy manual review: ${source.reviewedAt}.`));
      }
      network.append(paragraph);
    }
    $("vm-details").replaceChildren(dl, note, network);
    $("vm-dialog").showModal();
  }

  async function loadRegion(name, initial = false) {
    if (request) request.abort();
    request = new AbortController();
    const signal = request.signal;
    loaded = false;
    $("error").hidden = true;
    $("status").textContent = "Loading the complete regional inventory...";
    $("region").disabled = true;
    $("series").disabled = true;
    records = [];
    selected.clear();
    regionData = manifest.regions.find(region => region.name === name);
    render();
    try {
      if (!regionData || !Number.isFinite(Date.parse(regionData.updatedAt)) || !Array.isArray(regionData.series)) {
        throw new Error("Invalid region manifest.");
      }
      const chunks = [];
      // Bound concurrent file requests for static hosts with many series.
      for (let offset = 0; offset < regionData.series.length; offset += 6) {
        const batch = await Promise.all(regionData.series.slice(offset, offset + 6).map(async entry => {
          if (!/^(Standard|Basic)_[A-Za-z]+$/.test(entry.name) || entry.path !== `${name}/${entry.name}.json`) {
            throw new Error("Invalid series path in the data manifest.");
          }
          const document = await getJson(`data/${entry.path}`, signal);
          if (![1, 2].includes(document.schemaVersion) || document.region !== name || document.series !== entry.name ||
              document.updatedAt !== regionData.updatedAt || !Array.isArray(document.sizes) ||
              document.sizes.length !== entry.count) {
            throw new Error("The data snapshot is inconsistent. Finish refreshing or deploying all data files.");
          }
          const legacy = document.schemaVersion === 1;
          const sizes = legacy ? document.sizes.map(upgradeLegacySize) : document.sizes;
          for (const size of sizes) validateSize(size, entry, name, legacy);
          return sizes;
        }));
        chunks.push(...batch.flat());
      }
      if (signal.aborted) return;
      if (chunks.length !== regionData.count || new Set(chunks.map(size => size.name)).size !== chunks.length) {
        throw new Error("The regional inventory has missing or duplicate sizes.");
      }
      records = chunks;
      $("series").replaceChildren(new Option("All series", ""), ...regionData.series.map(entry => new Option(`${entry.name} (${entry.count})`, entry.name)));
      if (initial && regionData.series.some(entry => entry.name === params.get("series"))) $("series").value = params.get("series");
      $("active-region").textContent = regionData.displayName;
      const date = new Date(regionData.updatedAt);
      $("updated-date").textContent = date.toLocaleDateString("en-US", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"});
      $("updated-time").textContent = `${date.toLocaleTimeString("en-GB", {timeZone: "UTC"})} UTC`;
      const age = Date.now() - date.getTime();
      $("updated-time").textContent += age > 30 * 86400000 ? " - older than 30 days" : "";
      loaded = true;
      page = 1;
      render();
    } catch (error) {
      if (error.name !== "AbortError") {
        records = [];
        render();
        fail(error);
      }
    } finally {
      if (!signal.aborted) {
        $("region").disabled = false;
        $("series").disabled = !loaded;
      }
    }
  }

  function exportCsv() {
    const quote = value => {
      let text = value === null || value === undefined ? "" : String(value);
      if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
      return `"${text.replaceAll('"', '""')}"`;
    };
    const includeNetwork = visible.some(column => column.key === "networkMbps");
    const networkHeaders = includeNetwork ? ["Network status", "Network sources", "Network source commits", "Network retrieved UTC", "Network manually reviewed"] : [];
    const lines = [
      ["Region", $("region").value, "Snapshot UTC", regionData.updatedAt],
      [...visible.map(column => column.label), ...networkHeaders],
      ...filtered.map(size => [
        ...visible.map(column => column.key === "networkMbps" && ["qualified", "conflict"].includes(size.networkStatus)
          ? networkDisplay(size) : size[column.key]),
        ...(includeNetwork ? [
          size.networkStatus,
          size.networkSources.map(source => `${source.text} ${source.unit}: ${source.document || source.source}`).join(" | "),
          size.networkSources.map(source => source.commit || "").join(" | "),
          size.networkSources.map(source => source.fetchedAt || "").join(" | "),
          size.networkSources.map(source => source.reviewedAt || "").join(" | "),
        ] : []),
      ]),
    ];
    const blob = new Blob(["\ufeff", lines.map(line => line.map(quote).join(",")).join("\r\n")], {type: "text/csv;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const anchor = element("a");
    anchor.href = url;
    anchor.download = `azure-vm-configs-${$("region").value}.csv`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $("status").textContent = `Exported ${filtered.length} matching sizes with the visible columns. Empty CSV fields mean unknown.`;
  }

  async function init() {
    renderColumnPicker();
    for (const id of filterIds) {
      const input = $(id);
      if (input.type === "checkbox") input.checked = params.get(id) === "1";
      else if (id !== "series") {
        const value = params.get(id) || "";
        input.value = input.type === "number" && (!Number.isFinite(Number(value)) || Number(value) < 0) ? "" : value.slice(0, 150);
      }
    }
    $("filters").addEventListener("submit", event => event.preventDefault());
    $("filters").addEventListener("input", event => {
      if (event.target.id !== "region") {
        page = 1;
        render();
      }
    });
    $("region").addEventListener("change", () => loadRegion($("region").value));
    $("reset").addEventListener("click", () => {
      for (const id of filterIds) {
        if ($(id).type === "checkbox") $(id).checked = false;
        else $(id).value = "";
      }
      page = 1;
      render();
    });
    $("page-size").addEventListener("change", () => { page = 1; render(); });
    $("previous").addEventListener("click", () => { page--; render(); });
    $("next").addEventListener("click", () => { page++; render(); });
    $("clear-comparison").addEventListener("click", () => { selected.clear(); render(); });
    $("export").addEventListener("click", exportCsv);
    $("close-dialog").addEventListener("click", () => $("vm-dialog").close());
    $("close-share").addEventListener("click", () => $("share-dialog").close());
    $("share").addEventListener("click", () => {
      $("share-url").value = location.href;
      $("share-dialog").showModal();
      $("share-url").select();
    });
    document.addEventListener("click", event => {
      if (!$("column-picker").contains(event.target)) $("column-picker").open = false;
    });
    try {
      if (location.protocol === "file:") throw new Error("Direct file URLs cannot fetch JSON. Open this folder with an HTTP-based HTML preview or run python -m http.server.");
      manifest = await getJson("data/manifest.json");
      if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.regions) || !manifest.regions.length ||
          manifest.regions.some(region => !/^[a-z][a-z0-9]{1,39}$/.test(region.name))) {
        throw new Error("The data manifest is invalid or has no regions.");
      }
      $("region").replaceChildren(...manifest.regions.map(region => new Option(region.displayName, region.name)));
      const requested = params.get("region");
      $("region").value = manifest.regions.some(region => region.name === requested) ? requested : manifest.regions[0].name;
      await loadRegion($("region").value, true);
    } catch (error) {
      fail(error);
    }
  }

  init();
})();
