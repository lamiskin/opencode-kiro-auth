# src/plugin/storage/
## Responsibility
Persistence layer for managed Kiro accounts. Owns the SQLite file (via `libsql`), schema creation, schema migrations, cross-process file locking around writes, and the merge/dedup rules that reconcile incoming account records with stored rows. Consumers outside this folder see one singleton, `kiroDb`, plus the `KiroDatabase` class.

## Design
- **Singleton plus class.** `sqlite.ts` exports `class KiroDatabase` and a module-level `kiroDb = new KiroDatabase()` (line 264). The constructor takes `path` (default `DB_PATH`), so tests can open `:memory:` or a temp file.
- **Path resolution.** `getBaseDir()` returns `%APPDATA%/opencode` on `win32`, otherwise `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`. `DB_PATH = <base>/kiro.db`. Verified by reading lines 10–17.
- **Schema.** `init()` runs `CREATE TABLE IF NOT EXISTS accounts (...)` with `id TEXT PRIMARY KEY`, then `runMigrations`. Columns include `is_healthy`, `unhealthy_reason`, `fail_count`, `recovery_time`, `rate_limit_reset`, `last_used`, `used_count`, `limit_count`, `last_sync`, `oidc_region`, `start_url`, `client_id`, `client_secret`, `profile_arn`, `refresh_token`, `access_token`, `expires_at`.
- **WAL and busy retry.** `journal_mode = WAL` is set in a loop that retries `SQLITE_BUSY` up to 50 times with a 20 ms `Atomics.wait` sleep. `busy_timeout = 5000` is also set.
- **Cross-process lock.** `withDatabaseLock(dbPath, fn)` in `locked-operations.ts` wraps `proper-lockfile` (`stale: 10000`, 5 retries, 100–1000 ms backoff, `realpath: false`). It creates the DB file if missing, takes the lock, runs `fn`, and releases in `finally`. A release failure is logged with `console.warn`, not thrown.
- **Transactions.** Writes that touch several rows use `BEGIN IMMEDIATE` … `COMMIT`/`ROLLBACK`. Upserts use `INSERT ... ON CONFLICT(id) DO UPDATE`.
- **Merge rules.** `mergeAccounts(existing, incoming)` keys by `id`. On collision it does the following:
  - Takes the max of `lastUsed`, `usedCount`, `limitCount`, `rateLimitResetTime`, `lastSync`.
  - **Permanent-error sticky rule:** `isPermanentError` (imported from `../health`) is checked on both the existing and incoming `unhealthyReason`. If either is permanent, `isHealthy` becomes `false`, unless the incoming record is healthy and has no permanent error (`incomingRecovered`), which clears the error and resets `failCount` to the incoming value.
  - Otherwise `isHealthy` is `existing || incoming`, and `failCount` is the max.
- **Dedup rule.** `deduplicateAccounts` keeps one row per `id`, preferring higher `lastUsed`, then higher `expiresAt`.
- **Migrations.** `runMigrations` runs six steps in order: unique refresh-token index (creates and later drops `idx_refresh_token_unique`), `real_email` to `email` rebuild, `usage` table fold-in, `start_url` column add, `oidc_region` column add and backfill, and cleanup of duplicate `(email, refresh_token)` rows. Each step checks the current schema with `PRAGMA table_info` or `sqlite_master` before acting.

## Flow
1. **Open.** `new KiroDatabase(path)` creates the parent directory if needed, opens libsql, sets pragmas, runs `CREATE TABLE IF NOT EXISTS`, then `runMigrations`.
2. **Read.** `getAccounts()` returns raw rows (`SELECT *`). `rowToAccount` (private) maps snake_case columns to `ManagedAccount` fields and converts `is_healthy` to a boolean.
3. **Write.** `upsertAccount` and `batchUpsertAccounts` take `withDatabaseLock`, read all rows, and run `mergeAccounts(existing, incoming)`. They then run `deduplicateAccounts`, open `BEGIN IMMEDIATE`, call `upsertAccountInternal` per row, and commit. Any throw rolls back and rethrows.
4. **Other writes.** `deleteAccount`, `markAccountsUnhealthy` (sets `is_healthy=0`, `fail_count=10`, `rate_limit_reset=0`), `cleanupTestAndStaleAccounts` (deletes test emails, `-placeholder+` emails, and suspended or expired rows past a cutoff, default 30 days), and `deleteStaleIdcDuplicates` each run under the lock.
5. **Output.** Callers get `any[]` from `getAccounts` or `void`/`number` from write methods.

Observed in the code, not changed:
- `upsertAccount` and `batchUpsertAccounts` read the table before `BEGIN IMMEDIATE`. The file lock covers this, so only other `withDatabaseLock` users are protected. Direct `kiroDb` usage without the lock is not guarded.
- `deduplicateAccounts` runs after `mergeAccounts`. `mergeAccounts` already dedups by `id` through its Map, so the second pass has no effect on the upsert path. This was verified by reading the code, not by a test run.
- `migrateRealEmailColumn` catches errors and calls `ROLLBACK` without rethrowing. A failed table rebuild is silent.

## Integration
Verified by grepping imports across `src/`:
- **Consumers of `kiroDb`:**
  - `src/plugin/accounts.ts`: `getAccounts`, `upsertAccount`, `deleteAccount`, `batchUpsertAccounts`, `cleanupTestAndStaleAccounts`.
  - `src/plugin/sync/kiro-cli.ts`: `getAccounts`, `upsertAccount`, `deleteStaleIdcDuplicates`, `markAccountsUnhealthy`.
  - `src/infrastructure/database/account-repository.ts`: `getAccounts`, `upsertAccount`, `deleteAccount`, `batchUpsertAccounts`.
- **Test consumers:** `src/__tests__/cleanup.test.ts` constructs `new KiroDatabase(':memory:')` and mocks `withDatabaseLock`. `src/__tests__/sqlite-concurrency.test.ts` runs `new KiroDatabase(path)` in a child process. Several other tests mock the whole `kiroDb` object.
- **Dependencies:** `libsql` (native), `proper-lockfile`, `../health` (`isPermanentError`), `../types` (`ManagedAccount`), and `node:fs`, `node:os`, `node:path`.
- **Environment:** `XDG_CONFIG_HOME` and `APPDATA` affect `DB_PATH`. `KIROCLI_DB_PATH` is a separate variable, read by `src/plugin/sync/kiro-cli-parser.ts`, and points at the kiro-cli source database, not at this storage.
- **Not verified:** whether the `sqlite.ts` change that prompted this update touched any behavior. I did not run `git diff` or the tests.
