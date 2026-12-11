# src/plugin/
## Responsibility

Core plugin logic for the Kiro provider inside OpenCode. It covers account pooling and selection, token refresh, translation of OpenAI/Anthropic requests into the CodeWhisperer/Kiro wire format, event-stream parsing, the model catalog and registry, effort and thinking configuration, two-tier pricing labels, per-turn credit footers, usage and quota reporting, image and web-search helpers, and logging. Persistence, sync and SSE stream conversion live in subfolders (see Subdirectories).

## Design

- **Stateful pool:** `AccountManager` (accounts.ts) holds the account set. It exposes `loadFromDisk()` (static), `getCurrentOrNext()`, `updateUsage()`, `addAccount()`, `removeAccount()`, `updateFromAuth()`, `markRateLimited()`, `markUnhealthy()`, `saveToDisk()` and `toAuthDetails()`. The constructor takes an `AccountSelectionStrategy` (default `'sticky'`).
- **Shared types:** types.ts defines `KiroAuthDetails`, `ManagedAccount`, `RefreshParts`, `CodeWhispererRequest`, `PreparedRequest`, `SdkPreparedRequest`, `ParsedResponse`, `ToolCall`, and the `KiroAuthMethod`, `KiroRegion` and `Effort` aliases.
- **Two-stage request build:** `buildCodeWhispererRequest()` (request.ts) builds the shared body. Two wrappers specialize it:
  - `transformToCodeWhisperer()` returns a raw `PreparedRequest` with Kiro headers.
  - `transformToSdkRequest()` returns an `SdkPreparedRequest` and applies history trimming.
- **SDK client cache:** `createSdkClient()` (sdk-client.ts) returns a cached `CodeWhispererStreamingClient`. `clearSdkClientCache()` empties the cache. Middlewares add Kiro headers and the effort config.
- **Effort tables:** effort.ts exports `resolveEffort`, `getEffectiveEffort`, `budgetToEffort`, `supportsEffort` and `supportsXHighEffort`. Capability checks run on the resolved Kiro model ID.
- **Data-driven model metadata:** `MODEL_CAPABILITIES` (model-registry.ts) is a static table. `buildModelRegistry()` turns it into the OpenCode model map. It adds `-thinking` variants only when `supportsEffort()` holds, plus `-272k` and `-100k` capped companions. Context windows come from the runtime value when available, otherwise from the static limit.
- **Rate resolution:** `getModelCatalogEntry()` (model-catalog.ts) is the only lookup path. It walks `rateLookupCandidates()`: the raw ID, its dot/hyphen spelling, then each with the `-thinking`, `-272k`, `-100k` and `-1m` suffixes stripped. For each candidate it checks the live catalog, then `BUNDLED_MODEL_CATALOG`. Unknown models fall back to `1.0x`. `refreshModelCatalog()` fetches the Kiro models page with a 10 s timeout and caches it for `MODEL_CATALOG_TTL_MS` (24 h).
- **Two-tier pricing:**
  - model-tiers.ts exports the `TIERS` array. Each entry has a `test` regex, a `threshold` in input tokens and an `over(base)` function. Current entries: GPT-5.6 doubles above 272K, Haiku 5.5 is 0.3x above 100K, Grok 4.7 doubles above 200K.
  - model-rate.ts `effectiveRate()` applies the matching tier to the logged rate label. It skips the tier for `-272k` and `-100k` capped IDs and when the token count is at or below the threshold.
  - `rateLabel()` builds the picker label showing both tiers (for example `1.0x ≤100K, 0.3x >100K`).
  - model-catalog.ts `parseModelsMarkdown()` warns when a `*` rate has no `TIERS` entry. The catalog table carries no tier data, so `longContext` is kept from the bundled data.
  - Kiro's returned credits are already tier-correct. The tier only changes the logged label. `inputTokens` is derived from `contextUsagePercentage`, so it is approximate near the threshold.
- **Per-turn credit footer:** credits-footer.ts keeps a `Map<string, number>` of running credit totals.
  - `creditKeyFor(sessionID?)` returns the session ID, or the shared key `'default'` when the header is absent.
  - `addStepCredits(key, usage, hasToolCalls)` adds one step's usage. It returns `''` on tool-call steps and `\n\n_Credits Used: X.XX_` on the final step, then deletes the total.
  - `resetCreditsTurn(key)` clears a turn. It is called on each new user turn, so an aborted turn cannot leak credits into the next one.
  - `CREDITS_FOOTER_RE` strips earlier footers from history, so they are never replayed to Kiro.
- **Context windows:** models.ts exports `refreshContextWindowSizes()`, `getContextWindowSize()`, `getAvailableModelsContext()`, `resolveKiroModel()` and `clearContextWindowCatalog()`. `DEFAULT_CONTEXT_WINDOW` is the fallback.
- **Layered response parsing:** response.ts `parseEventStream()` merges `parseEventStreamChunk()` output with `parseBracketToolCalls()`. It then runs `deduplicateToolCalls()` and `cleanToolCallsFromText()`. The credit footer is appended last, after tool calls are final.
- **Errors and health:** `KiroTokenRefreshError` (errors.ts) carries an optional `code`. `isPermanentError()` (health.ts) decides whether an account is dead or only temporarily unhealthy.

