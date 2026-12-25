# Contributing to sqlite-time-machine

Thanks for your interest in contributing.

## Design principles

1. **Zero runtime dependencies.** Everything runs on standard Node.js built-ins (`node:sqlite`, `node:crypto`, `node:zlib`, `node:http`, `node:fs`). Do not add npm dependencies.
2. **Real SQLite behavior over regex approximations.** Introspect schemas via `sqlite_master` and `PRAGMA` statements, validate migrations by executing them against real SQLite files, and verify foreign keys with `PRAGMA foreign_key_check`.
3. **Small, focused modules.** Each file under `src/` owns one job.

## Running tests

```bash
npm test
```

All tests create temporary SQLite databases in `os.tmpdir()` and clean them up automatically.

## Submitting changes

1. Fork the repository and create a branch from `main`.
2. Add or update tests in `test/run.mjs` covering your change.
3. Ensure `npm test` passes with zero failures.
4. Open a pull request describing what changed and why.
