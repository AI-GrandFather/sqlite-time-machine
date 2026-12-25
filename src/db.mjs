import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

let NodeSqlite = null;
try {
  NodeSqlite = await import("node:sqlite");
} catch {
  NodeSqlite = null;
}

/**
 * Quote a SQLite identifier safely with double quotes.
 * @param {string} name
 * @returns {string}
 */
export function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/**
 * Format a JavaScript value as a SQLite SQL literal.
 * @param {unknown} value
 * @returns {string}
 */
export function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "NULL";
    return String(value);
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const hex = Buffer.from(value).toString("hex");
    return `X'${hex}'`;
  }
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/**
 * Normalize a value for deterministic JSON comparison (handles Blobs / BigInts).
 * @param {unknown} value
 * @returns {unknown}
 */
export function normalizeValue(value) {
  if (value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return { __blob_hex__: Buffer.from(value).toString("hex") };
  }
  return value;
}

/**
 * Compare two SQLite column values for equality.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function valuesEqual(a, b) {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if ((a instanceof Uint8Array || Buffer.isBuffer(a)) && (b instanceof Uint8Array || Buffer.isBuffer(b))) {
    return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
  }
  if (typeof a === "bigint" || typeof b === "bigint") {
    return String(a) === String(b);
  }
  return false;
}

function normalizeRow(row) {
  if (!row || typeof row !== "object") return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Uint8Array ? Buffer.from(v) : v;
  }
  return out;
}

function decodePythonValue(v) {
  if (v && typeof v === "object" && typeof v.__b64__ === "string") {
    return Buffer.from(v.__b64__, "base64");
  }
  return v;
}

function encodePythonParam(v) {
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return { __b64__: Buffer.from(v).toString("base64") };
  }
  if (typeof v === "bigint") return Number(v);
  return v === undefined ? null : v;
}

const PYTHON_DRIVER = `
import base64, json, sqlite3, sys

payload = json.loads(sys.stdin.read())
db_path = payload["path"]
readonly = payload.get("readonly", False)
mode = payload["mode"]
sql = payload["sql"]
params = payload.get("params", [])

def decode_param(v):
    if isinstance(v, dict) and "__b64__" in v:
        return base64.b64decode(v["__b64__"])
    return v

def encode_val(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return {"__b64__": base64.b64encode(bytes(v)).decode("ascii")}
    return v

uri = False
target = db_path
if readonly and db_path != ":memory:":
    target = f"file:{db_path}?mode=ro"
    uri = True

conn = sqlite3.connect(target, uri=uri)
conn.row_factory = sqlite3.Row
try:
    if mode == "exec":
        conn.executescript(sql)
        conn.commit()
        print(json.dumps({"ok": True}))
    elif mode == "all":
        cur = conn.execute(sql, [decode_param(p) for p in params])
        rows = [{k: encode_val(r[k]) for k in r.keys()} for r in cur.fetchall()]
        print(json.dumps({"ok": True, "rows": rows}))
    elif mode == "run":
        cur = conn.execute(sql, [decode_param(p) for p in params])
        conn.commit()
        print(json.dumps({"ok": True, "changes": cur.rowcount, "lastInsertRowid": cur.lastrowid}))
finally:
    conn.close()
`;

class NodeSqliteAdapter {
  constructor(filePath, { readonly = false } = {}) {
    this.path = filePath;
    this.readonly = Boolean(readonly);
    this.backend = "node:sqlite";
    this._db = new NodeSqlite.DatabaseSync(filePath, { readOnly: this.readonly });
  }

  all(sql, params = []) {
    const stmt = this._db.prepare(sql);
    const rows = stmt.all(...params);
    return rows.map(normalizeRow);
  }

  get(sql, params = []) {
    const stmt = this._db.prepare(sql);
    const row = stmt.get(...params);
    return row ? normalizeRow(row) : undefined;
  }

  run(sql, params = []) {
    const stmt = this._db.prepare(sql);
    const res = stmt.run(...params);
    return {
      changes: Number(res.changes ?? 0),
      lastInsertRowid: res.lastInsertRowid ?? 0,
    };
  }

  exec(sql) {
    this._db.exec(sql);
  }

  close() {
    if (this._db) {
      this._db.close();
      this._db = null;
    }
  }
}

class PythonSqliteAdapter {
  constructor(filePath, { readonly = false } = {}) {
    if (filePath === ":memory:") {
      throw new Error("Python fallback adapter requires a file-backed SQLite path.");
    }
    this.path = filePath;
    this.readonly = Boolean(readonly);
    this.backend = "python3:sqlite3";
  }

  _invoke(mode, sql, params = []) {
    const input = JSON.stringify({
      path: this.path,
      readonly: this.readonly,
      mode,
      sql,
      params: params.map(encodePythonParam),
    });
    const stdout = execFileSync("python3", ["-c", PYTHON_DRIVER], {
      input,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }

  all(sql, params = []) {
    const res = this._invoke("all", sql, params);
    return res.rows.map((row) => {
      const out = {};
      for (const [k, v] of Object.entries(row)) {
        out[k] = decodePythonValue(v);
      }
      return out;
    });
  }

  get(sql, params = []) {
    const rows = this.all(sql, params);
    return rows[0];
  }

  run(sql, params = []) {
    const res = this._invoke("run", sql, params);
    return { changes: res.changes ?? 0, lastInsertRowid: res.lastInsertRowid ?? 0 };
  }

  exec(sql) {
    this._invoke("exec", sql);
  }

  close() {}
}

class CliSqliteAdapter {
  constructor(filePath, { readonly = false } = {}) {
    this.path = filePath;
    this.readonly = Boolean(readonly);
    this.backend = "cli:sqlite3";
  }

  _interpolate(sql, params = []) {
    let idx = 0;
    return sql.replace(/\?/g, () => {
      if (idx >= params.length) return "?";
      return sqlLiteral(params[idx++]);
    });
  }

  all(sql, params = []) {
    const query = this._interpolate(sql, params);
    const args = this.readonly ? ["-readonly", "-json", this.path, query] : ["-json", this.path, query];
    const out = execFileSync("sqlite3", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
    if (!out) return [];
    return JSON.parse(out);
  }

  get(sql, params = []) {
    return this.all(sql, params)[0];
  }

  run(sql, params = []) {
    this.exec(this._interpolate(sql, params));
    return { changes: 0, lastInsertRowid: 0 };
  }

  exec(sql) {
    const args = this.readonly ? ["-readonly", this.path] : [this.path];
    execFileSync("sqlite3", args, { input: sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  }

  close() {}
}

function hasBinary(cmd) {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Open a SQLite database using built-in node:sqlite (Node 22.5+) with
 * automatic fallback to python3 stdlib sqlite3 or the sqlite3 CLI.
 *
 * @param {string} filePath
 * @param {{ readonly?: boolean, backend?: "auto" | "node:sqlite" | "python3" | "sqlite3" }} [options]
 */
