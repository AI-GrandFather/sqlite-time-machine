import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  openDatabase,
  introspectSchema,
  diffDatabases,
  generateMigrationSql,
  adviseQuery,
  adviseWorkload,
  createSnapshot,
  listSnapshots,
  resolveSnapshot,
  diffSnapshots,
  restoreSnapshot,
  anonymizeDatabase,
  generateErSvg,
  startStudio,
} from "../src/index.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const CLI_PATH = resolve(__dirname, "..", "bin", "sqlite-tm.mjs");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.stack : String(err)}`);
  }
}

function seedV1(dbPath) {
  const db = openDatabase(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT,
      address TEXT,
      client_ip TEXT,
      api_token TEXT,
      legacy_flag INTEGER DEFAULT 0
    );

    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL,
      amount INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY,
      actor_email TEXT NOT NULL REFERENCES users(email),
      action TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE legacy_notes (
      id INTEGER PRIMARY KEY,
      body TEXT
    );

    CREATE INDEX idx_legacy_notes_body ON legacy_notes(body);
    CREATE VIEW active_orders AS SELECT id, user_id, amount FROM orders WHERE status = 'paid';
    CREATE TRIGGER trg_users_audit AFTER INSERT ON users BEGIN
      INSERT INTO audit_logs(actor_email, action, created_at) VALUES (NEW.email, 'signup', '2026-01-01');
    END;
  `);

  db.run(
    "INSERT INTO users (id, full_name, email, phone, address, client_ip, api_token, legacy_flag) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [1, "Alice Johnson", "alice@realcorp.com", "+1-415-555-9101", "742 Evergreen Terrace", "203.0.113.10", "sk_live_secret_alice_999", 1]
  );
  db.run(
    "INSERT INTO users (id, full_name, email, phone, address, client_ip, api_token, legacy_flag) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [2, "Bob Martinez", "bob@realcorp.com", "+1-415-555-9102", "1600 Market Street", "203.0.113.20", "sk_live_secret_bob_888", 0]
  );
  db.run(
    "INSERT INTO users (id, full_name, email, phone, address, client_ip, api_token, legacy_flag) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [3, "Carol Chen", "carol@realcorp.com", "+1-415-555-9103", "500 Howard Street", "203.0.113.30", "sk_live_secret_carol_777", 0]
  );

  // Insert 80 orders so full-table scan severity is high
  for (let i = 1; i <= 80; i++) {
    const uid = ((i - 1) % 3) + 1;
    const status = i % 3 === 0 ? "paid" : i % 3 === 1 ? "pending" : "refunded";
    const day = String((i % 28) + 1).padStart(2, "0");
    db.run(
      "INSERT INTO orders (id, user_id, status, amount, created_at) VALUES (?, ?, ?, ?, ?)",
      [i, uid, status, i * 100, `2026-06-${day}`]
    );
  }

  db.run("INSERT INTO legacy_notes (id, body) VALUES (?, ?)", [1, "old note"]);
  db.close();
}

function seedV2(dbPath) {
  const db = openDatabase(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT,
      address TEXT,
      client_ip TEXT,
      api_token TEXT,
      plan TEXT NOT NULL DEFAULT 'free'
    );

    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY,
      actor_email TEXT NOT NULL REFERENCES users(email),
      action TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE invoices (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      issued_at TEXT NOT NULL
    );

    CREATE INDEX idx_orders_status_created ON orders(status, created_at);
    CREATE VIEW active_orders AS SELECT id, user_id, amount, created_at FROM orders WHERE status = 'paid';
    CREATE TRIGGER trg_users_audit AFTER INSERT ON users BEGIN
      INSERT INTO audit_logs(actor_email, action, created_at) VALUES (NEW.email, 'signup_v2', '2026-01-01');
    END;
  `);

  // User 1 updated (plan -> 'pro'), User 2 unchanged, User 3 deleted, User 4 inserted
  db.run(
    "INSERT INTO users (id, full_name, email, phone, address, client_ip, api_token, plan) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [1, "Alice Johnson-Smith", "alice@realcorp.com", "+1-415-555-9101", "742 Evergreen Terrace", "203.0.113.10", "sk_live_secret_alice_999", "pro"]
  );
  db.run(
    "INSERT INTO users (id, full_name, email, phone, address, client_ip, api_token, plan) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [2, "Bob Martinez", "bob@realcorp.com", "+1-415-555-9102", "1600 Market Street", "203.0.113.20", "sk_live_secret_bob_888", "free"]
  );
  db.run(
    "INSERT INTO users (id, full_name, email, phone, address, client_ip, api_token, plan) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [4, "David Kim", "david@realcorp.com", "+1-415-555-9104", "101 Main Street", "203.0.113.40", "sk_live_secret_david_666", "enterprise"]
  );

  // Keep orders for users 1 & 2, modify order #1 amount, add order #81 for user 4
  for (let i = 1; i <= 80; i++) {
    const uid = ((i - 1) % 3) + 1;
    if (uid === 3) continue; // removed along with user 3
    const status = i === 1 ? "paid" : i % 3 === 0 ? "paid" : i % 3 === 1 ? "pending" : "refunded";
    const amount = i === 1 ? 999.5 : i * 100;
    const day = String((i % 28) + 1).padStart(2, "0");
    db.run(
      "INSERT INTO orders (id, user_id, status, amount, created_at) VALUES (?, ?, ?, ?, ?)",
      [i, uid, status, amount, `2026-06-${day}`]
    );
  }
  db.run(
    "INSERT INTO orders (id, user_id, status, amount, created_at) VALUES (?, ?, ?, ?, ?)",
    [81, 4, "paid", 2500.0, "2026-07-01"]
  );
  db.run("INSERT INTO invoices (id, order_id, issued_at) VALUES (?, ?, ?)", [1, 81, "2026-07-02"]);
  db.close();
}

