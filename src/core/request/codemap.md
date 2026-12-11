# src/core/request/
## Responsibility
Runs one Kiro API call end to end: selects a healthy account, refreshes its token, builds the SDK command, sends `GenerateAssistantResponseCommand`, applies per-status retry and failover policy, and converts the SDK reply to an OpenAI-shaped `Response`. Files:
- `request-handler.ts`: `RequestHandler`, the orchestrator, retry loop, and re-auth coordination.
- `error-handler.ts`: `ErrorHandler`, per-HTTP-status policy (`handle()` for status errors, `handleNetworkError()` for transport errors). Returns decision objects and performs in-place sleeps.
- `retry-strategy.ts`: `RetryStrategy`, iteration cap and wall-clock timeout (`createContext()`, `shouldContinue()`).
- `response-handler.ts`: `ResponseHandler`, the public `handleSdkSuccess()` plus private `handleSdkStreaming()` (SSE) and `handleSdkNonStreaming()` (one `chat.completion` JSON).

## Design
- Composition: `RequestHandler`'s constructor builds `AccountSelector`, `TokenRefresher`, `ErrorHandler`, `ResponseHandler`, `UsageTracker`, and `RetryStrategy` from `AccountManager`, `KiroConfig`, `AccountRepository`, and an optional `HostPort`.
- Process-wide FIFO queue: `private static kiroRequestQueue` and `enqueueKiroRequest()` chain each call behind the previous one. The lock is released when `run()` returns the `Response`, so it covers account selection, the send, and response construction. It does not cover consumption of a streaming body.
- Two entry points: `handle(input, init)` sends non-matching URLs (not `KIRO_API_PATTERN`) straight to `fetch`. `handleForced()` skips that check for the v2 loopback proxy (`src/adapters/v2.ts`).
- Error policy is data, not control flow. `ErrorHandler.handle()` returns `{ shouldRetry, newContext?, switchAccount?, forceRefresh? }`, and `handleKiroRequest()`'s loop acts on the flags. `RequestContext` is `{ retry, bearerRetried? }`.
- Sleeps live inside `ErrorHandler`: 500 uses `1000 * 2^(failCount-1)` ms, so 1s, 2s, 4s, 8s. The fifth failure calls `markUnhealthy()` and returns `switchAccount`. 429 uses `markRateLimited()`, and it switches account when more than one account exists. Otherwise it sleeps `retry-after`.
- Retry budget: `RetryStrategy.shouldContinue()` increments `context.iterations` on every pass and checks `max_request_iterations` and `request_timeout_ms`. The loop calls it at the top of each pass, so `continue` paths count too.
- Re-auth (`private port?: HostPort`):
  - `triggerReauth(allowResyncPrecheck)` shares one in-flight promise (`reauthInFlight`). After a failed attempt it sets `lastFailedReauthAt`, and a 60 s cooldown (`REAUTH_FAILURE_COOLDOWN_MS`) follows. During cooldown it notifies an error and returns false.
  - `performReauth(allowResyncPrecheck)`:
    - If `allowResyncPrecheck` is true, it first calls `resyncFromKiroCliAndCheck()`. That runs `syncFromKiroCli()` when `auto_sync_kiro_cli` is set, then `recheckSelectable()`. Success returns true without calling the host.
    - Otherwise it calls `port.reauthorize()`, then `recheckSelectable()`.
    - Any thrown error is logged and returns false.
  - `recheckSelectable()` invalidates the repository cache, reloads `findAll()`, re-adds each account to `AccountManager`, then checks `hasSelectableAccount()`. That method requires healthy, non-permanent, and not rate-limited.
  - The two callers differ by `allowResyncPrecheck`:
    - `true` when `allAccountsPermanentlyUnhealthy()`. A false result throws "All accounts are permanently unhealthy".
    - `false` when `selectHealthyAccount` rejects with "reauth required". A false result throws "All accounts are unhealthy or rate-limited". A true result sets `acc = null`, which goes through the null-account backoff.
- Logging is opt-in. `logSdkRequest`, `logSdkResponse`, and `logSdkError` run only when `enable_log_api_request` is set. `log_redact_content` redacts request content. `logSdkError` drops auth, token, cookie, and secret headers.

