#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import {
  openDatabase,
  introspectSchema,
  diffDatabases,
  generateMigrationSql,
  adviseQuery,
  adviseWorkload,
  createSnapshot,
  listSnapshots,
  diffSnapshots,
  restoreSnapshot,
  anonymizeDatabase,
  generateErSvg,
  startStudio,
} from "../src/index.mjs";

const VERSION = "1.0.0";

function printHelp() {
  console.log(`sqlite-time-machine v${VERSION} — Zero-dependency SQLite diff, migrations, profiler, snapshots & explorer

Usage:
  sqlite-tm inspect <db> [--json]
  sqlite-tm diff <a.db> <b.db> [--sql <migration.sql>] [--rows] [--include-row-sql] [--json]
  sqlite-tm diff --snap <snapA> <snapB> [--store <dir>] [--sql <migration.sql>] [--rows] [--json]
  sqlite-tm advise <db> (--query "<sql>" | --file <workload.sql>) [--json]
  sqlite-tm er <db> --out <schema.svg> [--theme dark|light]
  sqlite-tm snap <db> -m "<message>" [--store <dir>]
  sqlite-tm log [--store <dir>] [--json]
  sqlite-tm restore <snapId> --to <db> [--store <dir>] [--no-backup]
  sqlite-tm anonymize <in.db> <out.db> [--seed <seed>] [--json]
  sqlite-tm studio <db> [--port 3880] [--store <dir>]

Options:
  -h, --help      Show help
  -v, --version   Show version
`);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg === "-v" || arg === "--version") flags.version = true;
    else if (arg === "-m" || arg === "--message") flags.message = argv[++i];
    else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (
        ["json", "rows", "include-row-sql", "snap", "no-backup"].includes(key) ||
        !next ||
        next.startsWith("-")
      ) {
        flags[key] = true;
      } else {
        flags[key] = argv[++i];
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function printDiffHuman(diff, showRows) {
  console.log(`Schema fingerprint: ${diff.oldFingerprint} -> ${diff.newFingerprint}`);
  if (!diff.schemaChanged) {
    console.log("Schema: identical");
  } else {
    for (const t of diff.schema.tables.added) console.log(`  + TABLE ${t.name} (${t.columns.length} cols)`);
    for (const t of diff.schema.tables.dropped) console.log(`  - TABLE ${t.name}`);
    for (const m of diff.schema.tables.modified) {
      console.log(`  ~ TABLE ${m.name}${m.requiresRebuild ? " [rebuild required]" : ""}`);
      for (const c of m.columns.added) console.log(`      + COL ${c.name} ${c.type}`);
      for (const c of m.columns.dropped) console.log(`      - COL ${c.name}`);
      for (const c of m.columns.altered) console.log(`      ~ COL ${c.name}: ${c.old.type} -> ${c.new.type}`);
    }
    for (const idx of diff.schema.indexes.added) console.log(`  + INDEX ${idx.name} on ${idx.table}`);
    for (const idx of diff.schema.indexes.dropped) console.log(`  - INDEX ${idx.name}`);
    for (const v of diff.schema.views.added) console.log(`  + VIEW ${v.name}`);
    for (const v of diff.schema.views.dropped) console.log(`  - VIEW ${v.name}`);
    for (const tr of diff.schema.triggers.added) console.log(`  + TRIGGER ${tr.name}`);
    for (const tr of diff.schema.triggers.dropped) console.log(`  - TRIGGER ${tr.name}`);
  }

  if (showRows) {
    console.log(`\nRow changes: ${diff.totalRowChanges} total`);
    for (const [tbl, r] of Object.entries(diff.rows)) {
      console.log(`  ${tbl}: +${r.inserted.length} inserted, ~${r.updated.length} updated, -${r.deleted.length} deleted`);
    }
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    console.log(VERSION);
    return;
  }
  if (flags.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const [cmd, ...rest] = positionals;

  switch (cmd) {
    case "inspect": {
      const dbPath = rest[0];
      if (!dbPath) throw new Error("Usage: sqlite-tm inspect <db>");
      const db = openDatabase(dbPath, { readonly: true });
      try {
        const schema = introspectSchema(db);
        if (flags.json) {
          console.log(JSON.stringify(schema, null, 2));
        } else {
          console.log(`Database: ${dbPath} (backend: ${schema.backend})`);
          console.log(`Fingerprint: ${schema.fingerprint} | Tables: ${schema.tables.length} | Rows: ${schema.totalRows}`);
          for (const t of schema.tables) {
            console.log(`  - ${t.name} (${t.rowCount} rows, PK: [${t.primaryKey.join(", ") || "rowid"}], FKs: ${t.foreignKeys.length}, Indexes: ${t.indexes.length})`);
          }
        }
      } finally {
        db.close();
      }
      return;
    }

    case "diff": {
      const [a, b] = rest;
      if (!a || !b) throw new Error("Usage: sqlite-tm diff <a.db> <b.db> [--sql out.sql] [--rows]");
      const includeRows = Boolean(flags.rows || flags["include-row-sql"]);
      let diff;
      if (flags.snap) {
        const res = diffSnapshots(a, b, { storeDir: flags.store, includeRows });
        diff = res.diff;
      } else {
        diff = diffDatabases(a, b, { includeRows });
      }
      if (flags.sql) {
        const sql = generateMigrationSql(diff, { includeRowChanges: Boolean(flags["include-row-sql"]) });
        writeFileSync(flags.sql, sql, "utf8");
        console.log(`Wrote migration SQL to ${flags.sql}`);
      }
      if (flags.json) {
        console.log(JSON.stringify(diff, null, 2));
      } else {
        printDiffHuman(diff, includeRows);
      }
      return;
    }

    case "advise": {
      const dbPath = rest[0];
      if (!dbPath || (!flags.query && !flags.file)) {
        throw new Error('Usage: sqlite-tm advise <db> (--query "<sql>" | --file <workload.sql>)');
      }
      const db = openDatabase(dbPath, { readonly: true });
      try {
        const result = flags.file
          ? adviseWorkload(db, readFileSync(flags.file, "utf8"))
          : adviseQuery(db, flags.query);
        if (flags.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          const recs = result.recommendations ?? [];
          if (recs.length === 0) {
            console.log("No missing-index full-table scans detected.");
          } else {
            console.log(`Found ${recs.length} index recommendation(s):`);
            for (const r of recs) {
              console.log(`  • ${r.reason}`);
              console.log(`    ${r.sql}`);
            }
          }
        }
      } finally {
        db.close();
      }
      return;
    }

    case "er": {
      const dbPath = rest[0];
      if (!dbPath || !flags.out) throw new Error("Usage: sqlite-tm er <db> --out <schema.svg>");
      const db = openDatabase(dbPath, { readonly: true });
      try {
        const svg = generateErSvg(db, {
          theme: flags.theme === "light" ? "light" : "dark",
          title: `ER Diagram · ${basename(dbPath)}`,
        });
        writeFileSync(flags.out, svg, "utf8");
        console.log(`Wrote ER diagram SVG to ${flags.out}`);
      } finally {
        db.close();
      }
      return;
    }

    case "snap": {
      const dbPath = rest[0];
      if (!dbPath) throw new Error('Usage: sqlite-tm snap <db> -m "<message>"');
      const { entry, storeDir } = createSnapshot(dbPath, {
        message: flags.message,
        storeDir: flags.store,
      });
      console.log(
        `Snapshot ${entry.id} saved to ${storeDir} (${entry.tableCount} tables, ${entry.totalRows} rows, ${entry.compressedBytes} bytes gz)`
      );
      return;
    }

    case "log": {
      const snaps = listSnapshots({ storeDir: flags.store });
      if (flags.json) {
        console.log(JSON.stringify(snaps, null, 2));
      } else if (snaps.length === 0) {
        console.log("No snapshots found.");
      } else {
        for (const s of snaps) {
          console.log(
            `${s.id}  ${s.createdAt}  ${s.tableCount} tables  ${s.totalRows} rows  ${Math.round(s.compressedBytes / 1024)}KB  "${s.message}"`
          );
        }
      }
      return;
    }

    case "restore": {
      const snapId = rest[0];
      const target = flags.to;
      if (!snapId || !target) throw new Error("Usage: sqlite-tm restore <snapId> --to <db>");
      const res = restoreSnapshot(snapId, target, {
        storeDir: flags.store,
        backup: !flags["no-backup"],
      });
      console.log(`Restored snapshot ${res.snapshot.id} -> ${res.restoredPath}`);
      if (res.backupPath) console.log(`Safety backup created at ${res.backupPath}`);
      return;
    }

    case "anonymize": {
      const [inDb, outDb] = rest;
      if (!inDb || !outDb) throw new Error("Usage: sqlite-tm anonymize <in.db> <out.db>");
      const res = anonymizeDatabase(inDb, outDb, { seed: flags.seed });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Anonymized ${res.totalCellsScrubbed} cells across ${res.tablesScrubbed.length} table(s) -> ${res.outputDbPath}`
        );
        console.log(`Foreign-key integrity check: ${res.fkIntegrityOk ? "PASSED (0 violations)" : "FAILED"}`);
      }
      return;
    }

    case "studio": {
      const dbPath = rest[0];
      if (!dbPath) throw new Error("Usage: sqlite-tm studio <db> [--port 3880]");
      const port = flags.port ? Number(flags.port) : 3880;
      const studio = await startStudio(dbPath, { port, storeDir: flags.store });
      console.log(`sqlite-time-machine Studio running at ${studio.url}`);
      console.log("Press Ctrl+C to stop.");
      process.on("SIGINT", async () => {
        await studio.close();
        process.exit(0);
      });
      return;
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run "sqlite-tm --help" for usage.`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