const workDir = mkdtempSync(join(tmpdir(), "sqlite-tm-test-"));
const v1Path = join(workDir, "v1.sqlite");
const v2Path = join(workDir, "v2.sqlite");

console.log("\nsqlite-time-machine test suite\n");

try {
  seedV1(v1Path);
  seedV2(v2Path);

  await test("1. Introspection works on primary node:sqlite backend", () => {
    const db = openDatabase(v1Path, { readonly: true });
    try {
      const schema = introspectSchema(db);
      assert.equal(schema.tables.length, 4);
      assert.equal(schema.views.length, 1);
      assert.equal(schema.triggers.length, 1);
      assert.equal(schema.indexes.length, 1);
      const orders = schema.tables.find((t) => t.name === "orders");
      assert.equal(orders.rowCount, 80);
      assert.equal(orders.foreignKeys.length, 1);
      assert.equal(orders.foreignKeys[0].table, "users");
    } finally {
      db.close();
    }
  });

  await test("2. Python3 fallback backend produces identical schema fingerprint", () => {
    const dbPrimary = openDatabase(v1Path, { readonly: true });
    const dbFallback = openDatabase(v1Path, { readonly: true, backend: "python3" });
    try {
      const s1 = introspectSchema(dbPrimary);
      const s2 = introspectSchema(dbFallback);
      assert.equal(dbFallback.backend, "python3:sqlite3");
      assert.equal(s1.fingerprint, s2.fingerprint);
      assert.equal(s1.totalRows, s2.totalRows);
    } finally {
      dbPrimary.close();
      dbFallback.close();
    }
  });

  let v1ToV2Diff;
  await test("3. Schema & row-level diff accurately detects tables, columns, FKs, indexes, views, triggers & rows", () => {
    v1ToV2Diff = diffDatabases(v1Path, v2Path, { includeRows: true });
    assert.equal(v1ToV2Diff.schemaChanged, true);
    assert.deepEqual(v1ToV2Diff.schema.tables.added.map((t) => t.name), ["invoices"]);
    assert.deepEqual(v1ToV2Diff.schema.tables.dropped.map((t) => t.name), ["legacy_notes"]);

    const usersMod = v1ToV2Diff.schema.tables.modified.find((m) => m.name === "users");
    assert.ok(usersMod);
    assert.equal(usersMod.requiresRebuild, true);
    assert.deepEqual(usersMod.columns.added.map((c) => c.name), ["plan"]);
    assert.deepEqual(usersMod.columns.dropped.map((c) => c.name), ["legacy_flag"]);

    const ordersMod = v1ToV2Diff.schema.tables.modified.find((m) => m.name === "orders");
    assert.ok(ordersMod);
    assert.equal(ordersMod.requiresRebuild, true);
    assert.equal(ordersMod.columns.altered[0].name, "amount");

    assert.equal(v1ToV2Diff.schema.indexes.added[0].name, "idx_orders_status_created");
    assert.equal(v1ToV2Diff.schema.indexes.dropped[0].name, "idx_legacy_notes_body");
    assert.equal(v1ToV2Diff.schema.views.modified[0].name, "active_orders");
    assert.equal(v1ToV2Diff.schema.triggers.modified[0].name, "trg_users_audit");

    // Row diff on users: 1 inserted (id=4), 1 deleted (id=3), 1 updated (id=1)
    assert.equal(v1ToV2Diff.rows.users.inserted.length, 1);
    assert.equal(v1ToV2Diff.rows.users.deleted.length, 1);
    assert.equal(v1ToV2Diff.rows.users.updated.length, 1);
    assert.equal(v1ToV2Diff.rows.users.updated[0].changes.full_name.new, "Alice Johnson-Smith");
  });

  await test("4. Applying generated SQL migration (with safe table rebuild + rows) turns v1 into exact v2", () => {
    const migratedPath = join(workDir, "v1-migrated.sqlite");
    copyFileSync(v1Path, migratedPath);

    const migrationSql = generateMigrationSql(v1ToV2Diff, { includeRowChanges: true });
    assert.match(migrationSql, /BEGIN TRANSACTION;/);
    assert.match(migrationSql, /__sqlite_tm_new_users/);
    assert.match(migrationSql, /__sqlite_tm_new_orders/);
    assert.match(migrationSql, /COMMIT;/);

    const db = openDatabase(migratedPath);
    try {
      db.exec(migrationSql);
      const fkViolations = db.all("PRAGMA foreign_key_check;");
      assert.equal(fkViolations.length, 0);
    } finally {
      db.close();
    }

    const postDiff = diffDatabases(migratedPath, v2Path, { includeRows: true });
    assert.equal(postDiff.schemaChanged, false, "Schema should match v2 after migration");
    assert.equal(postDiff.totalRowChanges, 0, "All rows should match v2 after migration");
  });

  await test("5. EXPLAIN QUERY PLAN Index Advisor detects full-table SCAN and eliminates it after applying recommendation", () => {
    const advPath = join(workDir, "advisor.sqlite");
    copyFileSync(v1Path, advPath);
    const db = openDatabase(advPath);
    try {
      const q = "SELECT o.id, o.amount, u.full_name FROM orders o JOIN users u ON o.user_id = u.id WHERE o.status = 'paid' ORDER BY o.created_at DESC";
      const before = adviseQuery(db, q);
      assert.ok(before.findings.some((f) => f.type === "FULL_TABLE_SCAN" && f.table === "orders"));
      assert.ok(before.recommendations.length >= 1);
      const rec = before.recommendations.find((r) => r.table === "orders");
      assert.ok(rec);
      assert.match(rec.sql, /CREATE INDEX IF NOT EXISTS/);

      // Apply recommended index and re-profile
      db.exec(rec.sql);
      const after = adviseQuery(db, q);
      const stillScanningOrders = after.findings.some((f) => f.type === "FULL_TABLE_SCAN" && f.table === "orders");
      assert.equal(stillScanningOrders, false, "Recommended index should eliminate full-table SCAN on orders");

      // Also test multi-query workload profiling
      const workload = adviseWorkload(
        db,
        "-- comment\nSELECT * FROM orders WHERE user_id = 1;\nSELECT * FROM audit_logs WHERE action = 'signup';"
      );
      assert.equal(workload.queryCount, 2);
      assert.ok(workload.recommendations.length >= 1);
    } finally {
      db.close();
    }
  });

  await test("6. Content-addressed snapshots: snap, dedup, log, diffSnapshots, and atomic restore with backup", () => {
    const livePath = join(workDir, "live.sqlite");
    const storeDir = join(workDir, ".sqlite-tm");
    copyFileSync(v1Path, livePath);

    const s1 = createSnapshot(livePath, { message: "Initial v1", storeDir });
    const s1Dup = createSnapshot(livePath, { message: "Identical bytes", storeDir });
    assert.equal(s1.entry.sha256, s1Dup.entry.sha256, "Identical DB bytes share content-addressed SHA-256 object");

    // Mutate live DB to v2
    copyFileSync(v2Path, livePath);
    const s2 = createSnapshot(livePath, { message: "Upgraded to v2", storeDir });

    const history = listSnapshots({ storeDir });
    assert.equal(history.length, 3);
    assert.equal(history[0].id, s2.entry.id);
    assert.equal(resolveSnapshot("HEAD", { storeDir }).id, s2.entry.id);
    assert.equal(resolveSnapshot("HEAD~2", { storeDir }).id, s1.entry.id);

    const { diff } = diffSnapshots(s1.entry.id, s2.entry.id, { storeDir, includeRows: true });
    assert.equal(diff.schemaChanged, true);
    assert.ok(diff.totalRowChanges > 0);

    // Restore s1 over livePath (which currently holds v2)
    const restored = restoreSnapshot(s1.entry.id, livePath, { storeDir, backup: true });
    assert.ok(restored.backupPath && existsSync(restored.backupPath), "Safety backup file should exist");

    const verifyDiff = diffDatabases(livePath, v1Path, { includeRows: true });
    assert.equal(verifyDiff.schemaChanged, false);
    assert.equal(verifyDiff.totalRowChanges, 0);
  });

  await test("7. Deterministic PII anonymizer scrubs all PII and preserves FK referential integrity", () => {
    const anon1 = join(workDir, "anon1.sqlite");
    const anon2 = join(workDir, "anon2.sqlite");

    const res1 = anonymizeDatabase(v1Path, anon1, { seed: "test-seed-42" });
    const res2 = anonymizeDatabase(v1Path, anon2, { seed: "test-seed-42" });

    assert.equal(res1.fkIntegrityOk, true, "FK integrity must pass with 0 violations");
    assert.equal(res1.fkViolations.length, 0);
    assert.ok(res1.totalCellsScrubbed >= 18);

    const db1 = openDatabase(anon1, { readonly: true });
    const db2 = openDatabase(anon2, { readonly: true });
    try {
      const u1 = db1.get("SELECT * FROM users WHERE id = 1");
      const u1Again = db2.get("SELECT * FROM users WHERE id = 1");
      assert.notEqual(u1.email, "alice@realcorp.com");
      assert.match(u1.email, /@example\.test$/);
      assert.notEqual(u1.full_name, "Alice Johnson");
      assert.match(u1.phone, /^\+1-555-01/);
      assert.match(u1.client_ip, /^192\.0\.2\./);
      assert.match(u1.api_token, /^anon_/);
      assert.equal(u1.email, u1Again.email, "Anonymization must be deterministic for same seed");

      // Verify FK child table audit_logs.actor_email matches anonymized users.email
      const auditRow = db1.get("SELECT actor_email FROM audit_logs LIMIT 1");
      const matchingUser = db1.get("SELECT id FROM users WHERE email = ?", [auditRow.actor_email]);
      assert.ok(matchingUser, "FK child actor_email must match anonymized parent users.email");
    } finally {
      db1.close();
      db2.close();
    }
  });

  await test("8. SVG ER diagram generator emits valid self-contained SVG with cards, badges & FK edges", () => {
    const db = openDatabase(v1Path, { readonly: true });
    try {
      const darkSvg = generateErSvg(db, { theme: "dark", title: "V1 Schema" });
      const lightSvg = generateErSvg(db, { theme: "light" });
      assert.ok(darkSvg.startsWith("<svg "));
      assert.ok(darkSvg.includes("</svg>"));
      assert.ok(darkSvg.includes("users") && darkSvg.includes("orders") && darkSvg.includes("audit_logs"));
      assert.ok(darkSvg.includes(">PK<") && darkSvg.includes(">FK<"));
      assert.ok(darkSvg.includes("class=\"er-edge\""));
      assert.ok(lightSvg.includes("#f8fafc"));
    } finally {
      db.close();
    }
  });

  await test("9. Studio HTTP server endpoints & inline <script> JS syntax check via new Function()", async () => {
    const studioDb = join(workDir, "studio.sqlite");
    const studioStore = join(workDir, "studio-store");
    copyFileSync(v1Path, studioDb);
    const s1 = createSnapshot(studioDb, { message: "Studio snap 1", storeDir: studioStore });

    const studio = await startStudio(studioDb, { port: 0, storeDir: studioStore });
    try {
      // 1. HTML + inline JS syntax verification
      const htmlRes = await fetch(`${studio.url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
      assert.ok(scriptMatches.length >= 1, "Studio HTML must contain inline script");
      for (const m of scriptMatches) {
        new Function(m[1]); // Throws SyntaxError if any unescaped newline or bad syntax exists
      }

      // 2. Schema endpoint
      const schemaRes = await fetch(`${studio.url}/api/schema`);
      assert.equal(schemaRes.status, 200);
      const schemaJson = await schemaRes.json();
      assert.equal(schemaJson.tables.length, 4);

      // 3. Table browser with search
      const tblRes = await fetch(`${studio.url}/api/table/users?page=1&limit=10&search=Alice`);
      assert.equal(tblRes.status, 200);
      const tblJson = await tblRes.json();
      assert.equal(tblJson.total, 1);
      assert.equal(tblJson.rows[0].email, "alice@realcorp.com");

      // 4. ER SVG endpoint
      const erRes = await fetch(`${studio.url}/api/er.svg`);
      assert.equal(erRes.status, 200);
      assert.match(erRes.headers.get("content-type") ?? "", /image\/svg\+xml/);
      const svgText = await erRes.text();
      assert.ok(svgText.includes("<svg "));

      // 5. SQL Playground + Index Advisor
      const qRes = await fetch(`${studio.url}/api/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: "SELECT id, amount FROM orders WHERE status = 'paid' ORDER BY created_at DESC LIMIT 5" }),
      });
      assert.equal(qRes.status, 200);
      const qJson = await qRes.json();
      assert.equal(qJson.rows.length, 5);
      assert.ok(qJson.advice.recommendations.length >= 1);

      // 6. Snapshot create + list + diff
      const snapPost = await fetch(`${studio.url}/api/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Studio snap 2" }),
      });
      assert.equal(snapPost.status, 201);
      const s2 = await snapPost.json();

      const diffRes = await fetch(`${studio.url}/api/snapshots/diff?a=${s1.entry.id}&b=${s2.entry.id}`);
      assert.equal(diffRes.status, 200);
      const diffJson = await diffRes.json();
      assert.equal(diffJson.diff.schemaChanged, false);
    } finally {
      await studio.close();
    }
  });

  await test("10. CLI commands end-to-end (inspect, diff, advise, er, snap, log, restore, anonymize)", () => {
    const cliStore = join(workDir, "cli-store");
    const migOut = join(workDir, "cli-migration.sql");
    const svgOut = join(workDir, "cli-schema.svg");
    const anonOut = join(workDir, "cli-anon.sqlite");
    const restoreOut = join(workDir, "cli-restored.sqlite");

    const runCli = (args) =>
      execFileSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });

    const inspectOut = runCli(["inspect", v1Path]);
    assert.match(inspectOut, /Tables: 4/);

    const diffOut = runCli(["diff", v1Path, v2Path, "--rows", "--sql", migOut]);
    assert.match(diffOut, /\+ TABLE invoices/);
    assert.ok(existsSync(migOut) && readFileSync(migOut, "utf8").includes("BEGIN TRANSACTION;"));

    const adviseOut = runCli(["advise", v1Path, "--query", "SELECT * FROM orders WHERE status = 'paid'"]);
    assert.match(adviseOut, /CREATE INDEX IF NOT EXISTS/);

    runCli(["er", v1Path, "--out", svgOut]);
    assert.ok(existsSync(svgOut) && readFileSync(svgOut, "utf8").includes("<svg "));

    const snapOut = runCli(["snap", v1Path, "-m", "CLI snap", "--store", cliStore]);
    assert.match(snapOut, /Snapshot /);

    const logOut = runCli(["log", "--store", cliStore]);
    assert.match(logOut, /CLI snap/);

    runCli(["restore", "HEAD", "--to", restoreOut, "--store", cliStore]);
    assert.ok(existsSync(restoreOut));

    const anonCliOut = runCli(["anonymize", v1Path, anonOut]);
    assert.match(anonCliOut, /PASSED \(0 violations\)/);
    assert.ok(existsSync(anonOut));
  });
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
