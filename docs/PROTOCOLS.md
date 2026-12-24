# Driver protocols

## Antigravity ACP (`src/agy-acp-driver.ts`)

### Process and sandbox setup

`AgyAcpWarmSession` spawns:

```text
<agyBin> acp --include-default-customizations=false --gemini-dir=<sandboxDir>
```

- `sandboxDir` is a per-process `mkdtempSync` directory (`pi-agy-acp-sandbox-*`)
  used as both `--gemini-dir` and `cwd` so the child cannot inherit workspace
  state or user customizations.
- `resetProcess()` and `disposeSync()` kill the child and synchronously remove
  `sandboxDir`.
- Each process gets an incrementing `sessionGeneration` counter so late stdout,
  exit, or RPC callbacks from a replaced process are ignored.

### Handshake and model switching

All control calls use newline-delimited JSON-RPC 2.0 over stdin/stdout with a
30-second handshake timeout (`HANDSHAKE_TIMEOUT_MS`) and `AbortSignal` support:

1. `initialize` (`protocolVersion: 1`, `clientInfo: { name: "pi-core-agy-bridge", version: "0.2.0" }`).
2. `session/new` with `cwd: sandboxDir`, the single HTTP MCP server `core`
   (excluding Pi's `web_search` via `filterAgyCoreTools` so Antigravity uses
   its built-in `search_web`, while retaining `web_fetch` and all workspace
   tools), and `_meta.antigravity.systemPrompt.append` containing the routing
   directive, host `process.cwd()`, compact tool signatures, and filtered Pi
   host context from `extractAgyHostContext` (`cwd`, `project_context`,
   `skills`, custom sections, and extra system text — excluding Pi's
   conflicting `preamble`, `tools`, `rules`, `docs`, and `model` sections).
3. `session/set_model` with the resolved model ID. When only the model or
   effort changes on a warm session, `session/set_model` switches in place
   without respawning.

### Model discovery and effort mapping (`discoverAgyModels`, `resolveAgyModelId`)

`discoverAgyModels` runs a short-lived sandboxed `agy acp` `initialize` +
`session/new` probe (with `mcpServers: []`), then normalizes `availableModels`
and optional `configOptions` (`category === "model"`) via `normalizeAgyCatalog`:

- Concrete variants ending in `-minimal`, `-low`, `-medium`, `-high`, `-xhigh`,
  or `-max` are grouped onto their base model ID and populate that model's
  `thinkingLevelMap`.
- Models without effort-suffixed variants (e.g., orchestrator models) remain
  exact base IDs with `reasoning: false`.
- `resolveAgyModelId(baseModelId, reasoning, thinkingLevelMap)` maps a Pi
  reasoning level using the discovered `thinkingLevelMap` (clamping `minimal`
  to the lowest supported tier, `xhigh`/`max` to the highest, and defaulting to
  `high` for 4-tier or `medium` for 3-tier models). Models without a
  `thinkingLevelMap` pass through unchanged.

### Permission gating (`decideAcpPermission`)

Incoming `session/request_permission` callbacks from `agy` are decided strictly:

- **Allowed**: `call_mcp_tool` with `ServerName === "core"`, built-in
  `search_web`, or `read_file` targeting a clean absolute
  `/mcp/core/<name>.json` schema path (rejecting relative paths, `..`
  traversal segments, NUL bytes, nested subdirectories, bare `.json`, and
  non-JSON files).
- **Denied**: all other tools (`run_command`, `edit_file`, `write_file`, other
  MCP servers). Returns a reject/deny option if offered, or `{ outcome: "cancelled" }`
  when only allow options exist (never falls back to an allow option).

### Streaming, mid-turn steering, and usage

- `session/update` notifications with `agent_thought_chunk` and
  `agent_message_chunk` feed thinking and text deltas, and `usage_update`
  records the latest positive single-step context occupancy (`used`).
- Because `agy acp` dispatches `call_mcp_tool` strictly sequentially (waiting
  for each MCP HTTP response before starting the next call), `AgyAcpWarmSession`
  configures `CoroutineMcpBridge` with `coalesceMs: 0` to flush every tool call
  immediately without timer overhead.
- Intermediate `toolUse` turns consume the latest unreported `usage_update.used`
  once per planner step so Pi tracks real context occupancy mid-turn without
  double-counting across multiple sequential tool calls from the same step.
- `agy acp` truncates individual `session/prompt` (`USER_INPUT`) payloads
  head-only around ~191.6 KB; `buildTurnPromptDelta` and `AgySubDriver` cap
  outbound prompt payloads at `DEFAULT_MAX_PROMPT_BYTES` (160 KB) with
  tail-preserving budgeting so trailing user instructions are never clipped.
