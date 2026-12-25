import { createHmac } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { openDatabase, introspectSchema, quoteIdent } from "./db.mjs";

const FIRST_NAMES = [
  "Alex", "Jordan", "Taylor", "Morgan", "Casey", "Riley", "Quinn", "Avery",
  "Rowan", "Sage", "Dakota", "Emerson", "Finley", "Harper", "Kendall", "Logan",
  "Parker", "Reese", "Skyler", "Cameron", "Drew", "Ellis", "Hayden", "Jules",
];

const LAST_NAMES = [
  "Mercer", "Vance", "Sterling", "Keller", "Sutton", "Hayes", "Brooks", "Bennett",
  "Reed", "Cole", "Grant", "Ellis", "Pierce", "Walsh", "Barker", "Dalton",
  "Foster", "Griffin", "Harlow", "Jensen", "Lawson", "Monroe", "Nolan", "Porter",
];

const STREETS = [
  "Oak", "Maple", "Cedar", "Pine", "Elm", "Birch", "Willow", "Spruce",
  "Walnut", "Chestnut", "Sycamore", "Alder", "Juniper", "Laurel", "Hazel", "Poplar",
];

const PII_PATTERNS = [
  { kind: "email", re: /(?:^|_)(?:e_?mail|mail_addr)(?:$|_)/i },
  { kind: "phone", re: /(?:^|_)(?:phone|mobile|tel|telephone|cell|fax|whatsapp)(?:$|_)/i },
  { kind: "ssn_token", re: /(?:^|_)(?:ssn|social_security|tax_id|sin|nin|api_key|secret|auth_token|access_token|refresh_token|token|password|passwd|card_number|credit_card|iban)(?:$|_)/i },
  { kind: "ip", re: /(?:^|_)(?:ip|ip_addr|ip_address|client_ip|remote_ip|remote_addr)(?:$|_)/i },
  { kind: "address", re: /(?:^|_)(?:address|street|street_address|billing_address|shipping_address|home_address|postal_address)(?:$|_)/i },
  { kind: "first_name", re: /(?:^|_)(?:first_name|fname|given_name)(?:$|_)/i },
  { kind: "last_name", re: /(?:^|_)(?:last_name|lname|surname|family_name)(?:$|_)/i },
  { kind: "name", re: /(?:^|_)(?:full_name|customer_name|user_name|username|contact_name|display_name|person_name|name)(?:$|_)/i },
];

export function detectPiiKind(columnName) {
  for (const rule of PII_PATTERNS) {
    if (rule.re.test(columnName)) return rule.kind;
  }
  return null;
}

function hmacHex(seed, kind, rawValue) {
  return createHmac("sha256", seed)
    .update(`${kind}:${String(rawValue)}`)
    .digest("hex");
}

export function synthesizePiiValue(kind, rawValue, seed) {
  if (rawValue === null || rawValue === undefined) return rawValue;
  const str = String(rawValue);
  if (str.length === 0) return "";
  const hex = hmacHex(seed, kind, str);
  const n1 = parseInt(hex.slice(0, 8), 16);
  const n2 = parseInt(hex.slice(8, 16), 16);

  switch (kind) {
    case "email":
      return `user_${hex.slice(0, 8)}@example.test`;
    case "phone": {
      const mid = String(n1 % 100).padStart(2, "0");
      const last = String(n2 % 10000).padStart(4, "0");
      return `+1-555-01${mid}-${last}`;
    }
    case "first_name":
      return FIRST_NAMES[n1 % FIRST_NAMES.length];
    case "last_name":
      return LAST_NAMES[n1 % LAST_NAMES.length];
    case "name":
      return `${FIRST_NAMES[n1 % FIRST_NAMES.length]} ${LAST_NAMES[n2 % LAST_NAMES.length]}`;
    case "address": {
      const num = 100 + (n1 % 8900);
      const street = STREETS[n2 % STREETS.length];
      return `${num} ${street} Ave`;
    }
    case "ip": {
      const octet = 1 + (n1 % 254);
      return `192.0.2.${octet}`;
    }
    case "ssn_token": {
      if (/^\d{3}-\d{2}-\d{4}$/.test(str)) {
        const last4 = String(n1 % 10000).padStart(4, "0");
        return `000-00-${last4}`;
      }
      return `anon_${hex.slice(0, 16)}`;
    }
    default:
      return `anon_${hex.slice(0, 12)}`;
  }
}

function buildFkEquivalenceClasses(schema) {
  const parent = new Map();
  const key = (t, c) => `${t}.${c}`;

  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = x;
    while (cur !== root) {
      const nxt = parent.get(cur);
      parent.set(cur, root);
      cur = nxt;
    }
    return root;
  };

  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const tableMap = new Map(schema.tables.map((t) => [t.name, t]));
  for (const t of schema.tables) {
    for (const c of t.columns) {
      find(key(t.name, c.name));
    }
    for (const fk of t.foreignKeys) {
      const refTable = tableMap.get(fk.table);
      const refCol = fk.to ?? refTable?.primaryKey?.[0];
      if (refCol) {
        union(key(t.name, fk.from), key(fk.table, refCol));
      }
    }
  }

  const groups = new Map();
  for (const k of parent.keys()) {
    const r = find(k);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(k);
  }
  return { groups, find, key };
}

