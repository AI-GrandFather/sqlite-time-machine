(function () {
  var state = { schema: null, activeTable: null, page: 1, limit: 50, search: "", snapshots: [], erZoom: 1 };
  function qs(sel) { return document.querySelector(sel); }
  function qsa(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function esc(v) {
    if (v === null || v === undefined) return '<span class="null">NULL</span>';
    if (typeof v === "object") v = JSON.stringify(v);
    return String(v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function api(url, opts) {
    return fetch(url, opts).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error(data.error || ("HTTP " + r.status));
        return data;
      });
    });
  }
  function switchTab(tabName) {
    qsa(".tab-btn").forEach(function (b) { b.classList.toggle("active", b.dataset.tab === tabName); });
    qsa(".tab-panel").forEach(function (p) { p.classList.toggle("active", p.id === "panel-" + tabName); });
    if (tabName === "er") loadEr();
    if (tabName === "snapshots") loadSnapshots();
  }
  function loadSchema() {
    return api("/api/schema").then(function (schema) {
      state.schema = schema;
      qs("#schema-meta").textContent = schema.tables.length + " tables · " + schema.totalRows + " rows · " + schema.fingerprint;
      var list = qs("#table-list");
      list.innerHTML = "";
      schema.tables.forEach(function (t) {
        var btn = document.createElement("button");
        btn.className = "table-item" + (state.activeTable === t.name ? " active" : "");
        btn.innerHTML = "<span>" + esc(t.name) + '</span><span class="pill">' + t.rowCount + "</span>";
        btn.onclick = function () {
          state.activeTable = t.name;
          state.page = 1;
          state.search = "";
          qs("#table-search").value = "";
          loadTable();
          highlightTable();
        };
        list.appendChild(btn);
      });
      if (!state.activeTable && schema.tables.length > 0) {
        state.activeTable = schema.tables[0].name;
        highlightTable();
        loadTable();
      }
    });
  }
  function highlightTable() {
    qsa(".table-item").forEach(function (el) {
      var name = el.querySelector("span").textContent;
      el.classList.toggle("active", name === state.activeTable);
    });
  }
  function loadTable() {
    if (!state.activeTable) return;
    var url = "/api/table/" + encodeURIComponent(state.activeTable) +
      "?page=" + state.page + "&limit=" + state.limit + "&search=" + encodeURIComponent(state.search);
    api(url).then(function (data) {
      qs("#table-title").textContent = data.table + " (" + data.total + " rows)";
      var totalPages = Math.max(1, Math.ceil(data.total / data.limit));
      qs("#page-info").textContent = "Page " + data.page + " / " + totalPages;
      qs("#btn-prev").disabled = data.page <= 1;
      qs("#btn-next").disabled = data.page >= totalPages;
      renderGrid(qs("#table-grid"), data.columns, data.rows);
    }).catch(function (err) {
      qs("#table-grid").innerHTML = '<div class="error">' + esc(err.message) + "</div>";
    });
  }
  function renderGrid(container, columns, rows) {
    if (!columns || columns.length === 0) {
      container.innerHTML = '<div class="muted">No columns.</div>';
      return;
    }
    var html = "<table><thead><tr>" +
      columns.map(function (c) { return "<th>" + esc(c) + "</th>"; }).join("") +
      "</tr></thead><tbody>";
    if (!rows || rows.length === 0) {
      html += '<tr><td colspan="' + columns.length + '" class="muted">No rows matched.</td></tr>';
    } else {
      rows.forEach(function (r) {
        html += "<tr>" + columns.map(function (c) { return "<td>" + esc(r[c]) + "</td>"; }).join("") + "</tr>";
      });
    }
    html += "</tbody></table>";
    container.innerHTML = html;
  }
  function loadEr() {
    fetch("/api/er.svg").then(function (r) { return r.text(); }).then(function (svg) {
      var box = qs("#er-canvas");
      box.innerHTML = svg;
      applyZoom();
    });
  }
  function applyZoom() {
    var svg = qs("#er-canvas svg");
    if (svg) svg.style.transform = "scale(" + state.erZoom + ")";
  }
  function runQuery() {
    var sql = qs("#sql-input").value.trim();
    if (!sql) return;
    qs("#query-status").textContent = "Running...";
    api("/api/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql: sql })
    }).then(function (res) {
      qs("#query-status").textContent = res.rows.length + " rows in " + res.elapsedMs + " ms";
      renderGrid(qs("#query-results"), res.columns, res.rows);
      var planLines = ((res.advice && res.advice.plan) || []).map(function (p) { return p.detail; }).join("\n");
      qs("#query-plan").textContent = planLines || "(no query plan)";
      var recBox = qs("#query-advice");
      var recs = (res.advice && res.advice.recommendations) || [];
      if (recs.length === 0) {
        recBox.innerHTML = '<div class="ok">No missing-index full-table scans detected.</div>';
      } else {
        recBox.innerHTML = recs.map(function (rec) {
          return '<div class="warn"><strong>Index Recommendation:</strong> ' + esc(rec.reason) + "<pre>" + esc(rec.sql) + "</pre></div>";
        }).join("");
      }
    }).catch(function (err) {
      qs("#query-status").textContent = "Error";
      qs("#query-results").innerHTML = '<div class="error">' + esc(err.message) + "</div>";
    });
  }
  function loadSnapshots() {
    api("/api/snapshots").then(function (data) {
      state.snapshots = data.snapshots || [];
      var selA = qs("#snap-a");
      var selB = qs("#snap-b");
      selA.innerHTML = "";
      selB.innerHTML = "";
      state.snapshots.forEach(function (s) {
        var opt = '<option value="' + esc(s.id) + '">' + esc(s.id + " — " + s.message) + "</option>";
        selA.insertAdjacentHTML("beforeend", opt);
        selB.insertAdjacentHTML("beforeend", opt);
      });
      if (state.snapshots.length >= 2) {
        selA.selectedIndex = 1;
        selB.selectedIndex = 0;
      }
      var list = qs("#snap-list");
      if (state.snapshots.length === 0) {
        list.innerHTML = '<div class="muted">No snapshots yet. Click Create Snapshot above.</div>';
        return;
      }
      list.innerHTML = state.snapshots.map(function (s) {
        return '<div class="snap-card">' +
          "<div><strong>" + esc(s.id) + "</strong> · " + esc(s.message) + "</div>" +
          '<div class="muted">' + esc(s.createdAt) + " · " + s.tableCount + " tables · " + s.totalRows + " rows · " + Math.round(s.compressedBytes / 1024) + " KB gz</div>" +
          '<button class="btn-sm" data-restore="' + esc(s.id) + '">Restore</button>' +
          "</div>";
      }).join("");
      qsa("[data-restore]").forEach(function (btn) {
        btn.onclick = function () {
          var id = btn.getAttribute("data-restore");
          api("/api/snapshots/restore", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: id })
          }).then(function () {
            loadSchema();
            loadTable();
            qs("#snap-diff-out").textContent = "Restored snapshot " + id + " (safety backup created).";
          });
        };
      });
    });
  }
  function createSnap() {
    var msg = qs("#snap-msg").value.trim() || "Studio snapshot";
    api("/api/snapshots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: msg })
    }).then(function () {
      qs("#snap-msg").value = "";
      loadSnapshots();
    });
  }
  function diffSnaps() {
    var a = qs("#snap-a").value;
    var b = qs("#snap-b").value;
    if (!a || !b) return;
    api("/api/snapshots/diff?a=" + encodeURIComponent(a) + "&b=" + encodeURIComponent(b)).then(function (res) {
      qs("#snap-diff-out").textContent = JSON.stringify({
        schemaChanged: res.diff.schemaChanged,
        totalRowChanges: res.diff.totalRowChanges,
        tablesAdded: res.diff.schema.tables.added.map(function (t) { return t.name; }),
        tablesDropped: res.diff.schema.tables.dropped.map(function (t) { return t.name; }),
        tablesModified: res.diff.schema.tables.modified.map(function (t) { return t.name; }),
        rowChangesByTable: Object.keys(res.diff.rows).reduce(function (acc, k) {
          var r = res.diff.rows[k];
          acc[k] = { inserted: r.inserted.length, updated: r.updated.length, deleted: r.deleted.length };
          return acc;
        }, {})
      }, null, 2);
    });
  }
  qsa(".tab-btn").forEach(function (b) { b.onclick = function () { switchTab(b.dataset.tab); }; });
  qs("#btn-prev").onclick = function () { if (state.page > 1) { state.page--; loadTable(); } };
  qs("#btn-next").onclick = function () { state.page++; loadTable(); };
  qs("#table-search").oninput = function (e) { state.search = e.target.value; state.page = 1; loadTable(); };
  qs("#btn-run-sql").onclick = runQuery;
  qs("#btn-zoom-in").onclick = function () { state.erZoom = Math.min(2, state.erZoom + 0.15); applyZoom(); };
  qs("#btn-zoom-out").onclick = function () { state.erZoom = Math.max(0.4, state.erZoom - 0.15); applyZoom(); };
  qs("#btn-snap-create").onclick = createSnap;
  qs("#btn-snap-diff").onclick = diffSnaps;
  loadSchema();
})();
