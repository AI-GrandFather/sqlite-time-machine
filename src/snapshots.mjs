import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  copyFileSync,
  rmSync,
  mkdtempSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync, gunzipSync } from "node:zlib";
import { openDatabase, introspectSchema } from "./db.mjs";
import { diffDatabases } from "./diff.mjs";

export function defaultStoreDir(dbPath) {
  if (dbPath) return join(dirname(resolve(dbPath)), ".sqlite-tm");
  return resolve(".sqlite-tm");
}

function ensureStore(storeDir) {
  const objectsDir = join(storeDir, "objects");
  mkdirSync(objectsDir, { recursive: true });
  return {
    storeDir,
    objectsDir,
    logPath: join(storeDir, "snapshots.json"),
  };
}

function readLog(logPath) {
  if (!existsSync(logPath)) return [];
  const raw = readFileSync(logPath, "utf8").trim();
  if (!raw) return [];
  return JSON.parse(raw);
}

function writeLogAtomic(logPath, entries) {
  const tmp = `${logPath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2) + "\n", "utf8");
  renameSync(tmp, logPath);
}

/**
 * Create a content-addressed, gzip-compressed snapshot of a SQLite database.
 * @param {string} dbPath
 * @param {{ message?: string, storeDir?: string }} [options]
 */
export function createSnapshot(dbPath, options = {}) {
  const absDb = resolve(dbPath);
  if (!existsSync(absDb)) {
    throw new Error(`Database file not found: ${absDb}`);
  }

  const storeDir = resolve(options.storeDir ?? defaultStoreDir(absDb));
  const { objectsDir, logPath } = ensureStore(storeDir);

  // If WAL file exists, checkpoint into main database file before snapshotting
  if (existsSync(`${absDb}-wal`)) {
    const rw = openDatabase(absDb, { readonly: false });
    try {
      rw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Ignore if database cannot be checkpointed
    } finally {
      rw.close();
    }
  }

  const rawBytes = readFileSync(absDb);
  const sha256 = createHash("sha256").update(rawBytes).digest("hex");
  const objectPath = join(objectsDir, `${sha256}.db.gz`);

  let compressedBytes;
  if (!existsSync(objectPath)) {
    const gz = gzipSync(rawBytes, { level: 9 });
    const tmpObj = `${objectPath}.tmp.${process.pid}`;
    writeFileSync(tmpObj, gz);
    renameSync(tmpObj, objectPath);
    compressedBytes = gz.length;
  } else {
    compressedBytes = readFileSync(objectPath).length;
  }

  const db = openDatabase(absDb, { readonly: true });
  let schema;
  try {
    schema = introspectSchema(db);
  } finally {
    db.close();
  }

  const createdAt = new Date().toISOString();
  const id = createHash("sha256")
    .update(`${createdAt}:${sha256}:${randomBytes(4).toString("hex")}`)
    .digest("hex")
    .slice(0, 10);

  const entry = {
    id,
    sha256,
    message: String(options.message ?? "").trim() || "Snapshot",
    createdAt,
    sourceDb: absDb,
    rawBytes: rawBytes.length,
    compressedBytes,
    schemaFingerprint: schema.fingerprint,
    tableCount: schema.tables.length,
    totalRows: schema.totalRows,
    tables: schema.tables.map((t) => ({ name: t.name, rows: t.rowCount })),
  };

  const log = readLog(logPath);
  log.push(entry);
  writeLogAtomic(logPath, log);

  return { entry, storeDir, objectPath };
}

/**
 * List snapshot history, newest first.
 * @param {{ storeDir?: string }} [options]
 */
export function listSnapshots(options = {}) {
  const storeDir = resolve(options.storeDir ?? defaultStoreDir());
  const logPath = join(storeDir, "snapshots.json");
  return readLog(logPath).slice().reverse();
}

/**
 * Resolve a snapshot reference (exact id, unique prefix, HEAD, HEAD~N).
 * @param {string} ref
 * @param {{ storeDir?: string }} [options]
 */
export function resolveSnapshot(ref, options = {}) {
  const snapshots = listSnapshots(options);
  if (snapshots.length === 0) {
    throw new Error("No snapshots found in store.");
  }
  const trimmed = String(ref).trim();
  if (trimmed === "HEAD") return snapshots[0];
  const headMatch = trimmed.match(/^HEAD~(\d+)$/);
  if (headMatch) {
    const idx = Number(headMatch[1]);
    if (idx < 0 || idx >= snapshots.length) {
      throw new Error(`Snapshot reference out of range: ${trimmed}`);
    }
    return snapshots[idx];
  }

  const exact = snapshots.find((s) => s.id === trimmed || s.sha256 === trimmed);
  if (exact) return exact;

  const prefixMatches = snapshots.filter(
    (s) => s.id.startsWith(trimmed) || s.sha256.startsWith(trimmed)
  );
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    throw new Error(`Ambiguous snapshot prefix "${trimmed}" (matched ${prefixMatches.length} snapshots).`);
  }
  throw new Error(`Snapshot not found: ${trimmed}`);
}

function readSnapshotBytes(entry, storeDir) {
  const objectPath = join(storeDir, "objects", `${entry.sha256}.db.gz`);
  if (!existsSync(objectPath)) {
    throw new Error(`Snapshot object missing on disk: ${objectPath}`);
  }
  const raw = gunzipSync(readFileSync(objectPath));
  const actualHash = createHash("sha256").update(raw).digest("hex");
  if (actualHash !== entry.sha256) {
    throw new Error(`Snapshot integrity check failed for ${entry.id}: expected ${entry.sha256}, got ${actualHash}`);
  }
  return raw;
}

/**
 * Diff any two historical snapshots by reference.
 * @param {string} refA
 * @param {string} refB
 * @param {{ storeDir?: string, includeRows?: boolean }} [options]
 */
export function diffSnapshots(refA, refB, options = {}) {
  const storeDir = resolve(options.storeDir ?? defaultStoreDir());
  const snapA = resolveSnapshot(refA, { storeDir });
  const snapB = resolveSnapshot(refB, { storeDir });

  const workDir = mkdtempSync(join(tmpdir(), "sqlite-tm-diff-"));
  const pathA = join(workDir, `${snapA.id}.sqlite`);
  const pathB = join(workDir, `${snapB.id}.sqlite`);

  try {
    writeFileSync(pathA, readSnapshotBytes(snapA, storeDir));
    writeFileSync(pathB, readSnapshotBytes(snapB, storeDir));
    const diff = diffDatabases(pathA, pathB, { includeRows: options.includeRows ?? true });
    return { snapA, snapB, diff };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Atomically restore a snapshot to a target database path, creating a safety backup first.
 * @param {string} ref
 * @param {string} targetDbPath
 * @param {{ storeDir?: string, backup?: boolean }} [options]
 */
export function restoreSnapshot(ref, targetDbPath, options = {}) {
  const storeDir = resolve(options.storeDir ?? defaultStoreDir(targetDbPath));
  const snap = resolveSnapshot(ref, { storeDir });
  const absTarget = resolve(targetDbPath);
  const raw = readSnapshotBytes(snap, storeDir);

  mkdirSync(dirname(absTarget), { recursive: true });

  let backupPath = null;
  if ((options.backup ?? true) && existsSync(absTarget)) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${absTarget}.bak.${ts}`;
    copyFileSync(absTarget, backupPath);
  }

  // Remove stale WAL/SHM sidecars so SQLite doesn't replay old WAL frames onto restored DB
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(absTarget + suffix)) {
      rmSync(absTarget + suffix, { force: true });
    }
  }

  const tmpTarget = `${absTarget}.restore.${process.pid}`;
  writeFileSync(tmpTarget, raw);
  renameSync(tmpTarget, absTarget);

  return {
    snapshot: snap,
    restoredPath: absTarget,
    backupPath,
    bytes: raw.length,
  };
}