/**
 * Clone a SQLite database and deterministically anonymize PII columns
 * while preserving foreign-key referential integrity across all tables.
 *
 * @param {string} inputDbPath
 * @param {string} outputDbPath
 * @param {{ seed?: string, overrides?: Record<string, string | null> }} [options]
 */
export function anonymizeDatabase(inputDbPath, outputDbPath, options = {}) {
  const absIn = resolve(inputDbPath);
  const absOut = resolve(outputDbPath);
  if (!existsSync(absIn)) {
    throw new Error(`Input database not found: ${absIn}`);
  }
  if (absIn === absOut) {
    throw new Error("Output database path must differ from input database path.");
  }

  const seed = options.seed ?? "sqlite-time-machine-default-seed";
  const overrides = options.overrides ?? {};

  mkdirSync(dirname(absOut), { recursive: true });
  copyFileSync(absIn, absOut);

  const db = openDatabase(absOut, { readonly: false });
  try {
    const schema = introspectSchema(db);
    const { groups, find, key } = buildFkEquivalenceClasses(schema);

    // Determine PII kind per equivalence class so parent & child FK columns share identical mapping
    const classKind = new Map();
    for (const t of schema.tables) {
      for (const c of t.columns) {
        const colKey = key(t.name, c.name);
        const root = find(colKey);
        if (Object.prototype.hasOwnProperty.call(overrides, colKey)) {
          if (overrides[colKey]) classKind.set(root, overrides[colKey]);
          continue;
        }
        // Skip integer primary keys (surrogate IDs) unless explicitly overridden
        if (c.pk > 0 && /^INT/i.test(c.type)) continue;
        const detected = detectPiiKind(c.name);
        if (detected && !classKind.has(root)) {
          classKind.set(root, detected);
        }
      }
    }

    const plan = [];
    for (const t of schema.tables) {
      const targetCols = [];
      for (const c of t.columns) {
        const colKey = key(t.name, c.name);
        if (Object.prototype.hasOwnProperty.call(overrides, colKey) && overrides[colKey] === null) {
          continue;
        }
        const kind = classKind.get(find(colKey));
        if (kind) {
          targetCols.push({ column: c.name, kind });
        }
      }
      if (targetCols.length > 0) {
        plan.push({ table: t, columns: targetCols });
      }
    }

    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN TRANSACTION;");

    const reportTables = [];
    let totalCellsScrubbed = 0;

    try {
      for (const item of plan) {
        const qTable = quoteIdent(item.table.name);
        const useRowid = !item.table.withoutRowid;
        const pkCols = item.table.primaryKey;
        const keyCols = useRowid ? ["_rowid_"] : pkCols;
        const selectCols = [
          ...keyCols.map((k) => (k === "_rowid_" ? "_rowid_ AS __tm_rowid__" : quoteIdent(k))),
          ...item.columns.map((c) => quoteIdent(c.column)),
        ].join(", ");

        const rows = db.all(`SELECT ${selectCols} FROM ${qTable}`);
        let updatedRows = 0;

        for (const row of rows) {
          const setClauses = [];
          const params = [];
          for (const colSpec of item.columns) {
            const rawVal = row[colSpec.column];
            if (rawVal === null || rawVal === undefined) continue;
            const anonVal = synthesizePiiValue(colSpec.kind, rawVal, seed);
            setClauses.push(`${quoteIdent(colSpec.column)} = ?`);
            params.push(anonVal);
            totalCellsScrubbed++;
          }
          if (setClauses.length === 0) continue;

          const whereSql = keyCols
            .map((k) => {
              const rowKey = k === "_rowid_" ? "__tm_rowid__" : k;
              params.push(row[rowKey]);
              return `${k === "_rowid_" ? "_rowid_" : quoteIdent(k)} = ?`;
            })
            .join(" AND ");

          db.run(`UPDATE ${qTable} SET ${setClauses.join(", ")} WHERE ${whereSql}`, params);
          updatedRows++;
        }

        reportTables.push({
          table: item.table.name,
          columns: item.columns,
          rowsUpdated: updatedRows,
        });
      }

      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      throw err;
    }

    db.exec("PRAGMA foreign_keys = ON;");
    const fkViolations = db.all("PRAGMA foreign_key_check;");

    return {
      inputDbPath: absIn,
      outputDbPath: absOut,
      tablesScrubbed: reportTables,
      totalCellsScrubbed,
      fkViolations,
      fkIntegrityOk: fkViolations.length === 0,
    };
  } finally {
    db.close();
  }
}