## Flow (data in -> key calls -> data out)

1. **Startup:** `AccountManager.loadFromDisk()` reads the account store. `bootstrapAuthIfNeeded()` (auth-bootstrap.ts) imports OpenCode auth. `initializeModelCatalog()` and `initializeRegistry()` seed the catalog and registry.
2. **Request:** an OpenAI or Anthropic body arrives. `getCurrentOrNext()` picks an account. `refreshAccessToken()` (token.ts) renews the token when needed. `transformToSdkRequest()` or `transformToCodeWhisperer()` builds the wire body, using `getEffectiveEffort()` and history trimming. Images go through `convertImagesToKiroFormat()` (image-handler.ts). `creditKeyFor()` and `resetCreditsTurn()` run per turn.
3. **Send:** `createSdkClient()` returns the cached client. Middlewares add headers and effort config. The SDK call or raw fetch goes out.
4. **Response:** `parseEventStream()` turns the event stream into `ParsedResponse`: content, `toolCalls`, `stopReason`, token counts and `meteringUsage`. `addStepCredits()` appends the footer on the final step. The `streaming/` folder converts the result to OpenAI or Anthropic SSE.
5. **Accounting:** `updateUsage()` and `updateAccountQuota()` (usage.ts) record usage. On 429 or failure, `markRateLimited()` or `markUnhealthy()` runs. `saveToDisk()` persists the change.
6. **Reporting:** `fetchUsageLimits()` and `summarizeUsage()` feed `formatUsageReport()`. `kiroWebSearch()` (web-search.ts) calls the MCP endpoint and formats results with `formatWebSearchResults()`.
7. **Logging:** `rateForLog()` and `effectiveRate()` (model-rate.ts) supply the rate label. logger.ts `getLogDir()`, `rotatePluginLog()` and `pruneOldLogs()` manage log files. Logs pass through `redactRequestContent()` before writing.

## Integration (consumers and dependencies)

Subdirectories:

| Directory | Responsibility | Link |
|-----------|----------------|------|
| `storage/` | SQLite persistence, migrations, locked operations | [View Map](storage/codemap.md) |
| `streaming/` | Event-stream parsing and OpenAI/Anthropic stream conversion | [View Map](streaming/codemap.md) |
| `sync/` | Kiro CLI sync, profile and token parsing, stale-account pruning | [View Map](sync/codemap.md) |
| `config/` | Config schema, loader and index | [View Map](config/codemap.md) |

Upstream consumers, verified by grep:
- `src/adapters/v1.ts` imports `AccountManager`. `src/adapters/v2.ts` imports `buildModelRegistry` and `refreshRegistry`.
- `src/tools.ts` and `src/runtime.ts` import `AccountManager`.
- `src/core/request/request-handler.ts` imports `creditKeyFor` and `resetCreditsTurn` from `credits-footer.ts`.
- `src/core/request/response-handler.ts` imports `addStepCredits` and `creditKeyFor`.
- `src/infrastructure/transformers/history-builder.ts` imports `CREDITS_FOOTER_RE`.
- `src/plugin/logger.ts` imports `effectiveRate`. `src/plugin/model-registry.ts` imports `rateLabel`.
- Tests: `src/__tests__/rate-resolution.test.ts`, `model-rate-consistency.test.ts` and `credits-footer.test.ts`.

External dependencies:
- `@aws-sdk/client-codewhisperer-streaming` (`CodeWhispererStreamingClient`), used by sdk-client.ts.
- Node `os` and `crypto` (`randomUUID`), used by request.ts.
- Remote endpoints: `q.<region>.amazonaws.com` (sdk-client.ts), `KIRO_CONSTANTS.BASE_URL` (request.ts, token.ts), the models page fetched by `refreshModelCatalog()`, and the MCP endpoint in web-search.ts. Endpoints come from constants, not env.
- Local state: the account store (via accounts.ts and storage/), the OpenCode auth file (auth-bootstrap.ts), and the plugin log directory (logger.ts).

Cross-file hot spots:
- Rate lookups go through `getModelCatalogEntry()`. Reading the catalog maps directly skips the dot/hyphen and suffix rules.
- Model IDs go through `resolveKiroModel()` before any capability or effort lookup. Mixing the OpenCode-facing ID with the Kiro ID is a likely bug source.
- `model-registry.ts` requires `reasoning` and `interleaved` to stay set on `-thinking` entries. Without them OpenCode drops reasoning chunks.
- `TIERS` regexes must match both dot and hyphen spellings (`[.-]`). A miss silently drops the surcharge label.
- `response.ts` calls `creditKeyFor()` with no session argument, so its footer uses the shared `'default'` key. Concurrent sessions that reach this path can mix totals. Verify before relying on per-session isolation there.

## Not verified in this pass

- Internals of `request.ts`, `sdk-client.ts`, `accounts.ts` and `model-catalog.ts` beyond the signatures and call sites listed above. Method and line references from the previous codemap were not re-checked.
- `health.ts`, `auth-bootstrap.ts`, `image-handler.ts`, `web-search.ts`, `logger.ts`, `effort.ts` and `types.ts` were not opened in this pass. Their descriptions are carried over from the earlier codemap.
- Exact `MODEL_CATALOG_URL` value and `MODEL_CATALOG_TTL_MS` constant were not read.
