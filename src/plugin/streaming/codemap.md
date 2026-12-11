# src/plugin/streaming/

## Responsibility

Converts the Kiro (CodeWhisperer) event stream into internal stream events, then into OpenAI `chat.completion.chunk` objects. It also holds the `<thinking>` tag scraper, tool-call accumulation, the truncation guard, and per-step credit text.

Output format: only OpenAI-style chunks are produced in this folder. `convertToOpenAI` is the sole output converter. Anthropic-named events (`content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`) exist only as an internal intermediate vocabulary. They are never serialized as Anthropic SSE here. The root codemap says the plugin converts to "OpenAI or Anthropic SSE". That is not supported by this folder. Verified by grep: no Anthropic SSE writer exists in `src/`, and the only "Anthropic" references in this folder are comments and the intermediate event names. Also, this folder yields JS objects from async generators. It does not write SSE text lines (`data: ...`). Any SSE framing happens in a caller outside this folder, which I did not read.

## Design

- Generator pipeline. Two async generators produce chunks lazily:
  - `transformSdkStream` (`sdk-stream-transformer.ts`) consumes the SDK's `generateAssistantResponseResponse` async iterable. It is the active path.
  - `transformKiroStream` (`stream-transformer.ts`) consumes a raw `Response` body. It parses the bytes itself with `parseStreamBuffer`.
- Intermediate events, then a converter. Both generators build `StreamEvent` objects (`types.ts`) and pass each through `convertToOpenAI(event, id, model)`. A `null` return means skip. `convertToOpenAI` drops chunks with empty `choices`.
- Block bookkeeping (`stream-state.ts`). `ensureBlockStart`, `stopBlock`, `createTextDeltaEvents`, `createThinkingDeltaEvents` manage `thinkingBlockIndex`, `textBlockIndex`, `nextBlockIndex`, and a `stoppedBlocks` set so each block stops once.
- Tag scraper (state machine). `StreamState.inThinking` and `thinkingExtracted` drive a `<thinking>...</thinking>` parser over the text buffer. `findRealTag` skips matches inside fenced code blocks. A tail of `THINKING_START_TAG.length` / `THINKING_END_TAG.length` chars is held back so a split tag is not emitted early.
- Native reasoning. `transformSdkStream` handles `reasoningContentEvent` directly and sets `sawNativeReasoning`. Once set, the text path closes the thinking block and skips tag scraping. `redactedContent` is ignored.
- Error-as-chunk. Mid-stream errors (`event.error`, `invalidStateEvent`, and a reasoning-only truncation check) yield `{ error: { message, type, code } }` and return. The comment says throwing gets replaced by the SDK's generic error, so the chunk form keeps the message.
- Tool-call accumulation. `transformSdkStream` keys fragments by `toolUseId` in a `Map` plus an order array. `transformKiroStream` uses a single `currentToolCall`. Both append bracket-format tool calls parsed from the full text by `parseBracketToolCalls`.
- Name restore. `restoreToolName` maps sanitized tool names back to originals using `ToolNameMap`.

## Flow

Input: a Kiro event stream (SDK events or raw bytes), `model`, `conversationId`, optional `toolNameMap`, optional `sessionKey`.

`transformSdkStream` (active path), in order:
1. For each SDK event:
   - `reasoningContentEvent.text` leads to a thinking delta.
   - `assistantResponseEvent.content` appends to `totalContent` and `textOnlyContent`. It runs the tag scraper, yielding text and thinking deltas.
   - `toolUseEvent` accumulates into `toolCallFragments`.
   - `error` or `invalidStateEvent` yields an error chunk and returns early.
   - `metadataEvent.tokenUsage` sets input, output, total, cache counts, and `tokenUsageReceived`.
   - `contextUsageEvent` and `metadataEvent.contextUsagePercentage` set `contextUsagePercentage`.
   - `meteringEvent.usage` sets `meteringUsage`.
