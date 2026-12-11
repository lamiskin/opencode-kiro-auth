# opencode-kiro-auth/

## Responsibility

OpenCode plugin that exposes Kiro (AWS CodeWhisperer-backed) models as an OpenAI-compatible provider. It covers multi-account OAuth (IAM Identity Center device flow), token refresh, request translation to the Kiro wire format, event-stream conversion back to OpenAI-shaped `chat.completion.chunk` output, the model catalog and credit-rate lookup, and a usage/quota report.

The repo also ships `openchamber-kiro-usage/`, an OpenChamber extension (rail panel plus local Node service) that reads the plugin's request logs and shows credit usage.

## Entry points

- `src/index.ts`: v1 plugin shape, default export `{ id: 'kiro', server: KiroOAuthPlugin }`. Re-exports `KiroOAuthPlugin` and the types `KiroConfig`, `KiroAuthMethod`, `KiroRegion`, `ManagedAccount`.
- `src/v2.ts`: v2 plugin shape, default export `{ id: 'kiro', setup: kiroSetup }`. Kept in a separate file because the repo notes say the v2 host misdetects a dual-export file.
- `index.ts` (root): a second re-export surface. It exports `KiroOAuthPlugin`, `createKiroPlugin` (from `src/plugin`), `authorizeKiroIDC` (from `src/kiro/oauth-idc`), and types. `AGENTS.md` says the package `main` loads `dist/index.js`; this was not re-confirmed against `package.json` in this pass.

Root-level folders beyond `src/`:
- `openchamber-kiro-usage/`: OpenChamber panel and service. See its codemap.
- `scripts/`: `kiro-usage.mjs` (the usage CLI the service shells out to), `kiro-log-summary.mjs`, `fix-esm-imports.mjs`.
- `v2-plugin/`: `index.js` and `package.json`. Not reviewed for this codemap.
- `docs/`: v2 migration plan and debug handoff notes.
- `.slim/codemap.json`: change-detection state for the codemap skill.

## Design (patterns, abstractions, interfaces)

- Ports and adapters. `host/port.ts` defines `HostPort` (`notify`, `reauthorize`). `adapters/v1.ts` and `adapters/v2.ts` implement it for each host, so core code does not touch host APIs.
- Runtime factory. `runtime.ts` (`createRuntime`) wires the account cache and repository, `AuthHandler`, `AccountManager`, `RequestHandler`, and tools. The v2 adapter uses it. The v1 adapter wires these pieces itself (see `src/adapters/codemap.md`), so the two hosts share the core modules but not the factory.
- Data-driven model metadata. `MODEL_CAPABILITIES` (static, `plugin/model-registry.ts`) is the model list. Credit multipliers come from a catalog fetched from `kiro.dev/docs/models.md` (24h TTL) with a bundled fallback (`plugin/model-catalog.ts`). Two-tier (above-threshold) surcharges are a separate table, `TIERS` in `plugin/model-tiers.ts`, applied by `plugin/model-rate.ts`.
- Persistence in two layers. `infrastructure/database/` is a read-through cache over `plugin/storage/` (libsql/SQLite). Details in the storage codemap.
- Resync-before-reauth. `core/request/request-handler.ts`'s `performReauth()` re-syncs from the Kiro CLI and rechecks account health before (and, separately, after) delegating to the host's `port.reauthorize()` — so a recovery that already landed via a Kiro CLI login or a background token refresh is picked up without an interactive re-auth flow. This precheck only runs on the permanently-unhealthy path, not on the separate rate-limited "reauth required" path, which still fails the same way it always did.

## Flow (data in -> key calls -> data out)

Startup (v1 `createKiroPlugin`, v2 `kiroSetup`):
1. `loadConfig(directory)` reads `kiro.json` (`plugin/config/`).
2. `AccountManager.loadFromDisk()` loads the account pool. `initializeRegistry()` seeds the model catalog with bundled data.
3. Host hooks are registered. v1 returns hooks (`config`, `auth.loader`, `provider.models`, `tool`). v2 calls `ctx.provider.transform`, `ctx.session.hook('model.request')`, and `ctx.tool.transform`.

Request (chat call from OpenCode):
1. v1: the `auth.loader` fetch calls `RequestHandler.handle()`. v2: OpenCode posts to a loopback HTTP proxy on `127.0.0.1` (token in the path prefix or Bearer header), which calls `RequestHandler.handleForced()`.
2. `AccountSelector` picks an account. `TokenRefresher` renews its token if needed. If every account is permanently unhealthy, or account selection reports "reauth required", `RequestHandler` runs its re-auth path (see Design) before retrying.
3. `core/request/` builds the request through `infrastructure/transformers/` and `plugin/request.ts`, then sends it with the Kiro SDK client (`plugin/sdk-client.ts`).
4. `plugin/response.ts` parses the event stream. `plugin/streaming/` converts it to OpenAI-shaped `chat.completion.chunk` output.
5. `UsageTracker` records usage. 429 and failures mark the account rate-limited or unhealthy, and `saveToDisk()` persists the change.

Tools and reporting:
- `tools.ts` (`buildTools`) always registers `kiro_usage`. It registers `kiro_web_search` only when `web_search_enabled` is set and the current or next account has a `profileArn`.
- `usage.ts` builds the usage report from per-account quota fetches.
- The usage extension reads the plugin log directory (`~/.config/opencode/kiro-logs`, or `%APPDATA%\opencode\kiro-logs` on Windows). It matches `*_request.json` and `*_response.json`. See `openchamber-kiro-usage/codemap.md`.

## Integration (consumers and dependencies)

