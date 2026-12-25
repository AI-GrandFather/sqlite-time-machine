import {
  openDatabase,
  introspectSchema,
  quoteIdent,
  sqlLiteral,
  normalizeValue,
  valuesEqual,
} from "./db.mjs";

function normalizeSql(sql) {
  return String(sql ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function columnSignature(col) {
  return JSON.stringify({
    type: col.type.toUpperCase(),
    notnull: col.notnull,
    dflt_value: col.dflt_value,
    pk: col.pk,
  });
}

function fkSignature(fk) {
  return JSON.stringify({
    table: fk.table,
    from: fk.from,
    to: fk.to,
    on_update: fk.on_update,
    on_delete: fk.on_delete,
  });
}

function diffTableSchema(oldTable, newTable) {
  const oldCols = new Map(oldTable.columns.map((c) => [c.name, c]));
  const newCols = new Map(newTable.columns.map((c) => [c.name, c]));

  const addedCols = [];
  const droppedCols = [];
  const alteredCols = [];

  for (const col of newTable.columns) {
    if (!oldCols.has(col.name)) {
      addedCols.push(col);
    } else {
      const prev = oldCols.get(col.name);
      if (columnSignature(prev) !== columnSignature(col)) {
        alteredCols.push({ name: col.name, old: prev, new: col });
      }
    }
  }
  for (const col of oldTable.columns) {
    if (!newCols.has(col.name)) {
      droppedCols.push(col);
    }
  }

  const oldFkMap = new Map(oldTable.foreignKeys.map((fk) => [fkSignature(fk), fk]));
  const newFkMap = new Map(newTable.foreignKeys.map((fk) => [fkSignature(fk), fk]));

  const addedFks = [];
  const droppedFks = [];
  for (const [sig, fk] of newFkMap) {
    if (!oldFkMap.has(sig)) addedFks.push(fk);
  }
  for (const [sig, fk] of oldFkMap) {
    if (!newFkMap.has(sig)) droppedFks.push(fk);
  }

  const pkChanged = JSON.stringify(oldTable.primaryKey) !== JSON.stringify(newTable.primaryKey);
  const optionsChanged =
    oldTable.withoutRowid !== newTable.withoutRowid || oldTable.strict !== newTable.strict;

  const addedRequiresRebuild = addedCols.some(
    (c) => (c.notnull && c.dflt_value === null) || c.pk > 0
  );

  const hasChanges =
    addedCols.length > 0 ||
    droppedCols.length > 0 ||
    alteredCols.length > 0 ||
    addedFks.length > 0 ||
    droppedFks.length > 0 ||
    pkChanged ||
    optionsChanged;

  if (!hasChanges) return null;

  const requiresRebuild =
    droppedCols.length > 0 ||
    alteredCols.length > 0 ||
    addedFks.length > 0 ||
    droppedFks.length > 0 ||
    pkChanged ||
    optionsChanged ||
    addedRequiresRebuild;

  return {
    name: newTable.name,
    oldTable,
    newTable,
    columns: {
      added: addedCols,
      dropped: droppedCols,
      altered: alteredCols,
    },
    foreignKeys: {
      added: addedFks,
      dropped: droppedFks,
    },
    pkChanged,
    optionsChanged,
    requiresRebuild,
  };
}

function loadRowsKeyed(db, table, keyColumns, maxRows) {
  const qTable = quoteIdent(table.name);
  const useRowid = keyColumns.length === 1 && keyColumns[0] === "_rowid_";
  const selectCols = useRowid ? "_rowid_, *" : "*";
  const rows = db.all(`SELECT ${selectCols} FROM ${qTable} LIMIT ?`, [maxRows + 1]);
  const truncated = rows.length > maxRows;
  if (truncated) rows.pop();

  const map = new Map();
  for (const row of rows) {
    const keyObj = {};
    for (const k of keyColumns) {
      keyObj[k] = normalizeValue(row[k]);
    }
    const keyStr = JSON.stringify(keyObj);
    map.set(keyStr, { key: keyObj, row });
  }
  return { map, truncated };
}

function diffTableRows(oldDb, newDb, oldTable, newTable, maxRowsPerTable) {
  const oldColNames = new Set(oldTable.columns.map((c) => c.name));
  const newColNames = newTable.columns.map((c) => c.name);
  const commonCols = newColNames.filter((c) => oldColNames.has(c));

  let keyColumns = [];
  if (
    newTable.primaryKey.length > 0 &&
    newTable.primaryKey.every((pk) => oldColNames.has(pk))
  ) {
    keyColumns = newTable.primaryKey;
  } else if (!oldTable.withoutRowid && !newTable.withoutRowid) {
    keyColumns = ["_rowid_"];
  } else {
    keyColumns = commonCols;
  }

  const oldLoaded = loadRowsKeyed(oldDb, oldTable, keyColumns, maxRowsPerTable);
  const newLoaded = loadRowsKeyed(newDb, newTable, keyColumns, maxRowsPerTable);

  const inserted = [];
  const deleted = [];
  const updated = [];

  for (const [keyStr, newEntry] of newLoaded.map) {
    const oldEntry = oldLoaded.map.get(keyStr);
    if (!oldEntry) {
      inserted.push({ key: newEntry.key, row: newEntry.row });
    } else {
      const changes = {};
      let changed = false;
      const newColMeta = new Map(newTable.columns.map((c) => [c.name, c]));
      for (const col of newColNames) {
        if (!oldColNames.has(col)) {
          const val = newEntry.row[col];
          const meta = newColMeta.get(col);
          let defVal = null;
          if (meta && meta.dflt_value !== null) {
            const rawDef = meta.dflt_value.trim();
            if (/^'.*'$/.test(rawDef)) defVal = rawDef.slice(1, -1).replace(/''/g, "'");
            else if (/^-?\d+(?:\.\d+)?$/.test(rawDef)) defVal = Number(rawDef);
            else if (/^NULL$/i.test(rawDef)) defVal = null;
            else defVal = rawDef;
          }
          if (!valuesEqual(val, defVal)) {
            changes[col] = { old: defVal, new: val };
            changed = true;
          }
          continue;
        }
        if (!valuesEqual(oldEntry.row[col], newEntry.row[col])) {
          changes[col] = { old: oldEntry.row[col], new: newEntry.row[col] };
          changed = true;
        }
      }
      if (changed) {
        updated.push({ key: newEntry.key, changes, newRow: newEntry.row });
      }
    }
  }

  for (const [keyStr, oldEntry] of oldLoaded.map) {
    if (!newLoaded.map.has(keyStr)) {
      deleted.push({ key: oldEntry.key, row: oldEntry.row });
    }
  }

  return {
    table: newTable.name,
    keyColumns,
    truncated: oldLoaded.truncated || newLoaded.truncated,
    inserted,
    deleted,
    updated,
  };
}

/**
 * Diff two SQLite database files (schema + optional row-level diff).
 * @param {string} oldDbPath
 * @param {string} newDbPath
 * @param {{ includeRows?: boolean, maxRowsPerTable?: number, tables?: string[] | null }} [options]
 */
export function diffDatabases(oldDbPath, newDbPath, options = {}) {
  const { includeRows = true, maxRowsPerTable = 50000, tables: filterTables = null } = options;
  const oldDb = openDatabase(oldDbPath, { readonly: true });
  const newDb = openDatabase(newDbPath, { readonly: true });

  try {
    const oldSchema = introspectSchema(oldDb);
    const newSchema = introspectSchema(newDb);

    const allowed = filterTables ? new Set(filterTables) : null;
    const oldTables = new Map(
      oldSchema.tables.filter((t) => !allowed || allowed.has(t.name)).map((t) => [t.name, t])
    );
    const newTables = new Map(
      newSchema.tables.filter((t) => !allowed || allowed.has(t.name)).map((t) => [t.name, t])
    );

    const addedTables = [];
    const droppedTables = [];
    const modifiedTables = [];

    for (const [name, t] of newTables) {
      if (!oldTables.has(name)) {
        addedTables.push(t);
      } else {
        const mod = diffTableSchema(oldTables.get(name), t);
        if (mod) modifiedTables.push(mod);
      }
    }
    for (const [name, t] of oldTables) {
      if (!newTables.has(name)) {
        droppedTables.push(t);
      }
    }

    const diffObjects = (oldArr, newArr) => {
      const oldMap = new Map(oldArr.map((x) => [x.name, x]));
      const newMap = new Map(newArr.map((x) => [x.name, x]));
      const added = [];
      const dropped = [];
      const modified = [];
      for (const [name, item] of newMap) {
        if (!oldMap.has(name)) added.push(item);
        else if (normalizeSql(oldMap.get(name).sql) !== normalizeSql(item.sql)) {
          modified.push({ name, old: oldMap.get(name), new: item });
        }
      }
      for (const [name, item] of oldMap) {
        if (!newMap.has(name)) dropped.push(item);
      }
      return { added, dropped, modified };
    };

    const indexes = diffObjects(oldSchema.indexes, newSchema.indexes);
    const views = diffObjects(oldSchema.views, newSchema.views);
    const triggers = diffObjects(oldSchema.triggers, newSchema.triggers);

    const rows = {};
    if (includeRows) {
      for (const [name, newT] of newTables) {
        if (oldTables.has(name)) {
          const rDiff = diffTableRows(oldDb, newDb, oldTables.get(name), newT, maxRowsPerTable);
          if (rDiff.inserted.length || rDiff.deleted.length || rDiff.updated.length) {
            rows[name] = rDiff;
          }
        } else {
          const allRows = newDb.all(`SELECT * FROM ${quoteIdent(name)} LIMIT ?`, [maxRowsPerTable]);
          if (allRows.length > 0) {
            rows[name] = {
              table: name,
              keyColumns: newT.primaryKey.length ? newT.primaryKey : ["_rowid_"],
              truncated: false,
              inserted: allRows.map((row) => ({ key: null, row })),
              deleted: [],
              updated: [],
            };
          }
        }
      }
    }

    const schemaChanged =
      addedTables.length > 0 ||
      droppedTables.length > 0 ||
      modifiedTables.length > 0 ||
      indexes.added.length > 0 ||
      indexes.dropped.length > 0 ||
      indexes.modified.length > 0 ||
      views.added.length > 0 ||
      views.dropped.length > 0 ||
      views.modified.length > 0 ||
      triggers.added.length > 0 ||
      triggers.dropped.length > 0 ||
      triggers.modified.length > 0;

    const totalRowChanges = Object.values(rows).reduce(
      (sum, r) => sum + r.inserted.length + r.deleted.length + r.updated.length,
      0
    );

    return {
      oldDbPath,
      newDbPath,
      oldFingerprint: oldSchema.fingerprint,
      newFingerprint: newSchema.fingerprint,
      oldSchema,
      newSchema,
      schemaChanged,
      totalRowChanges,
      schema: {
        tables: {
          added: addedTables,
          dropped: droppedTables,
          modified: modifiedTables,
        },
        indexes,
        views,
        triggers,
      },
      rows,
    };
  } finally {
    oldDb.close();
    newDb.close();
  }
}

function makeCreateIfNotExists(sql, kind) {
  const re = new RegExp(`^CREATE\\s+(UNIQUE\\s+)?${kind}\\s+(?!IF\\s+NOT\\s+EXISTS)`, "i");
  return sql.replace(re, (_, uniq) => `CREATE ${uniq ?? ""}${kind} IF NOT EXISTS `);
}

function rewriteCreateTableName(createSql, tempName) {
  const re = new RegExp(
    '^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*)',
    "i"
  );
  return createSql.replace(re, `CREATE TABLE ${quoteIdent(tempName)}`);
}

function buildColumnDefinition(col) {
  const parts = [quoteIdent(col.name)];
  if (col.type) parts.push(col.type);
  if (col.notnull) parts.push("NOT NULL");
  if (col.dflt_value !== null) parts.push(`DEFAULT ${col.dflt_value}`);
  return parts.join(" ");
}

function buildWhereClause(keyObj) {
  return Object.entries(keyObj)
    .map(([col, val]) => {
      const ident = col === "_rowid_" ? "_rowid_" : quoteIdent(col);
      if (val === null || val === undefined) return `${ident} IS NULL`;
      if (val && typeof val === "object" && typeof val.__blob_hex__ === "string") {
        return `${ident} = X'${val.__blob_hex__}'`;
      }
      return `${ident} = ${sqlLiteral(val)}`;
    })
    .join(" AND ");
}

/**
 * Generate a safe, idempotent, transaction-wrapped SQL migration script
 * from a diffDatabases() result. Uses SQLite's table-rebuild pattern
 * whenever columns are dropped/altered or constraints change.
 *
 * @param {ReturnType<typeof diffDatabases>} diff
 * @param {{ includeRowChanges?: boolean }} [options]
 * @returns {string}
 */
export function generateMigrationSql(diff, options = {}) {
  const { includeRowChanges = false } = options;
  const lines = [];
  lines.push("-- Generated by sqlite-time-machine");
  lines.push(`-- From fingerprint: ${diff.oldFingerprint} -> ${diff.newFingerprint}`);
  lines.push("PRAGMA foreign_keys = OFF;");
  lines.push("BEGIN TRANSACTION;");
  lines.push("");

  const rebuiltTables = new Set();

  for (const tr of [...diff.schema.triggers.dropped, ...diff.schema.triggers.modified.map((m) => m.old)]) {
    lines.push(`DROP TRIGGER IF EXISTS ${quoteIdent(tr.name)};`);
  }
  for (const vw of [...diff.schema.views.dropped, ...diff.schema.views.modified.map((m) => m.old)]) {
    lines.push(`DROP VIEW IF EXISTS ${quoteIdent(vw.name)};`);
  }

  for (const idx of [...diff.schema.indexes.dropped, ...diff.schema.indexes.modified.map((m) => m.old)]) {
    lines.push(`DROP INDEX IF EXISTS ${quoteIdent(idx.name)};`);
  }

  for (const tbl of diff.schema.tables.added) {
    lines.push(`-- Added table: ${tbl.name}`);
    lines.push(makeCreateIfNotExists(tbl.sql, "TABLE").replace(/;?\s*$/, ";"));
    lines.push("");
  }

  for (const mod of diff.schema.tables.modified) {
    if (!mod.requiresRebuild) {
      lines.push(`-- Alter table (in-place): ${mod.name}`);
      for (const col of mod.columns.added) {
        lines.push(`ALTER TABLE ${quoteIdent(mod.name)} ADD COLUMN ${buildColumnDefinition(col)};`);
      }
      lines.push("");
    } else {
      rebuiltTables.add(mod.name);
      const tmpName = `__sqlite_tm_new_${mod.name}`;
      const oldColSet = new Set(mod.oldTable.columns.map((c) => c.name));
      const commonCols = mod.newTable.columns.filter((c) => oldColSet.has(c.name));
      const insertColList = commonCols.map((c) => quoteIdent(c.name)).join(", ");
      const selectColList = commonCols
        .map((c) => {
          const q = quoteIdent(c.name);
          if (c.notnull && c.dflt_value !== null) {
            return `COALESCE(${q}, ${c.dflt_value})`;
          }
          return q;
        })
        .join(", ");

      lines.push(`-- Safe table rebuild: ${mod.name}`);
      lines.push(`DROP TABLE IF EXISTS ${quoteIdent(tmpName)};`);
      lines.push(rewriteCreateTableName(mod.newTable.sql, tmpName).replace(/;?\s*$/, ";"));
      if (commonCols.length > 0) {
        lines.push(
          `INSERT INTO ${quoteIdent(tmpName)} (${insertColList}) SELECT ${selectColList} FROM ${quoteIdent(mod.name)};`
        );
      }
      lines.push(`DROP TABLE ${quoteIdent(mod.name)};`);
      lines.push(`ALTER TABLE ${quoteIdent(tmpName)} RENAME TO ${quoteIdent(mod.name)};`);
      lines.push("");
    }
  }

  for (const tbl of diff.schema.tables.dropped) {
    lines.push(`DROP TABLE IF EXISTS ${quoteIdent(tbl.name)};`);
  }

  const indexesToCreate = new Map();
  for (const idx of diff.schema.indexes.added) indexesToCreate.set(idx.name, idx);
  for (const m of diff.schema.indexes.modified) indexesToCreate.set(m.new.name, m.new);
  for (const idx of diff.newSchema.indexes) {
    if (rebuiltTables.has(idx.table)) indexesToCreate.set(idx.name, idx);
  }
  for (const idx of indexesToCreate.values()) {
    lines.push(makeCreateIfNotExists(idx.sql, "INDEX").replace(/;?\s*$/, ";"));
  }

  for (const vw of [...diff.schema.views.added, ...diff.schema.views.modified.map((m) => m.new)]) {
    lines.push(makeCreateIfNotExists(vw.sql, "VIEW").replace(/;?\s*$/, ";"));
  }

  const triggersToCreate = new Map();
  for (const tr of diff.schema.triggers.added) triggersToCreate.set(tr.name, tr);
  for (const m of diff.schema.triggers.modified) triggersToCreate.set(m.new.name, m.new);
  for (const tr of diff.newSchema.triggers) {
    if (rebuiltTables.has(tr.table)) triggersToCreate.set(tr.name, tr);
  }

  if (includeRowChanges && Object.keys(diff.rows).length > 0) {
    // Temporarily drop remaining triggers on tables receiving row-level DML so triggers do not double-fire
    const tablesWithDml = new Set(Object.keys(diff.rows));
    for (const tr of diff.newSchema.triggers) {
      if (tablesWithDml.has(tr.table)) {
        lines.push(`DROP TRIGGER IF EXISTS ${quoteIdent(tr.name)};`);
        triggersToCreate.set(tr.name, tr);
      }
    }
    lines.push("");
    lines.push("-- Row-level data changes");
    for (const [tableName, rDiff] of Object.entries(diff.rows)) {
      const qTable = quoteIdent(tableName);
      for (const del of rDiff.deleted) {
        lines.push(`DELETE FROM ${qTable} WHERE ${buildWhereClause(del.key)};`);
      }
      for (const upd of rDiff.updated) {
        const sets = Object.entries(upd.changes)
          .map(([col, ch]) => `${quoteIdent(col)} = ${sqlLiteral(ch.new)}`)
          .join(", ");
        lines.push(`UPDATE ${qTable} SET ${sets} WHERE ${buildWhereClause(upd.key)};`);
      }
      for (const ins of rDiff.inserted) {
        const cols = Object.keys(ins.row).filter((c) => c !== "_rowid_");
        const colSql = cols.map(quoteIdent).join(", ");
        const valSql = cols.map((c) => sqlLiteral(ins.row[c])).join(", ");
        lines.push(`INSERT INTO ${qTable} (${colSql}) VALUES (${valSql});`);
      }
    }
  }

  for (const tr of triggersToCreate.values()) {
    lines.push(makeCreateIfNotExists(tr.sql, "TRIGGER").replace(/;?\s*$/, ";"));
  }

  lines.push("");
  lines.push("COMMIT;");
  lines.push("PRAGMA foreign_keys = ON;");
  lines.push("PRAGMA foreign_key_check;");
  lines.push("");

  return lines.join("\n");
}