- When the user queues mid-turn steering while MCP `tools/call` HTTP requests
  are suspended, `AgyAcpWarmSession.steerPromptTurn` sends a new
  `session/prompt` before releasing the held HTTP tool responses. `agy acp`
  retires the previous `session/prompt` RPC immediately and folds the new
  `USER_INPUT` step right after the tool results; `promptTurnSeq` ignores the
  superseded RPC completion so only the active `session/prompt` delivers
  `turn_done`.
- `session/prompt` resolution delivers `turn_done`. ACP's `outputTokens`
  already includes `thoughtTokens`, so `output` uses `usage.outputTokens`
  directly without adding `thoughtTokens`. Because `session/prompt` returns
  turn-cumulative usage across all tool steps, `turn_done` keeps the detailed
  `session/prompt` breakdown only for single-step turns (or when `usage_update`
  is absent) and reports `lastContextUsed` when `session/prompt` totals exceed
  `usage_update.used`.

## Claude Code stream-JSON (`src/claude-driver.ts`)

### Process launch

`ClaudeWarmSession` spawns `<claudeBin>` (or `node <claudeBin>` for `.js`/`.mjs`
scripts, used by tests and JS entry points) with:

- `-p --input-format stream-json --output-format stream-json --verbose`
- `--include-partial-messages --no-session-persistence`
- `--tools WebSearch,WebFetch` (keeps only Claude's built-in web tools enabled
  while disabling built-in workspace tools; `filterClaudeCoreTools` suppresses
  Pi's `web_search` and `web_fetch` from the `core` MCP catalog)
- `--mcp-config <json> --strict-mcp-config` (registers only the `core` HTTP MCP
  server)
- `--setting-sources "" --disable-slash-commands --permission-mode bypassPermissions`
- `--model <modelId> [--effort <effort>] --system-prompt <corePrompt>` (`--effort`
  is omitted for non-reasoning models without effort tiers when no `reasoning`
  option is passed)

### Model discovery and effort mapping (`discoverClaudeModels`, `resolveClaudeEffort`)

`discoverClaudeModels` spawns a short-lived `claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --setting-sources "" --disable-slash-commands`
process, sends `{"type":"control_request","request_id":"pi-discover","request":{"subtype":"initialize"}}`,
and normalizes `response.response.models` via `normalizeClaudeCatalog`:

- Entries are deduplicated by their exact `resolvedModel` ID (never registering
  bare aliases such as `default`, `opus`, or `sonnet` as model IDs); the
  `default` entry's `resolvedModel` sets `defaultModelId`.
- `thinkingLevelMap` and `reasoning` are derived from `supportedEffortLevels`,
  `supportsEffort`, and `supportsAdaptiveThinking` (never exposing an `off`
  tier, since `claude --effort` only accepts `low`/`medium`/`high`/`xhigh`/`max`).
- `resolveClaudeEffort(reasoning, thinkingLevelMap)` clamps to the discovered
  `thinkingLevelMap` when present, or falls back to passing through
  `low`/`medium`/`high`/`xhigh`/`max` (`minimal` -> `low`, default -> `high`).
  For non-reasoning models without effort tiers and no explicit `reasoning`
  option, `ClaudeSubDriver` omits `--effort`.

### Output parsing, mid-turn steering, and deduplication

- Prompts are written as `{"type":"user","message":{"role":"user","content":...}}\n`.
  When mid-turn steering `user` messages arrive while MCP `tools/call` HTTP
  requests are suspended, `ClaudeWarmSession.sendSteeringPrompts` writes and
  flushes those `user` frames to `stdin` before resolving the held HTTP tool
  responses so Claude Code folds them into the running turn between tool rounds
  without respawning.
- `stream_event` frames (`message_start`, `content_block_delta` with
  `thinking_delta`/`text_delta`) drive real-time streaming and set per-message
  `sawPartialThinkingInStep` / `sawPartialTextInStep` flags.
- Subsequent `assistant` summary frames skip thinking/text blocks already
  streamed as partials for the same `message.id`, reset partial flags when a
  new `message.id` arrives without `message_start`, and count only
  `mcp__core__*` `tool_use` blocks across split frames (ignoring native
  `WebSearch`/`WebFetch` tool uses). Once `stop_reason !== null`, the total
  count is passed to `bridge.setExpectedToolBatchSize(totalToolUses)` for
  immediate batch flush.
- `result` frames deliver `turn_done` (or `error` when `is_error` is true).
  Because `result.usage` is turn-cumulative across tool steps, both intermediate
  `toolUse` turns (consuming each top-level `assistant.message.usage` once per
  step) and `turn_done` prefer the latest non-zero top-level
  (`parent_tool_use_id == null`) per-step `assistant.message.usage` so Pi tracks
  single-step context occupancy throughout long multi-tool turns without
  sub-call contamination, falling back to `result.usage` on `turn_done` only
  when no top-level `assistant` usage was emitted.