## Flow (data in -> key calls -> data out)
In: `(url, init)`. `init.body` is an OpenAI-style JSON body. Headers `x-kiro-session` (fallback `x-opencode-session-id`), `x-kiro-agent`, and `x-kiro-kind` form the log tag. `creditKeyFor(sessionID)` is the credit key.
1. `handleKiroRequest()` resets the credit turn for a new user message. The model comes from the URL (`models/<id>`), then `body.model`, then `claude-sonnet-4-5`. `think` and `budget` come from `thinkingConfig`.
2. Loop:
   - `retryStrategy.shouldContinue()`.
   - If `allAccountsPermanentlyUnhealthy()`, call `triggerReauth(true)`.
   - `accountSelector.selectHealthyAccount(notify)`. A null result sleeps `min(1000 * 2^n, 10000)` ms.
   - `tokenRefresher.refreshIfNeeded()`. If it refreshed the account, sleep 500 ms and continue.
   - `toAuthDetails(acc)` is read after the refresh. Then `refreshContextWindowSizes(auth)`.
   - `prepareSdkRequest()` calls `transformToSdkRequest(...)` with `effort`, `auto_effort_mapping`, `capOverride`, and `max_history_entries`.
   - `createSdkClient(auth, region, effort, isOpenAIModel)`, then `client.send(GenerateAssistantResponseCommand)`.
3. Success: `handleSuccessfulRequest()` clears fail state unless the error is permanent. Then `usageTracker.syncUsage()`, then `responseHandler.handleSdkSuccess()`.
4. Failure with HTTP status:
   - 403 with the bearer-invalid message and `!bearerRetried`: `tokenRefresher.forceRefresh()`, then continue.
   - Otherwise `errorHandler.handle()`. If it returns `shouldRetry`, apply `newContext` and `forceRefresh`, then continue.
   - `input is too long`: one reactive history trim (`capOverride = max(10, 0.6 * len)`) when `history_trim_on_overflow` is on. Otherwise return a 400 JSON `context_length_exceeded` Response.
   - Other: throw `Kiro Error: <status> - <msg>`.
5. No status: `errorHandler.handleNetworkError()` retries on `ECONNRESET|ETIMEDOUT|ENOTFOUND|network|fetch failed` with exponential delay. Otherwise rethrow.

Out: `Response`.
- Streaming: `text/event-stream`. Each chunk is `data: <json>` from `transformSdkStream()`, ending with `data: [DONE]`. Usage is logged when the stream ends.
- Non-streaming: one `chat.completion` JSON. Tool calls are accumulated by `toolUseId`, and names are restored with `restoreToolName()`. Credits are appended as `_Credits Used: X.XX_` on the final step only (`addStepCredits(..., hasToolCalls)`). Token usage falls back to `estimateTokens()` plus `getContextWindowSize()` when Kiro sends no `tokenUsage`.

## Integration (consumers and dependencies)
Consumers:
- `src/adapters/v2.ts` calls `handleForced()`. Verified by reading the file's call site earlier in the codemap; I did not reopen that file in this pass.
- The plugin fetch interceptor calls `handle()`. Not verified in this pass.

Dependencies (verified from the import lists of `request-handler.ts`, `error-handler.ts`, `response-handler.ts`, and `retry-strategy.ts`):
- `../account/account-selector`, `../account/usage-tracker`, `../auth/token-refresher`.
- `../../plugin/accounts` (`AccountManager`: `getAccounts`, `markUnhealthy`, `markRateLimited`, `toAuthDetails`, `addAccount`, `getAccountCount`).
- `../../infrastructure/database/account-repository` (`AccountRepository`: `save`, `batchSave`, `findAll`, `invalidateCache`).
- `../../plugin/request` (`transformToSdkRequest`), `../../plugin/sdk-client` (`createSdkClient`), `../../plugin/streaming/sdk-stream-transformer` (`transformSdkStream`), `../../infrastructure/transformers/tool-transformer` (`restoreToolName`).
- `../../plugin/health` (`isPermanentError`), `../../plugin/models` (`refreshContextWindowSizes`, `getContextWindowSize`), `../../plugin/response` (`estimateTokens`), `../../plugin/sync/kiro-cli` (`syncFromKiroCli`), `../../plugin/credits-footer`, `../../plugin/effort` (`isOpenAIModel`), `../../plugin/logger`.
- `../../host/port.js` (`HostPort`: `notify`, `reauthorize`).

Notes:
- The 403 bearer-invalid retry appears in both `request-handler.ts` and `error-handler.ts`. The request-handler check runs first while `bearerRetried` is false. Once that flag is true, the error-handler branch sets `isPermanent` and does not retry.
- `response-handler.ts` line 16-17 says `handleSuccess/handleStreaming/handleNonStreaming` are dead code. Those names do not exist. The live methods are `handleSdkStreaming` and `handleSdkNonStreaming`, both used by `handleSdkSuccess`. The comment is stale.
- Not verified: whether `ErrorHandler` or `RequestHandler` uses the `config` fields beyond those listed. `KiroConfig` and `ErrorHandlerConfig` are read as structural types only.
