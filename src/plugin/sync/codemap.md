# src/plugin/sync/
## Responsibility
Imports credentials from the Kiro CLI's own SQLite store (`data.sqlite3`, read-only, separate from this plugin's `kiro.db`) into the plugin account store (`kiroDb`). Writes refreshed tokens back to the CLI store. Marks cached plugin accounts unhealthy when the CLI has replaced them.

Files:
- `kiro-cli.ts`: `syncFromKiroCli()`, `writeToKiroCli(acc)`. Entry points.
- `kiro-cli-parser.ts`: pure helpers. `getCliDbPath()`, `safeJsonParse()`, `normalizeExpiresAt()`, `findClientCredsRecursive()`, `makePlaceholderEmail()`.
- `kiro-cli-profile.ts`: `readActiveProfileArnFromKiroCli()`. Reads `state` row `api.codewhisperer.profile` through a read-only handle.
- `stale-accounts.ts`: `getStaleKiroCliAccountIds()`, `SyncedCliAccount` type, `STALE_CLI_ACCOUNT_REASON` constant.

## Design
- Procedural module, no classes. Each function opens its own `libsql` `Database` handle. `syncFromKiroCli` and `readActiveProfileArnFromKiroCli` open read-only handles. `writeToKiroCli` opens a read-write handle.
- Row selection by key string match on `auth_kv`:
  - Token rows: any key containing `:token`. `isIdc = key.includes('odic')`, else treated as `desktop`.
  - Device registration: exact `kirocli:odic:device-registration` first, else any key containing `device-registration`.
- Legacy filter: if any key starts with `kirocli:`, all `codewhisperer:` rows are dropped. The dropped and kept keys are logged.
- Profile ARN for IDC rows: row field (`profile_arn` / `profileArn`), else the `state` row value (`activeProfileArn`), else `readActiveProfileArnFromKiroCli()`.
- IDC client credentials: row fields first, then `findClientCredsRecursive()` (iterative DFS with a visited set) over the device-registration JSON.
- Two regions per account:
  - `oidcRegion` = `normalizeRegion(data.region)`. Used for token refresh.
  - `serviceRegion` = region from profileArn if present. For IDC without one, it falls back to the stored IdC row's region (if it differs from `oidcRegion`), else `KIRO_CONSTANTS.DEFAULT_REGION`. For desktop, it is `oidcRegion`.
- Expiry: `normalizeExpiresAt()` treats numbers below 1e10 as seconds, parses ISO strings, and returns `0` for anything unparseable. `0` means "refresh before use".
- Identity: `createDeterministicAccountId(email, authMethod, clientId, profileArn)` (from `../accounts`). Placeholder email from `makePlaceholderEmail()` is `<method>-placeholder+<sha256-16>@awsapps.local`.
- Stale rule, `getStaleKiroCliAccountIds(accounts, syncedAccounts)`. An account whose id is not in `syncedAccounts` is stale when any synced entry matches by:
  - same `authMethod` and (same email, same clientId, or same profileArn), or
  - same `authMethod` and `lastSync > 0`, or
  - `isPermanentError(unhealthyReason)` and same identity.
  The second clause matches any cached account of the same auth method that has ever synced. This is the broad part of the rule.
- The reason string `InvalidTokenException: Replaced by active Kiro CLI account during sync` is only written by `kiroDb.markAccountsUnhealthy(staleIds, STALE_CLI_ACCOUNT_REASON)` at the end of `syncFromKiroCli`.
- Placeholder migration: when usage succeeds, a row under the placeholder id is re-upserted under the placeholder-derived id with `isHealthy: false`, `failCount: 10`, reason `Replaced by real email`, and a recovery time about one year out. Its tokens are copied across.
- Skip rule: a stored row with the same id is skipped when it is healthy, unexpired, has the same `oidc_region`, and the same client id and secret.

