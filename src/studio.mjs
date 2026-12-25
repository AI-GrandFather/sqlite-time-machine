import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { openDatabase, introspectSchema, quoteIdent, normalizeValue } from "./db.mjs";
import { adviseQuery } from "./profiler.mjs";
import { generateErSvg } from "./er-diagram.mjs";
import {
  createSnapshot,
  listSnapshots,
  diffSnapshots,
  restoreSnapshot,
  defaultStoreDir,
} from "./snapshots.mjs";

const CLIENT_JS = readFileSync(new URL("./studio-client.js", import.meta.url), "utf8");

function sendJson(res, status, data) {
  const body = JSON.stringify(data, (_, v) =>
    typeof v === "bigint" ? v.toString() : v instanceof Uint8Array || Buffer.isBuffer(v) ? normalizeValue(v) : v
  );
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        rejectBody(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildStudioHtml(dbName) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>sqlite-time-machine · ${escapeHtml(dbName)}</title>
  <style>
    :root { --bg:#0f172a; --panel:#1e293b; --border:#334155; --text:#f1f5f9; --muted:#94a3b8; --accent:#38bdf8; --ok:#34d399; --warn:#fbbf24; --err:#fb7185; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--text); }
    header { display:flex; align-items:center; justify-content:space-between; padding:12px 20px; border-bottom:1px solid var(--border); background:#0b1220; }
    .brand { font-weight:700; font-size:15px; letter-spacing:0.2px; }
    .brand span { color:var(--accent); }
    #schema-meta { font-family: ui-monospace, monospace; font-size:12px; color:var(--muted); }
    nav { display:flex; gap:8px; padding:10px 20px; border-bottom:1px solid var(--border); background:var(--panel); }
    .tab-btn { background:transparent; border:1px solid transparent; color:var(--muted); padding:7px 14px; border-radius:6px; cursor:pointer; font-weight:600; }
    .tab-btn.active { background:var(--bg); border-color:var(--border); color:var(--accent); }
    .tab-panel { display:none; padding:16px 20px; }
    .tab-panel.active { display:block; }
    .split { display:grid; grid-template-columns:240px 1fr; gap:16px; min-height:72vh; }
    .sidebar { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:10px; overflow:auto; }
    .table-item { width:100%; display:flex; justify-content:space-between; align-items:center; background:transparent; border:none; color:var(--text); padding:8px 10px; border-radius:6px; cursor:pointer; text-align:left; font-family:ui-monospace, monospace; font-size:12px; }
    .table-item:hover, .table-item.active { background:#0f172a; color:var(--accent); }
    .pill { background:#334155; color:#cbd5e1; border-radius:10px; padding:2px 7px; font-size:11px; }
    .main-card { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:14px; overflow:auto; }
    .toolbar { display:flex; gap:10px; align-items:center; justify-content:space-between; margin-bottom:12px; flex-wrap:wrap; }
    input, select, textarea { background:var(--bg); color:var(--text); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-family:ui-monospace, monospace; font-size:13px; }
    textarea { width:100%; min-height:96px; resize:vertical; }
    button { background:var(--accent); color:#0f172a; border:none; border-radius:6px; padding:7px 13px; font-weight:700; cursor:pointer; }
    button:disabled { opacity:0.4; cursor:not-allowed; }
    .btn-sm { padding:4px 10px; font-size:12px; margin-top:6px; }
    table { width:100%; border-collapse:collapse; font-family:ui-monospace, monospace; font-size:12px; }
    th, td { border-bottom:1px solid var(--border); padding:7px 9px; text-align:left; white-space:nowrap; max-width:340px; overflow:hidden; text-overflow:ellipsis; }
    th { background:#0b1220; color:var(--muted); position:sticky; top:0; }
    .null { color:var(--muted); font-style:italic; }
    .muted { color:var(--muted); font-size:12px; }
    .ok { color:var(--ok); font-size:13px; padding:8px 0; }
    .warn { background:#2a2211; border:1px solid var(--warn); color:#fef3c7; border-radius:6px; padding:10px; margin-top:8px; font-size:13px; }
    .error { color:var(--err); font-family:ui-monospace, monospace; font-size:13px; padding:8px; }
    pre { background:var(--bg); border:1px solid var(--border); border-radius:6px; padding:10px; overflow:auto; font-size:12px; }
    #er-canvas { overflow:auto; border:1px solid var(--border); border-radius:8px; background:var(--bg); padding:10px; min-height:60vh; }
    #er-canvas svg { transform-origin: top left; }
    .snap-card { border:1px solid var(--border); border-radius:6px; padding:10px; margin-bottom:8px; background:var(--bg); }
  </style>
</head>
<body>
  <header>
    <div class="brand"><span>sqlite-time-machine</span> · ${escapeHtml(dbName)}</div>
    <div id="schema-meta">Loading schema...</div>
  </header>
  <nav>
    <button class="tab-btn active" data-tab="tables">Tables</button>
    <button class="tab-btn" data-tab="er">ER Diagram</button>
    <button class="tab-btn" data-tab="sql">SQL Playground &amp; Advisor</button>
    <button class="tab-btn" data-tab="snapshots">Snapshots</button>
  </nav>

  <section id="panel-tables" class="tab-panel active">
    <div class="split">
      <div class="sidebar" id="table-list"></div>
      <div class="main-card">
        <div class="toolbar">
          <strong id="table-title">Select a table</strong>
          <div style="display:flex;gap:8px;align-items:center;">
            <input id="table-search" placeholder="Search rows..." />
            <button id="btn-prev">Prev</button>
            <span id="page-info" class="muted">Page 1 / 1</span>
            <button id="btn-next">Next</button>
          </div>
        </div>
        <div id="table-grid"></div>
      </div>
    </div>
  </section>

  <section id="panel-er" class="tab-panel">
    <div class="toolbar">
      <strong>Interactive Entity-Relationship Diagram</strong>
      <div style="display:flex;gap:8px;">
        <button id="btn-zoom-out">-</button>
        <button id="btn-zoom-in">+</button>
      </div>
    </div>
    <div id="er-canvas"></div>
  </section>

  <section id="panel-sql" class="tab-panel">
    <div class="main-card">
      <textarea id="sql-input" placeholder="SELECT * FROM sqlite_master;"></textarea>
      <div class="toolbar" style="margin-top:8px;">
        <button id="btn-run-sql">Run Query &amp; Explain</button>
        <span id="query-status" class="muted"></span>
      </div>
      <div id="query-advice"></div>
      <h4 style="margin:12px 0 6px;">EXPLAIN QUERY PLAN</h4>
      <pre id="query-plan">(run a query to inspect its plan)</pre>
      <h4 style="margin:12px 0 6px;">Results</h4>
      <div id="query-results"></div>
    </div>
  </section>

  <section id="panel-snapshots" class="tab-panel">
    <div class="main-card">
      <div class="toolbar">
        <div style="display:flex;gap:8px;flex:1;">
          <input id="snap-msg" placeholder="Snapshot message..." style="flex:1;max-width:340px;" />
          <button id="btn-snap-create">Create Snapshot</button>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <select id="snap-a"></select>
          <span class="muted">vs</span>
          <select id="snap-b"></select>
          <button id="btn-snap-diff">Diff</button>
        </div>
      </div>
      <div id="snap-list"></div>
      <pre id="snap-diff-out">(select two snapshots and click Diff)</pre>
    </div>
  </section>

  <script>
${CLIENT_JS}
  </script>
</body>
</html>`;
}

/**
 * Start the zero-CDN local web explorer for a SQLite database.
 * @param {string} dbPath
 * @param {{ port?: number, host?: string, storeDir?: string }} [options]
 */
export function startStudio(dbPath, options = {}) {
  const absDb = resolve(dbPath);
  const port = options.port ?? 3880;
  const host = options.host ?? "127.0.0.1";
  const storeDir = resolve(options.storeDir ?? defaultStoreDir(absDb));
  const dbName = basename(absDb);
  const html = buildStudioHtml(dbName);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}`);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/schema") {
        const db = openDatabase(absDb, { readonly: true });
        try {
          sendJson(res, 200, introspectSchema(db));
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/er.svg") {
        const db = openDatabase(absDb, { readonly: true });
        try {
          const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";
          const svg = generateErSvg(db, { theme, title: `ER Diagram · ${dbName}` });
          res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" });
          res.end(svg);
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/table/")) {
        const tableName = decodeURIComponent(pathname.slice("/api/table/".length));
        const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
        const search = (url.searchParams.get("search") ?? "").trim();

        const db = openDatabase(absDb, { readonly: true });
        try {
          const schema = introspectSchema(db);
          const tbl = schema.tables.find((t) => t.name === tableName);
          if (!tbl) {
            sendJson(res, 404, { error: `Table not found: ${tableName}` });
            return;
          }
          const qTable = quoteIdent(tbl.name);
          const colNames = tbl.columns.map((c) => c.name);
          let whereSql = "";
          const params = [];
          if (search && colNames.length > 0) {
            whereSql =
              " WHERE " +
              colNames.map((c) => `CAST(${quoteIdent(c)} AS TEXT) LIKE ?`).join(" OR ");
            for (let i = 0; i < colNames.length; i++) params.push(`%${search}%`);
          }
          const countRow = db.get(`SELECT COUNT(*) AS c FROM ${qTable}${whereSql}`, params);
          const total = Number(countRow?.c ?? 0);
          const offset = (page - 1) * limit;
          const rows = db.all(`SELECT * FROM ${qTable}${whereSql} LIMIT ? OFFSET ?`, [
            ...params,
            limit,
            offset,
          ]);
          sendJson(res, 200, { table: tbl.name, columns: colNames, rows, total, page, limit });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/query") {
        const body = await readJsonBody(req);
        const sql = String(body.sql ?? "").trim();
        if (!sql) {
          sendJson(res, 400, { error: "Missing SQL query." });
          return;
        }
        const db = openDatabase(absDb, { readonly: true });
        try {
          const t0 = performance.now();
          const rows = db.all(sql);
          const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
          const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
          let advice = null;
          try {
            advice = adviseQuery(db, sql);
          } catch {
            advice = null;
          }
          sendJson(res, 200, { columns, rows, elapsedMs, advice });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/snapshots") {
        sendJson(res, 200, { storeDir, snapshots: listSnapshots({ storeDir }) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/snapshots") {
        const body = await readJsonBody(req);
        const result = createSnapshot(absDb, { message: body.message ?? "Studio snapshot", storeDir });
        sendJson(res, 201, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/snapshots/diff") {
        const a = url.searchParams.get("a");
        const b = url.searchParams.get("b");
        if (!a || !b) {
          sendJson(res, 400, { error: "Query parameters 'a' and 'b' are required." });
          return;
        }
        const result = diffSnapshots(a, b, { storeDir, includeRows: true });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/snapshots/restore") {
        const body = await readJsonBody(req);
        if (!body.id) {
          sendJson(res, 400, { error: "Missing snapshot id." });
          return;
        }
        const result = restoreSnapshot(body.id, absDb, { storeDir, backup: true });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolveServer, rejectServer) => {
    server.once("error", rejectServer);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolveServer({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}
