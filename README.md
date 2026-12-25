# sqlite-time-machine

[![CI](https://github.com/AI-GrandFather/sqlite-time-machine/actions/workflows/ci.yml/badge.svg)](https://github.com/AI-GrandFather/sqlite-time-machine/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

**Zero-dependency SQLite schema & row-level diff engine, idempotent SQL migration generator, `EXPLAIN QUERY PLAN` index advisor, Git-style snapshots, FK-preserving PII anonymizer, SVG ER diagrams, and local visual explorer.**

No `node_modules`. No native compilation. No Docker. Runs directly on Node.js 22.5+'s built-in `node:sqlite` with automatic fallback to `python3` stdlib `sqlite3` or the `sqlite3` CLI on older Node 20 environments.

![Terminal demo of sqlite-time-machine](docs/demo.svg)

Run it without cloning or installing (Node.js 20 or newer):

```bash
npx github:AI-GrandFather/sqlite-time-machine diff v1.db v2.db --rows
```

[What changed in the latest version](CHANGELOG.md)

## Why this exists

Most SQLite tools either require native C++ add-ons (`better-sqlite3`), pull in dozens of dependencies, or only compare schemas without touching data, query plans, or rollback safety. `sqlite-time-machine` puts the full SQLite lifecycle in one zero-dependency package:

- **Schema & Row Diff Engine** — Compares tables, columns, primary keys, foreign keys, indexes, views, triggers, and primary-key-matched row inserts, deletes, and column-level updates.
- **Safe Idempotent Migration Generator** — Emits transaction-wrapped SQL (`BEGIN TRANSACTION; ... COMMIT;`) using SQLite's 4-step table-rebuild pattern automatically whenever columns are dropped/altered or constraints change, and preserves table indexes and triggers across rebuilds.
- **`EXPLAIN QUERY PLAN` Index Advisor** — Detects full-table `SCAN` operations and temp B-tree sorts on single queries or `.sql` workloads, resolves table aliases, orders composite index columns by equality → range → sort, and outputs exact `CREATE INDEX IF NOT EXISTS` statements.
- **Git-Style Content-Addressed Snapshots** — Stores gzip-compressed, SHA-256 deduplicated database snapshots in `.sqlite-tm/` with `snap`, `log`, `diff --snap`, and atomic `restore` (with automatic safety backups and integrity verification).
- **FK-Preserving Deterministic PII Anonymizer** — Clones production databases and deterministically scrubs emails, phones, names, addresses, IPs, and tokens/SSNs while keeping foreign-key equivalence classes synchronized so `PRAGMA foreign_key_check` passes with zero violations.
- **Self-Contained SVG ER Diagrams** — Generates dark or light Entity-Relationship diagrams directly from `PRAGMA foreign_key_list` with PK/FK badges, row counts, and orthogonal relationship routing.
- **Zero-CDN Local Studio** — Built-in web explorer (`http://localhost:3880`) with paginated table search, interactive zoomable ER diagram, SQL playground with live `EXPLAIN QUERY PLAN` + Index Advisor warnings, and snapshot timeline diff/restore.

## Quick Start

```bash
git clone https://github.com/AI-GrandFather/sqlite-time-machine.git
cd sqlite-time-machine
npm test
```

Run the CLI directly with Node.js (no install step required):

```bash
node bin/sqlite-tm.mjs --help
```

Or link it globally:

```bash
npm link
sqlite-tm --help
```

## CLI Reference

### 1. Inspect a database

```bash
sqlite-tm inspect app.sqlite
sqlite-tm inspect app.sqlite --json
```

### 2. Diff two databases & generate a safe migration

```bash
# Compare schemas + row-level changes
sqlite-tm diff v1.sqlite v2.sqlite --rows

# Generate an idempotent SQL migration (uses SQLite table-rebuild when needed)
sqlite-tm diff v1.sqlite v2.sqlite --sql migration.sql

# Include row-level INSERT / UPDATE / DELETE statements in the migration
sqlite-tm diff v1.sqlite v2.sqlite --rows --include-row-sql --sql full-sync.sql
```

### 3. Profile queries & get missing-index recommendations

```bash
sqlite-tm advise app.sqlite --query "SELECT * FROM orders WHERE status = 'paid' ORDER BY created_at DESC"
sqlite-tm advise app.sqlite --file queries.sql
```

### 4. Git-style time-travel snapshots

```bash
# Save a content-addressed, gzipped snapshot to .sqlite-tm/
sqlite-tm snap app.sqlite -m "Before billing schema migration"

# View snapshot history
sqlite-tm log

# Diff any two snapshots (supports ID prefixes, HEAD, HEAD~1)
sqlite-tm diff --snap HEAD~1 HEAD --rows

# Atomically restore a snapshot (creates a .bak timestamped safety copy first)
sqlite-tm restore HEAD~1 --to app.sqlite
```

### 5. Anonymize PII for staging / local dev

```bash
sqlite-tm anonymize prod.sqlite staging.sqlite --seed "team-dev-2026"
```

Same seed + same input value always produces the same synthetic value across tables, including across foreign-key parent/child columns.

### 6. Generate an SVG ER Diagram

```bash
sqlite-tm er app.sqlite --out schema.svg
sqlite-tm er app.sqlite --out schema-light.svg --theme light
```

### 7. Launch Local Visual Studio

```bash
sqlite-tm studio app.sqlite --port 3880
```

## Programmatic API

```js
import {
  openDatabase,
  introspectSchema,
  diffDatabases,
  generateMigrationSql,
  adviseQuery,
  createSnapshot,
  diffSnapshots,
  restoreSnapshot,
  anonymizeDatabase,
  generateErSvg,
  startStudio,
} from "sqlite-time-machine";

const diff = diffDatabases("v1.sqlite", "v2.sqlite", { includeRows: true });
const sql = generateMigrationSql(diff, { includeRowChanges: false });

const db = openDatabase("v1.sqlite", { readonly: true });
const advice = adviseQuery(db, "SELECT * FROM orders WHERE status = 'paid'");
const svg = generateErSvg(db, { theme: "dark" });
db.close();
```

## Runtime Compatibility

| Environment | SQLite Driver Used | External Dependencies |
| --- | --- | --- |
| Node.js 22.5+ / 24+ / 26+ | Built-in `node:sqlite` (`DatabaseSync`) | 0 |
| Node.js 20.x with Python 3 | Automatic `python3` stdlib `sqlite3` fallback | 0 |
| Node.js 20.x with `sqlite3` CLI | Automatic `sqlite3 -json` fallback | 0 |

## License

MIT © 2026 [Mian Muhammad Athar](https://atharbuilds.com)