export function openDatabase(filePath, options = {}) {
  const { readonly = false, backend = "auto" } = options;
  if (backend === "node:sqlite" || (backend === "auto" && NodeSqlite?.DatabaseSync)) {
    if (!NodeSqlite?.DatabaseSync) {
      throw new Error("node:sqlite is not available in this Node.js version.");
    }
    return new NodeSqliteAdapter(filePath, { readonly });
  }
  if (backend === "python3" || (backend === "auto" && hasBinary("python3"))) {
    return new PythonSqliteAdapter(filePath, { readonly });
  }
  if (backend === "sqlite3" || (backend === "auto" && hasBinary("sqlite3"))) {
    return new CliSqliteAdapter(filePath, { readonly });
  }
  throw new Error(
    "No SQLite backend available. Use Node.js 22.5+ (built-in node:sqlite), or install python3 or sqlite3 CLI."
  );
}

/**
 * Introspect the complete schema of an open SQLite database.
 * @param {ReturnType<typeof openDatabase>} db
 */
export function introspectSchema(db) {
  const masterRows = db.all(
    `SELECT type, name, tbl_name, sql
     FROM sqlite_master
     WHERE name NOT LIKE 'sqlite_%'
     ORDER BY type, name`
  );

  const indexSqlByName = new Map();
  for (const row of masterRows) {
    if (row.type === "index" && row.sql) {
      indexSqlByName.set(row.name, row.sql);
    }
  }

  const tables = [];
  const views = [];
  const triggers = [];
  const standaloneIndexes = [];

  for (const row of masterRows) {
    if (row.type === "table") {
      const qTable = quoteIdent(row.name);
      const rawCols = db.all(`PRAGMA table_info(${qTable})`);
      const columns = rawCols.map((c) => ({
        cid: Number(c.cid),
        name: String(c.name),
        type: String(c.type ?? "").trim(),
        notnull: Number(c.notnull) === 1,
        dflt_value: c.dflt_value === null || c.dflt_value === undefined ? null : String(c.dflt_value),
        pk: Number(c.pk),
      }));

      const primaryKey = columns
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);

      const rawIndexes = db.all(`PRAGMA index_list(${qTable})`);
      const indexes = rawIndexes.map((idx) => {
        const qIdx = quoteIdent(idx.name);
        let idxCols = [];
        try {
          const xinfo = db.all(`PRAGMA index_xinfo(${qIdx})`);
          idxCols = xinfo
            .filter((x) => Number(x.key) === 1 && x.name !== null)
            .sort((a, b) => Number(a.seqno) - Number(b.seqno))
            .map((x) => ({
              seqno: Number(x.seqno),
              cid: Number(x.cid),
              name: String(x.name),
              desc: Number(x.desc) === 1,
            }));
        } catch {
          const info = db.all(`PRAGMA index_info(${qIdx})`);
          idxCols = info
            .sort((a, b) => Number(a.seqno) - Number(b.seqno))
            .map((x) => ({
              seqno: Number(x.seqno),
              cid: Number(x.cid),
              name: String(x.name),
              desc: false,
            }));
        }
        return {
          name: String(idx.name),
          table: row.name,
          unique: Number(idx.unique) === 1,
          origin: String(idx.origin ?? ""),
          partial: Number(idx.partial ?? 0) === 1,
          sql: indexSqlByName.get(idx.name) ?? null,
          columns: idxCols,
        };
      });

      const rawFks = db.all(`PRAGMA foreign_key_list(${qTable})`);
      const foreignKeys = rawFks.map((fk) => ({
        id: Number(fk.id),
        seq: Number(fk.seq),
        table: String(fk.table),
        from: String(fk.from),
        to: fk.to === null || fk.to === undefined ? null : String(fk.to),
        on_update: String(fk.on_update ?? "NO ACTION"),
        on_delete: String(fk.on_delete ?? "NO ACTION"),
        match: String(fk.match ?? "NONE"),
      }));

      let rowCount = 0;
      try {
        const countRow = db.get(`SELECT COUNT(*) AS c FROM ${qTable}`);
        rowCount = Number(countRow?.c ?? 0);
      } catch {
        rowCount = 0;
      }

      const ddl = String(row.sql ?? "");
      const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(ddl);
      const strict = /\bSTRICT\b/i.test(ddl);

      tables.push({
        name: row.name,
        sql: ddl,
        withoutRowid,
        strict,
        columns,
        primaryKey,
        indexes,
        foreignKeys,
        rowCount,
      });
    } else if (row.type === "view") {
      views.push({ name: row.name, sql: String(row.sql ?? "") });
    } else if (row.type === "trigger") {
      triggers.push({
        name: row.name,
        table: String(row.tbl_name ?? ""),
        sql: String(row.sql ?? ""),
      });
    } else if (row.type === "index" && row.sql) {
      standaloneIndexes.push({
        name: row.name,
        table: String(row.tbl_name ?? ""),
        sql: String(row.sql),
      });
    }
  }

  const canonical = {
    tables: tables.map((t) => ({
      name: t.name,
      columns: t.columns,
      primaryKey: t.primaryKey,
      foreignKeys: t.foreignKeys,
      withoutRowid: t.withoutRowid,
      strict: t.strict,
    })),
    indexes: standaloneIndexes,
    views,
    triggers,
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);

  return {
    backend: db.backend,
    fingerprint,
    tables,
    views,
    triggers,
    indexes: standaloneIndexes,
    totalRows: tables.reduce((sum, t) => sum + t.rowCount, 0),
  };
}
