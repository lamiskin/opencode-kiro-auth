# src/infrastructure/

## Responsibility

Container folder for the infrastructure layer. It has no TypeScript source files of its own. Two subfolders hold the concrete adapters: `transformers/` maps provider stream events and payloads into internal message and tool-call shapes, and `database/` provides account persistence and an in-memory account cache. Consumers import from the subfolders directly.

## Design

- No barrel or facade at this level. Each subfolder is its own unit with its own codemap.
- Separation by concern: pure data mapping in `transformers/`, I/O and caching in `database/`.
- Details (patterns, interfaces, functions) live in the subfolder codemaps, not repeated here.

## Flow

- Inbound: raw provider events (AWS event-stream buffers, bracket-style tool calls) or account rows enter via callers in the plugin, core and adapter layers.
- Transform path: `transformers/` modules turn those events and payloads into internal message, history and tool-call structures.
- Persist path: `database/` reads and writes account records through `kiroDb`, with a TTL cache in front (`AccountRepository` -> `AccountCache`).
- Outbound: transformed messages and account objects return to the caller. This folder does no orchestration.

## Integration

- Transformer consumers (verified by grep): `src/plugin/request.ts`, `src/plugin/response.ts`, `src/plugin/streaming/*` (stream-transformer, sdk-stream-transformer, stream-parser), `src/core/request/response-handler.ts`, and several tests under `src/__tests__/`.
- Database consumers (verified by grep): `src/runtime.ts`, `src/adapters/v1.ts`, `src/tools.ts`, `src/usage.ts`, and type-only imports of `AccountRepository` in `src/core/auth/*`, `src/core/account/*`, `src/core/request/*`.
- External dependency: `database/` imports `plugin/storage/sqlite.js` (`kiroDb`). This level adds none.
- Interface changes in either subfolder reach the consumers above. This level has no separate contract.

## Subdirectories

| Directory | Responsibility | Link |
|-----------|----------------|------|
| `transformers/` | Provider event and payload to internal message and tool-call shapes | [View Map](transformers/codemap.md) |
| `database/` | Account repository (read-through, write-through) and TTL account cache | [View Map](database/codemap.md) |
