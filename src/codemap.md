# src/

## Responsibility

Package root for the OpenCode Kiro auth plugin. It holds the two host entry points (`index.ts` for v1, `v2.ts` for v2), the runtime factory (`runtime.ts`), the tool registry (`tools.ts`), the shared usage report (`usage.ts`), the constants and region/URL helpers (`constants.ts`), and the v1 re-export shim (`plugin.ts`). Business logic lives in subfolders. This level wires them together.

## Design (patterns, abstractions, interfaces)

- Entry-point split. `index.ts` default-exports `{ id: 'kiro', server: KiroOAuthPlugin }` (v1 `server` shape) and also exports types `KiroConfig`, `KiroAuthMethod`, `KiroRegion`, `ManagedAccount`. `v2.ts` default-exports `{ id: 'kiro', setup: kiroSetup }` (v2 `setup` shape). Both files were read and match this.
- `plugin.ts` is a pure re-export of `KiroOAuthPlugin`, `collectUsageEntries`, `createKiroPlugin`, `fetchUsageReport` from `adapters/v1.js`. It has no logic.
- `runtime.ts` exports the `Runtime` interface and `createRuntime(directory, port: HostPort)`. The `HostPort` parameter is the seam that keeps core code separate from the host.
- `tools.ts` exports `buildTools(config, accountManager, repository)`, which returns a `Record<string, any>` of `tool(...)` definitions.
  - `kiro_usage` is always registered.
  - `kiro_web_search` is registered only when `config.web_search_enabled` is true and `accountManager.getCurrentOrNext()` has a `profileArn`. The check runs once at build time, so an account switch later does not add or remove the tool.
  - Web search errors are returned as the string `"Web search failed: ..."`, not thrown.
- `usage.ts` holds the shared usage logic (`collectUsageEntries`, `fetchUsageReport`). Its header says it was moved out of the v1 adapter so `tools.ts` does not depend on `adapters/v1`.
- `constants.ts` holds data plus pure helpers:
  - `KIRO_CONSTANTS`: endpoint templates with `{{region}}`, `AXIOS_TIMEOUT`, `USER_AGENT`, `IDE_VERSION`, `SDK_VERSION`, trigger and origin values.
  - `KIRO_AUTH_SERVICE`: auth endpoints and OAuth `SCOPES`.
  - `MODEL_MAPPING`: public model id to Kiro model id. `SUPPORTED_MODELS` is its key list.
  - `CAPPED_CONTEXT_WINDOWS`: fixed windows for the capped `-100k` and `-272k` companion ids. These override runtime catalog values.
  - Private sets `LONG_CONTEXT_MODELS` and `CAPPED_272K_MODELS`, derived from the mapping keys. They are exposed through `isLongContextModel` and `is272KModel`.
  - Helpers: `isValidRegion`, `normalizeRegion` (falls back to `us-east-1`), `buildUrl` (fills the template and checks it with `new URL`), `extractRegionFromArn`.
  - Machine id: `loadMachineId(path)` reads or creates a random 64-hex id at `kiro-machine-id` under the opencode config dir. `getKiroIdeUserAgent()` builds `KiroIDE-<version>-<id>`. The id is cached in a module variable.

## Flow (data in -> key calls -> data out)

Runtime construction, `createRuntime(directory, port)`:
- `loadConfig(directory)` -> `config`
- `new AccountCache(60000)` -> `new AccountRepository(cache)`
- `new AuthHandler(config, repository)`, then `AccountManager.loadFromDisk(config.account_selection_strategy)` -> `authHandler.setAccountManager`
- `new RequestHandler(accountManager, config, repository, port)`
- `baseURL` = `KIRO_CONSTANTS.BASE_URL` minus `/generateAssistantResponse`, with `{{region}}` replaced by `config.default_region || 'us-east-1'`
- `initializeRegistry()` seeds bundled model data before the config hook runs
- `buildTools(...)` -> returns `Runtime { config, repository, authHandler, accountManager, requestHandler, baseURL, tools }`

`kiro_usage` tool:
- `execute()` -> `fetchUsageReport` -> `collectUsageEntries`
- For each account: `TokenRefresher.refreshIfNeeded` (uses `syncFromKiroCli`), then `fetchUsageLimits(toAuthDetails)`, `updateAccountQuota`, `summarizeUsage`. A thrown error becomes an entry with `error`, whitespace-collapsed and capped at 200 characters.
- `repository.batchSave(accounts)`, then `formatUsageReport(entries)` -> string

`kiro_web_search` tool:
- `execute({ query })` -> `kiroWebSearch(accountManager, query)` -> `formatWebSearchResults` -> string

## Integration (consumers and dependencies)

Verified by reading the files in this folder:
- `index.ts` imports `./plugin.js`. `plugin.ts` imports `./adapters/v1.js`. `v2.ts` imports `./adapters/v2.js`.
- `runtime.ts` imports `constants`, `core/auth/auth-handler`, `core/request/request-handler`, `host/port`, `infrastructure/database/account-cache` and `account-repository`, `plugin/accounts`, `plugin/config/index`, `plugin/model-registry`, and `tools`.
- `tools.ts` imports `@opencode-ai/plugin` (`tool`, `tool.schema`), `infrastructure/database/account-repository`, `plugin/accounts`, `plugin/web-search`, and `./usage.js`.
- `usage.ts` imports `core/auth/token-refresher`, `plugin/sync/kiro-cli`, and `plugin/usage`.
- `constants.ts` imports `plugin/config/schema` (`RegionSchema`, used for valid regions) and `plugin/types` (type only).

Not verified (I did not open these files or trace them):
- Whether `adapters/v2.ts` calls `createRuntime`. The name suggests it, but I did not check.
- Whether `adapters/v1.ts` re-exports the `usage.ts` helpers, as an earlier version of this map said.
- Whether `constants.ts` is imported from `core/`, `plugin/`, and `kiro/`. I did not grep the callers.
- Whether `tools.ts` is the only producer of `Runtime.tools`.
- The `package.json` `main` and plugin list wiring outside `src/`. I did not read them in this pass.

## Subdirectories

| Subfolder | Codemap |
|---|---|
| `adapters/` | [adapters/codemap.md](adapters/codemap.md) |
| `core/` | [core/codemap.md](core/codemap.md) |
| `host/` | [host/codemap.md](host/codemap.md) |
| `infrastructure/` | [infrastructure/codemap.md](infrastructure/codemap.md) |
| `kiro/` | [kiro/codemap.md](kiro/codemap.md) |
| `plugin/` | [plugin/codemap.md](plugin/codemap.md) |

Nested codemaps exist under `core/` (account, auth, request), `infrastructure/` (database, transformers), and `plugin/` (config, storage, streaming, sync). `__tests__/` has no codemap. The table above was carried over from the previous codemap and I did not re-check each link.
