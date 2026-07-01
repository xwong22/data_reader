const state = {
  path: "",
  columns: [],
  total: 0,
  grandTotal: 0,
  offset: 0,
  limit: 10,
  filters: [],
  messagesColumn: null,
  tokenizers: [],
};

const $ = (id) => document.getElementById(id);

const OPS = [
  { v: "contains", label: "contains" },
  { v: "equals", label: "equals" },
  { v: "not_equals", label: "not equals" },
  { v: "regex", label: "regex" },
  { v: ">", label: ">" },
  { v: ">=", label: ">=" },
  { v: "<", label: "<" },
  { v: "<=", label: "<=" },
  { v: "=", label: "= (numeric)" },
  { v: "empty", label: "is empty" },
  { v: "not_empty", label: "is not empty" },
];

function setStatus(msg, isError = false) {
  const el = $("status");
  el.textContent = msg || "";
  el.classList.toggle("error", !!isError);
}

async function apiPost(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function persist() {
  try {
    localStorage.setItem("dataReader.path", state.path);
    localStorage.setItem("dataReader.limit", String(state.limit));
  } catch (_) {}
}

function restore() {
  try {
    const p = localStorage.getItem("dataReader.path");
    if (p) $("pathInput").value = p;
    const l = localStorage.getItem("dataReader.limit");
    if (l) {
      $("limitInput").value = l;
      state.limit = parseInt(l, 10) || 10;
    }
  } catch (_) {}
}

async function loadFile(reload = false) {
  const path = $("pathInput").value.trim();
  if (!path) {
    setStatus("Enter a file path", true);
    return;
  }
  setStatus("Loading…");
  try {
    const meta = await apiPost("/api/load", { path, reload });
    state.path = meta.path;
    state.columns = meta.columns;
    state.grandTotal = meta.total;
    state.offset = 0;
    state.filters = [];
    state.messagesColumn = meta.messages_column || null;
    state.tokenizers = meta.tokenizers || [];
    $("pathInput").value = meta.path;
    $("fileMeta").textContent = `${meta.total.toLocaleString()} rows · ${meta.columns.length} cols${state.messagesColumn ? ` · messages: "${state.messagesColumn}"` : ""}`;
    $("filtersSection").hidden = false;
    setupStatsSection();
    renderFilters();
    persist();
    await fetchRows();
  } catch (e) {
    setStatus(e.message, true);
    $("filtersSection").hidden = true;
    $("statsSection").hidden = true;
    $("pager").hidden = true;
    $("headRow").innerHTML = "";
    $("bodyRows").innerHTML = "";
    $("fileMeta").textContent = "";
  }
}

function setupStatsSection() {
  const sec = $("statsSection");
  if (!state.messagesColumn) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  $("statsMeta").textContent = `column "${state.messagesColumn}" · not computed yet`;
  $("statsBody").innerHTML = "";
}

async function computeStats() {
  if (!state.path || !state.messagesColumn) return;
  const maxRows = Math.max(1, Math.min(100000, parseInt($("statsMaxRows").value, 10) || 5000));
  $("statsMeta").textContent = "computing… (first run downloads tokenizers)";
  $("computeStatsBtn").disabled = true;
  try {
    const data = await apiPost("/api/token_stats", {
      path: state.path,
      column: state.messagesColumn,
      max_rows: maxRows,
      tokenizers: state.tokenizers,
    });
    renderStats(data);
    $("statsMeta").textContent = `column "${data.column}" · scanned ${data.scanned_rows.toLocaleString()} rows · ${data.valid_rows.toLocaleString()} with valid messages`;
  } catch (e) {
    $("statsMeta").textContent = `error: ${e.message}`;
  } finally {
    $("computeStatsBtn").disabled = false;
  }
}

function renderStats(data) {
  const body = $("statsBody");
  body.innerHTML = "";
  const roleOrder = ["system", "user", "assistant", "tool", "_other"];
  const cols = ["n", "mean", "median", "p90", "p95", "p99", "min", "max", "sum"];

  Object.entries(data.tokenizers).forEach(([name, tokData]) => {
    const box = document.createElement("div");
    box.className = "stats-tok";
    const title = document.createElement("div");
    title.className = "stats-tok-title";
    title.textContent = name;
    box.appendChild(title);

    const table = document.createElement("table");
    table.className = "stats-table";
    const thead = document.createElement("thead");
    const trh = document.createElement("tr");
    ["role", ...cols, "distribution"].forEach((h) => {
      const th = document.createElement("th");
      th.textContent = h;
      trh.appendChild(th);
    });
    thead.appendChild(trh);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    const rowsToShow = roleOrder.filter((r) => tokData.roles[r]);

    rowsToShow.forEach((role) => {
      const entry = tokData.roles[role];
      const tr = document.createElement("tr");
      const roleTd = document.createElement("td");
      roleTd.className = "role-cell";
      const badge = document.createElement("span");
      badge.className = `role-badge ${role}`;
      badge.textContent = role === "_other" ? "other" : role;
      roleTd.appendChild(badge);
      tr.appendChild(roleTd);

      cols.forEach((c) => {
        const td = document.createElement("td");
        td.textContent = fmtNum(entry.stats[c]);
        tr.appendChild(td);
      });
      const sparkTd = document.createElement("td");
      sparkTd.className = "spark-cell";
      sparkTd.appendChild(sparkline(entry.histogram));
      tr.appendChild(sparkTd);
      tbody.appendChild(tr);
    });

    if (tokData.overall) {
      const tr = document.createElement("tr");
      tr.className = "overall-row";
      const roleTd = document.createElement("td");
      roleTd.className = "role-cell";
      roleTd.textContent = "overall";
      tr.appendChild(roleTd);
      cols.forEach((c) => {
        const td = document.createElement("td");
        td.textContent = fmtNum(tokData.overall.stats[c]);
        tr.appendChild(td);
      });
      const sparkTd = document.createElement("td");
      sparkTd.className = "spark-cell";
      sparkTd.appendChild(sparkline(tokData.overall.histogram));
      tr.appendChild(sparkTd);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    box.appendChild(table);
    body.appendChild(box);
  });
}

function fmtNum(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (typeof v !== "number") return String(v);
  if (Number.isInteger(v)) return v.toLocaleString();
  return v.toFixed(1);
}

function sparkline(hist) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", "spark");
  svg.setAttribute("viewBox", "0 0 160 28");
  svg.setAttribute("preserveAspectRatio", "none");
  const counts = hist.counts || [];
  if (!counts.length) return svg;
  const max = Math.max(...counts) || 1;
  const bw = 160 / counts.length;
  counts.forEach((c, i) => {
    const h = (c / max) * 26;
    const rect = document.createElementNS(svgNS, "rect");
    rect.setAttribute("x", (i * bw + 0.5).toFixed(2));
    rect.setAttribute("y", (28 - h).toFixed(2));
    rect.setAttribute("width", Math.max(0.5, bw - 1).toFixed(2));
    rect.setAttribute("height", h.toFixed(2));
    svg.appendChild(rect);
  });
  const edges = hist.edges || [];
  if (edges.length >= 2) {
    const lo = edges[0], hi = edges[edges.length - 1];
    svg.setAttribute("aria-label", `${counts.length} bins from ${Math.round(lo)} to ${Math.round(hi)} tokens`);
    svg.appendChild(makeTitle(svgNS, `range ${Math.round(lo)}–${Math.round(hi)} tokens across ${counts.reduce((a, b) => a + b, 0)} messages`));
  }
  return svg;
}

function makeTitle(ns, text) {
  const t = document.createElementNS(ns, "title");
  t.textContent = text;
  return t;
}

function addFilter(col) {
  state.filters.push({ column: col || state.columns[0] || "", op: "contains", value: "" });
  renderFilters();
}

function renderFilters() {
  const list = $("filterList");
  list.innerHTML = "";
  state.filters.forEach((f, idx) => {
    const row = document.createElement("div");
    row.className = "filter-row";

    const colSel = document.createElement("select");
    colSel.className = "col-sel";
    state.columns.forEach((c) => {
      const o = document.createElement("option");
      o.value = c;
      o.textContent = c;
      if (c === f.column) o.selected = true;
      colSel.appendChild(o);
    });
    colSel.onchange = () => { state.filters[idx].column = colSel.value; };

    const opSel = document.createElement("select");
    opSel.className = "op-sel";
    OPS.forEach((op) => {
      const o = document.createElement("option");
      o.value = op.v;
      o.textContent = op.label;
      if (op.v === f.op) o.selected = true;
      opSel.appendChild(o);
    });
    opSel.onchange = () => {
      state.filters[idx].op = opSel.value;
      renderFilters();
    };

    const valInput = document.createElement("input");
    valInput.type = "text";
    valInput.className = "val-input";
    valInput.value = f.value;
    valInput.placeholder = "value";
    valInput.disabled = f.op === "empty" || f.op === "not_empty";
    valInput.oninput = () => { state.filters[idx].value = valInput.value; };
    valInput.onkeydown = (e) => { if (e.key === "Enter") applyFilters(); };

    const rm = document.createElement("button");
    rm.className = "rm-btn";
    rm.textContent = "✕";
    rm.onclick = () => {
      state.filters.splice(idx, 1);
      renderFilters();
    };

    row.append(colSel, opSel, valInput, rm);
    list.appendChild(row);
  });
}

async function fetchRows() {
  if (!state.path) return;
  setStatus("Fetching…");
  try {
    const data = await apiPost("/api/rows", {
      path: state.path,
      filters: state.filters.filter((f) => f.column && (f.op === "empty" || f.op === "not_empty" || f.value !== "")),
      limit: state.limit,
      offset: state.offset,
    });
    state.total = data.total;
    state.columns = data.columns;
    renderTable(data.rows);
    renderPager();
    const filteredNote = data.total !== data.grand_total ? ` (filtered from ${data.grand_total.toLocaleString()})` : "";
    setStatus(`Showing ${data.rows.length} of ${data.total.toLocaleString()} rows${filteredNote}`);
  } catch (e) {
    setStatus(e.message, true);
  }
}

function renderTable(rows) {
  const head = $("headRow");
  head.innerHTML = "";
  const idxTh = document.createElement("th");
  idxTh.className = "idx-col";
  idxTh.textContent = "#";
  head.appendChild(idxTh);
  state.columns.forEach((c) => {
    const th = document.createElement("th");
    th.textContent = c;
    th.title = c;
    head.appendChild(th);
  });

  const body = $("bodyRows");
  body.innerHTML = "";
  rows.forEach((r, i) => {
    const tr = document.createElement("tr");
    const idxTd = document.createElement("td");
    idxTd.className = "idx-cell";
    idxTd.textContent = state.offset + i;
    tr.appendChild(idxTd);
    state.columns.forEach((c) => {
      const td = document.createElement("td");
      td.appendChild(renderCell(c, r[c]));
      tr.appendChild(td);
    });
    body.appendChild(tr);
  });

  if (rows.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = state.columns.length + 1;
    td.style.textAlign = "center";
    td.style.padding = "24px";
    td.style.color = "#57606a";
    td.textContent = "No rows match the current filters.";
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

function renderCell(colName, v) {
  const div = document.createElement("div");
  div.className = "cell-inner";
  if (v === null || v === undefined) {
    div.textContent = "null";
    div.classList.add("null");
    return div;
  }
  if (typeof v === "boolean") {
    div.textContent = String(v);
    div.classList.add("bool");
    return div;
  }
  if (typeof v === "number") {
    div.textContent = String(v);
    div.classList.add("number");
    return div;
  }
  const s = String(v);
  div.textContent = s;
  div.title = "Click to expand";
  div.onclick = (e) => {
    e.stopPropagation();
    openModal(colName, s);
  };
  if (s.length > 200) {
    const hint = document.createElement("span");
    hint.className = "expand-hint";
    hint.textContent = `⤢ ${s.length.toLocaleString()} chars — click to view full`;
    div.appendChild(hint);
  }
  return div;
}

function renderPager() {
  const pager = $("pager");
  pager.hidden = state.total === 0;
  const start = state.total === 0 ? 0 : state.offset + 1;
  const end = Math.min(state.offset + state.limit, state.total);
  $("pageInfo").textContent = `${start}–${end} / ${state.total.toLocaleString()}`;
  $("prevBtn").disabled = state.offset <= 0;
  $("nextBtn").disabled = end >= state.total;
}

function openModal(title, content) {
  $("modalTitle").textContent = title;
  $("modalBody").textContent = content;
  $("cellModal").hidden = false;
}

function closeModal() { $("cellModal").hidden = true; }

function applyFilters() {
  state.limit = Math.max(1, Math.min(500, parseInt($("limitInput").value, 10) || 10));
  state.offset = 0;
  persist();
  fetchRows();
}

document.addEventListener("DOMContentLoaded", () => {
  restore();

  $("loadForm").addEventListener("submit", (e) => { e.preventDefault(); loadFile(false); });
  $("reloadBtn").addEventListener("click", () => loadFile(true));
  $("addFilterBtn").addEventListener("click", () => addFilter());
  $("applyBtn").addEventListener("click", applyFilters);
  $("computeStatsBtn").addEventListener("click", computeStats);
  $("hideStatsBtn").addEventListener("click", () => { $("statsSection").hidden = true; });
  $("limitInput").addEventListener("change", () => {
    state.limit = Math.max(1, Math.min(500, parseInt($("limitInput").value, 10) || 10));
    persist();
  });
  $("prevBtn").addEventListener("click", () => {
    state.offset = Math.max(0, state.offset - state.limit);
    fetchRows();
  });
  $("nextBtn").addEventListener("click", () => {
    state.offset = state.offset + state.limit;
    fetchRows();
  });
  $("closeBtn").addEventListener("click", closeModal);
  $("cellModal").addEventListener("click", (e) => {
    if (e.target.id === "cellModal") closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
  });
  $("copyBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("modalBody").textContent);
      $("copyBtn").textContent = "Copied";
      setTimeout(() => ($("copyBtn").textContent = "Copy"), 1000);
    } catch (_) {}
  });
});
