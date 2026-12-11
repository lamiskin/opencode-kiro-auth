# src/infrastructure/transformers/
## Responsibility

Pure transforms between OpenAI/Anthropic-style chat payloads and the CodeWhisperer (Kiro) wire format. Two sides:

- Request: tool schema conversion and name aliasing (`tool-transformer.ts`), message normalization (`message-transformer.ts`), conversation history construction, trimming and sanitizing (`history-builder.ts`).
- Response: AWS event-stream frame extraction (`event-stream-parser.ts`) and bracket-style `[Called x with args: {...}]` tool call parsing (`tool-call-parser.ts`).

No I/O, no network, no SDK calls. Only per-request state is the `ToolNameRegistry` built by the caller. Logging goes through `plugin/logger.js` (`trimHistory` warns on a bad first entry).

## Design

- Request-scoped registry: `ToolNameRegistry` interface `{ toWire, toOriginalMap }` from `createToolNameRegistry(tools)`. Built per request so alias maps are not shared across concurrent requests.
- Alias scheme: names matching `SAFE_TOOL_NAME_PATTERN` (`^[A-Za-z][A-Za-z0-9_]{0,63}$`) pass through unchanged. Other names become `<stem>_<sha256 hex[0..32]>` via `generatedAlias`, with up to 1024 attempts on collision. Safe names are registered first so a generated alias cannot shadow them.
- `restoreToolName(name, map)` is the inverse lookup, guarded by `hasOwnProperty`.
- Schema reduction: `sanitizeCodeWhispererSchema` calls recursive `sanitizeSchemaNode` with a depth cap (`CODEWHISPERER_SCHEMA_MAX_DEPTH = 32`) and a `WeakSet` ancestor guard for cycles. Local `$ref` is resolved by `resolveLocalReference` (JSON pointer, `#/` only). `allOf` is merged with `mergeSchemas`. `anyOf`/`oneOf` is kept only when it reduces to one unique non-null branch. Otherwise only parent constraints remain. Output is normalized by `finalizeSchema`. Top-level non-object schemas fall back to `{ type: 'object', properties: {} }`.
- Descriptions are capped at `CODEWHISPERER_DESCRIPTION_MAX_LENGTH = 1024` code points by `truncateCodePoints`.
- Dedup: `deduplicateToolResults` and `deduplicateToolCalls` keep the first entry per `toolUseId`.
- History is built as alternating `userInputMessage` / `assistantResponseMessage` entries. `buildHistory` merges consecutive assistant turns and inserts `[system: conversation continues]` where alternation is required.
- Empty-user-turn guard (history-builder.ts, around lines 119-124): a user turn with no text, tool results or images gets a placeholder text. Kiro rejects such turns with HTTP 400.
- Credits footer stripping: assistant content has `CREDITS_FOOTER_RE` (from `plugin/credits-footer.js`) removed before it is replayed (line ~181).
- `collapseAgenticLoops` replaces the text of intermediate tool-loop assistant turns with `[system: tool calling continues]`, keeping only the first preamble.
- `sanitizeHistory` enforces tool_use/tool_result adjacency and drops a leading user turn that has no tool results. It also drops trailing assistant turns.
- Hysteresis trimming: `trimHistory(history, max, exact)` drops in 60-entry blocks, or exactly to the cap when `exact=true` (reactive retry). The cap has a floor of 10. The first entry is kept and gets a truncation marker. When a cut would orphan a tool_use/tool_result pair, `toDrop` grows by 2.
- Response: `parseAwsEventStreamBuffer` scans for known JSON prefixes (`{"content":`, `{"name":`, `{"input":`, `{"stop":`, `{"contextUsagePercentage":`, `{"usage":`, `{"followupPrompt":`), brace-matches while respecting strings and escapes, and parses each frame with `parseEventLine`. It emits typed `ParsedEvent`s.

## Flow

Request (`buildHistory` and friends):
1. `tools[]` → `createToolNameRegistry(tools)` → `convertToolsToCodeWhisperer(tools, registry)` → `toolSpecification[]` with sanitized `inputSchema.json`.
2. `messages[]` → `buildHistory(msgs, modelId)` → `CodeWhispererMessage[]`. The result passes through `collapseAgenticLoops`.
3. `injectSystemPrompt(history, system, modelId)` prepends the system text to the first user turn, or inserts a new user turn.
4. `trimHistory(history, max, exact?)`, then `sanitizeHistory` if needed. `historyHasToolCalling` and `extractToolNamesFromHistory` drive header decisions.

Response:
1. Raw buffer string → `parseAwsEventStreamBuffer` → `ParsedEvent[]` (`content`, `toolUse`, `toolUseInput`, `toolUseStop`, `contextUsage`, `meteringEvent`).
2. Text → `parseBracketToolCalls(text)` → `ToolCall[]` with ids `tool_<Date.now()>_<random>`. `cleanToolCallsFromText` removes those spans and collapses whitespace.
3. Tool names → `restoreToolName(name, toolNameMap)`.

## Integration

Verified by grep of imports in `src/` (this session):

Consumers:
- `src/plugin/request.ts`: imports from `history-builder.js`, `message-transformer.js`, `tool-transformer.js`.
- `src/plugin/response.ts`: `parseAwsEventStreamBuffer` from `event-stream-parser.js`, and bracket parser functions from `tool-call-parser.js`.
- `src/plugin/streaming/stream-transformer.ts` and `sdk-stream-transformer.ts`: `parseBracketToolCalls` (tool-call-parser), `restoreToolName` (tool-transformer).
- `src/plugin/streaming/stream-parser.ts`: `parseEventLine` from `event-stream-parser.js`.
- `src/core/request/response-handler.ts`: `restoreToolName` from `tool-transformer.js`.
- Tests: `history-empty-user`, `history-trim`, `credits-footer` (history-builder); `tool-compatibility` (tool-transformer); `event-stream-parser` (event-stream-parser).

Dependencies:
- `history-builder.ts` → `constants.js` (`KIRO_CONSTANTS.ORIGIN_AI_EDITOR`), `plugin/credits-footer.js` (`CREDITS_FOOTER_RE`), `plugin/image-handler.js` (`extractAllImages`, `convertImagesToKiroFormat`, `extractTextFromParts`), `plugin/logger.js`, `./message-transformer.js` (`getContentText`), `./tool-transformer.js` (`deduplicateToolResults`).
- `tool-transformer.ts` → `node:crypto`, `plugin/types.js` (`ToolNameMap`).
- `tool-call-parser.ts` → `plugin/types` (`ToolCall`).
- `event-stream-parser.ts` and `message-transformer.ts`: no internal transformer imports.

Notes for maintainers:
- `buildHistory` calls `JSON.parse` on string `tool_calls` arguments with no try/catch (history-builder.ts line ~173). A malformed argument string throws and fails the request. Unverified whether the caller catches it.
- `tool-call-parser.ts` builds its dedup and clean regexes per call from tool names. Names are regex-escaped in `cleanToolCallsFromText`. `parseBracketToolCalls` itself uses a fixed pattern.
- `parseBracketToolCalls` ids use `Date.now()` and `Math.random()`, so they are not deterministic.
- Not verified: what the most recent `history-builder.ts` change was. I read the current file only and did not diff it. The sections on the empty-user placeholder and credits footer are what is present now.