Consumers:
- OpenCode v1 and v2 hosts load the plugin.
- The OpenChamber usage extension reads the plugin's log files and runs `scripts/kiro-usage.mjs`.

Dependencies:
- External packages: `@aws-sdk/client-codewhisperer-streaming`, `@opencode-ai/plugin` (runtime `tool.schema`), `@opencode/plugin` and `@opencode/schema` (types only), `libsql` via storage.
- Remote endpoints: Kiro and CodeWhisperer endpoints (`constants.ts`), `https://kiro.dev/docs/models.md` (model catalog), and the Kiro MCP endpoint for web search. `plugin/sync/kiro-cli.ts` also opens a separate, direct read-only connection to the Kiro CLI's own local SQLite store to import credentials.
- Local state: `kiro.db` and the plugin log directory. See the storage and logger notes in `src/plugin/codemap.md`.

Build and test:
- `npm run build` produces `dist/`, which OpenCode loads. Rebuild after any `src/` change, then fully relaunch OpenChamber/OpenCode (AGENTS.md).
- `bun test` runs the suite under `src/__tests__/`.
- The usage extension has its own tests (`panel/panel-src/*.test.js`, `service/*.test.js`). Its `package.json` defines only a `build` script, so the test runner is not set there.

## Known issues surfaced while mapping (not fixed here)

- `src/plugin/sync/stale-accounts.ts`: an account that hits the "stored account is current, skip" branch during sync is never added to the `syncedAccounts` set that `getStaleKiroCliAccountIds()` checks against. A later `sameAuthMethod && lastSync > 0` match could then mark that still-current, healthy account unhealthy with `InvalidTokenException: Replaced by active Kiro CLI account` — read from code only, not confirmed at runtime.
- `src/plugin/response.ts` calls `creditKeyFor()` with no session ID on at least one path, so it falls back to a shared `'default'` key; concurrent sessions on that path could mix credit totals.
- `src/core/response-handler.ts` has a stale comment naming `handleSuccess`/`handleStreaming`/`handleNonStreaming` as dead code; the live methods are `handleSdkStreaming`/`handleSdkNonStreaming` and the names in the comment don't exist.
- `ToastFunction` is declared separately in three files (`account-selector.ts`, `token-refresher.ts`, `error-handler.ts`) instead of a shared type.
- `src/plugin/sync/kiro-cli.ts`: the CLI's own sqlite handle isn't closed if an exception is thrown before the normal close call (same gap in `writeToKiroCli`), and a placeholder-email reuse branch (`resolvedEmail.startsWith('placeholder-')`) looks unreachable against the actual `idc-placeholder+…`/`desktop-placeholder+…` format it's meant to match.
- `src/plugin/storage/migrations.ts`: `migrateRealEmailColumn` swallows errors in its catch block and only rolls back; a failed migration is silent.

## Repository directory map

| Directory | Responsibility | Link |
|-----------|----------------|------|
| `src/` | Entry points (v1 `index.ts`, v2 `v2.ts`), runtime factory, tool registry, shared usage report, constants | [View Map](src/codemap.md) |
| `src/adapters/` | Binds the runtime to v1 and v2 hosts | [View Map](src/adapters/codemap.md) |
| `src/core/` | Barrel only; re-exports `account/`, `auth/`, `request/`, which hold the actual request-interception, auth and account-selection logic | [View Map](src/core/codemap.md) |
| `src/core/account/` | Account selection and usage sync | [View Map](src/core/account/codemap.md) |
| `src/core/auth/` | Auth handler, token refresh, IdC login | [View Map](src/core/auth/codemap.md) |
| `src/core/request/` | `RequestHandler` orchestration (incl. re-auth/resync coordination), per-status retry policy, retry/timeout caps, SDK response shaping | [View Map](src/core/request/codemap.md) |
| `src/host/` | `HostPort` interface, the host seam | [View Map](src/host/codemap.md) |
| `src/infrastructure/` | Container only, no source of its own; `transformers/` and `database/` hold the concrete adapters | [View Map](src/infrastructure/codemap.md) |
| `src/infrastructure/database/` | Account repository and read-through cache | [View Map](src/infrastructure/database/codemap.md) |
| `src/infrastructure/transformers/` | Pure OpenAI/Anthropic-style chat payload <-> CodeWhisperer wire-format transforms (request history/tool-schema building, response event/tool-call parsing) | [View Map](src/infrastructure/transformers/codemap.md) |
| `src/kiro/` | Refresh-token wire format, IdC device-code flow | [View Map](src/kiro/codemap.md) |
| `src/plugin/` | Account pool, request/response translation, model registry/catalog/two-tier pricing, credit footers, usage, image and web-search helpers, logging | [View Map](src/plugin/codemap.md) |
| `src/plugin/config/` | Config schema, loader, env overrides | [View Map](src/plugin/config/codemap.md) |
| `src/plugin/storage/` | libsql persistence (`kiro.db`), schema/migrations, cross-process write locking, account merge/dedup rules | [View Map](src/plugin/storage/codemap.md) |
| `src/plugin/streaming/` | CodeWhisperer event stream -> internal events -> OpenAI `chat.completion.chunk` objects (not Anthropic SSE; see streaming codemap) | [View Map](src/plugin/streaming/codemap.md) |
| `src/plugin/sync/` | Imports credentials from the Kiro CLI's own SQLite store into the plugin's account store, writes refreshed tokens back, marks replaced accounts unhealthy | [View Map](src/plugin/sync/codemap.md) |
| `openchamber-kiro-usage/` | OpenChamber rail panel and local usage service | [View Map](openchamber-kiro-usage/codemap.md) |