2. After the loop: flush any remaining buffer. Build the final tool list (only fragments with a name). Merge bracket tool calls.
3. If `meteringUsage !== null`, call `addStepCredits` and yield its text as a text delta. Otherwise log through `debug`.
4. Stop the text block. If reasoning exists but there is no text block and no tool call, yield a `kiro_stream_truncated` error chunk and return.
5. For each tool call: `content_block_start` (tool_use), `content_block_delta` (`input_json_delta`, JSON normalized when parseable), `content_block_stop`.
6. Usage. If no token usage was received, estimate output with `estimateTokens` and derive input from `contextUsagePercentage` and `getContextWindowSize`.
7. Yield `message_delta` (`stop_reason` `tool_use` or `end_turn`) and `message_stop`.
8. Return `StreamFinalUsage`.

`convertToOpenAI` maps:
- `content_block_delta` text_delta gives `delta.content`. thinking_delta gives `delta.reasoning_content` (skipped when empty). input_json_delta gives `delta.tool_calls[].function.arguments`.
- `content_block_start` with tool_use gives the first `tool_calls` entry with `id`, `type: 'function'`, and `name`.
- `message_delta` gives `finish_reason` (`tool_calls` or `stop`) and a `usage` object.
- All other events return `null`.

Output: an async sequence of OpenAI chunk objects, ending with a usage-bearing chunk. Consumed by `response-handler.ts`, which I did not read in full.

`transformKiroStream` follows the same shape but reads bytes through `TextDecoder`, `parseStreamBuffer`, and a `toolUse`/`toolUseInput`/`toolUseStop` state machine. It never sets `sawNativeReasoning`, and it has no error-chunk path.

`parseStreamBuffer` (`stream-parser.ts`) scans for JSON object starts (`{"content":`, `{"name":`, `{"input":`, `{"stop":`, `{"contextUsagePercentage":`, `{"usage":`, `{"followupPrompt":`). It brace-matches with string and escape handling, calls `parseEventLine`, and classifies results into `content`, `toolUse`, `toolUseInput`, `toolUseStop`, `contextUsage`, and `meteringEvent`. Incomplete JSON stays in `remaining`.

## Integration

Exports (verified from `index.ts`):
- `findRealTag`, from `stream-parser.ts`.
- `transformKiroStream`, from `stream-transformer.ts`.

Not exported from `index.ts`: `transformSdkStream`, `convertToOpenAI`, `parseStreamBuffer`, `stream-state` helpers, `types`.

Consumers (verified by grep):
- `src/core/request/response-handler.ts` imports `transformSdkStream` and calls it with `(sdkResponse, model, conversationId, toolNameMap, sessionKey)`. This is the only production caller.
- `transformKiroStream` has no importer in `src/` besides `index.ts`. Its only call sites are the folder's own index. It appears unused in production. Unverified across `v2-plugin/`, `scripts/`, and `openchamber-kiro-usage/`, which I did not search.
- Tests: `src/__tests__/tool-compatibility.test.ts`, `stream-errors.test.ts`, `native-reasoning.test.ts`, `openai-converter.test.ts`, `stream-parser.test.ts`.

Imports from outside the folder:
- `infrastructure/transformers/tool-call-parser.js` (`parseBracketToolCalls`), `tool-transformer.js` (`restoreToolName`), `infrastructure/transformers/event-stream-parser.js` (`parseEventLine`).
- `plugin/credits-footer.js` (`addStepCredits`, `creditKeyFor`), `plugin/logger.js` (`debug`), `plugin/models.js` (`getContextWindowSize`), `plugin/response.js` (`estimateTokens`), `plugin/types.js` (`ToolNameMap`).

## Flags and unverified

- Dead flag. `thinkingRequested = true` is hard-coded in both generators, so the `!thinkingRequested` branches never run.
- Possible dead code. `transformKiroStream` appears to have no production caller (see Integration).
- Possible skew. `transformSdkStream` yields `total_tokens` in `message_delta`, but `transformKiroStream` does not. Unverified whether any consumer depends on this.
- Unverified. The SSE serialization step, and whether OpenCode gets `data:` lines from `response-handler.ts`, was not read.
- Unverified. Root `codemap.md` claim of "OpenAI or Anthropic SSE" conflicts with this folder. The root file should be corrected to "OpenAI-style chunks" unless a caller I have not read produces Anthropic output.
- Unread. `event-stream-parser.ts`, `tool-call-parser.ts`, `tool-transformer.ts`, `credits-footer.ts`, and `response.ts` were referenced but not opened.