## Flow (data in -> key calls -> data out)
`syncFromKiroCli()` (`kiro-cli.ts`):
1. `getCliDbPath()`: `KIROCLI_DB_PATH` env override, else per-platform path (win32 `%APPDATA%/kiro-cli`, darwin `~/Library/Application Support/kiro-cli`, otherwise `~/.local/share/kiro-cli`). Returns if the file is missing.
2. Open read-only `libsql` handle. Read all `auth_kv` rows. Filter legacy `codewhisperer:` keys. Read `state` for the active profile ARN.
3. For each token row with a `refresh_token`:
   - Resolve client id and secret, `profileArn`, regions, `startUrl`, `cliExpiresAt`. IDC rows without client id and secret are skipped with a warning.
   - `fetchUsageLimits()` (from `../usage`) returns `usedCount`, `limitCount`, `email`. Failure is logged and the row continues with a placeholder email.
   - If no real email: reuse the email of a stored row matched by profileArn, or by clientId for IDC. Else use the placeholder.
   - Skip if the stored row is current (see Design).
   - If usage succeeded, migrate the placeholder-id row (see Design).
   - `kiroDb.upsertAccount()` with `isHealthy: true`. Push to `syncedAccounts`. For IDC with profileArn, `kiroDb.deleteStaleIdcDuplicates(id, email, profileArn)`.
4. `getStaleKiroCliAccountIds(kiroDb.getAccounts(), syncedAccounts)`. If any, `kiroDb.markAccountsUnhealthy(ids, STALE_CLI_ACCOUNT_REASON)`.
5. `cliDb.close()`. Errors are caught and logged with `logger.error('Sync failed')`.

Output: rows in `kiro.db` through `../storage/sqlite`. Nothing is returned.

`writeToKiroCli(acc)`:
- Opens a read-write handle. Target key is `kirocli:odic:token` (idc) or `kirocli:social:token` (other). Row match is exact or `endsWith`.
- Rewrites `access_token`, `refresh_token`, and `expires_at` (as ISO string) in that row's JSON. Errors are logged as warnings.
- Called from `src/plugin/accounts.ts` as a fire-and-forget `.catch()`.

## Integration (consumers and dependencies)
Depends on (verified by reading imports):
- `libsql`, `node:fs`, `node:os`, `node:path`, `node:crypto`.
- `../../constants`: `extractRegionFromArn`, `normalizeRegion`, `KIRO_CONSTANTS`.
- `../accounts`: `createDeterministicAccountId`.
- `../storage/sqlite`: `kiroDb` (`getAccounts`, `upsertAccount`, `deleteStaleIdcDuplicates`, `markAccountsUnhealthy`).
- `../storage/locked-operations`: `mergeAccounts` is used by `sqlite.ts` on upsert. The test `src/__tests__/kiro-cli-sync.test.ts` exercises `mergeAccounts` with the stale rule. This folder does not import it directly.
- `../usage`: `fetchUsageLimits`.
- `../health`: `isPermanentError`.
- `../logger`.

Consumers (verified by grep):
- `syncFromKiroCli`:
  - `src/usage.ts` (passed to `TokenRefresher`).
  - `src/core/request/request-handler.ts` (passed to `AccountSelector` and `TokenRefresher`; called directly in `resyncFromKiroCliAndCheck`).
  - `src/core/auth/auth-handler.ts` (dynamic import, two call sites).
  - `src/core/auth/token-refresher.ts` and `src/core/account/account-selector.ts` (injected callback).
- `writeToKiroCli`: `src/plugin/accounts.ts`.
- `getCliDbPath`: `src/plugin/auth-bootstrap.ts`.
- `makePlaceholderEmail`: `src/core/auth/idc-auth-method.ts`.
- `readActiveProfileArnFromKiroCli`: `src/core/auth/idc-auth-method.ts`.
- `getStaleKiroCliAccountIds`, `STALE_CLI_ACCOUNT_REASON`: only `kiro-cli.ts` and tests.

Tests covering this folder: `src/__tests__/kiro-cli-sync.test.ts`, `kiro-cli-sync-region.test.ts`, `kiro-cli-profile.test.ts`, `kiro-cli-parser.test.ts`.

Notes from reading (report only, not fixed, not run):
- Possible stale-marking bug. Rows that return early as "current" (line ~208) or fail a `continue` guard before `syncedAccounts.push` are not in `syncedAccounts`. The stale rule's `sameAuthMethod && lastSync > 0` clause can then mark those healthy, current accounts `InvalidTokenException: Replaced by active Kiro CLI account`. Needs a runtime test to confirm.
- `resolvedEmail.startsWith('placeholder-')` (line ~165) never matches the real format `<method>-placeholder+...`. The existing-real-email reuse branch for placeholders is dead code.
- `cliDb` is closed only on the success path. An exception before `cliDb.close()` leaks the handle. `writeToKiroCli` has the same gap.
- `kiroDb.getAccounts()` is called inside the per-row loop.
- `writeToKiroCli` writes `expires_at` as ISO text. The reader accepts ISO, number, and numeric string, so this round-trips.
