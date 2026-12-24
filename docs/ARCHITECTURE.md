# Architecture

## Module boundaries

```text
src/index.ts               Binary resolution, native Pi provider registration, lifecycle hooks
src/model-catalog.ts       Dynamic catalog normalization, family metadata defaults, Provider factory
src/agy-acp-driver.ts      Warm `agy acp` JSON-RPC 2.0 session, discovery probe, and `AgySubDriver`
src/claude-driver.ts       Warm `claude -p` stream-JSON session, discovery probe, and `ClaudeSubDriver`
src/mcp-bridge.ts          Loopback HTTP Streamable MCP coroutine server + env scrubber
src/stream-emitter.ts      Balanced Pi `AssistantMessageEventStream` block state machine
src/transcript-sync.ts     Prefix fingerprinting, delta prompts, tool-result matching
```

Dependency direction is strictly downward:

- `index.ts` -> drivers, `model-catalog.ts`
- drivers -> `model-catalog.ts`, `mcp-bridge.ts`, `stream-emitter.ts`, `transcript-sync.ts`
- `stream-emitter.ts` -> `mcp-bridge.ts` (type-only `SuspendedMcpCall`)
- `model-catalog.ts`, `mcp-bridge.ts`, and `transcript-sync.ts` have no internal module imports

## Binary resolution and registration

`src/index.ts` resolves each provider binary via `resolveRunnerBinary`:

1. If `PI_AGY_SUB_BIN` / `PI_CLAUDE_SUB_BIN` is set to `"off"` or `"0"`
   (case-insensitive, trimmed), the provider is skipped even if the binary
   exists on `PATH`.
2. If set to any other non-empty string, that trimmed path is used directly.
3. If unset or blank, `findOnPath` searches `process.env.PATH` for an executable
   regular file (`statSync().isFile()` and `X_OK`).

Providers are registered as complete native Pi `Provider` instances
(`createSubscriptionProvider` in `src/model-catalog.ts`) only when a binary
resolves. Each provider implements `refreshModels` with persisted catalog
restoration, a 6-hour freshness TTL keyed on the resolved binary realpath,
startup bootstrap when no fresh persisted cache exists and `PI_OFFLINE` is unset,
and model-family fallback metadata (`resolveFamilyModelMetadata`) so Pi can
compose `~/.pi/agent/models.json` `modelOverrides` on top without code edits.
When at least one driver is created, `index.ts` binds:

- `message_end` and `turn_end` -> `driver.syncFinalizedAssistantMessage(msg)`
- `session_shutdown` -> removes the `process` `exit` listener and awaits
  `driver.dispose()`
- `process.once("exit")` -> calls `driver.disposeSync()` for best-effort child
  termination and sandbox directory cleanup

## Coroutine tool loop

Pi drives execution via `streamSimple(model, context, options)`, expecting each
invocation to return one `AssistantMessageEventStream` ending in `toolUse`,
`stop`, `length`, `aborted`, or `error`. Child CLIs instead run an internal
agent loop that sends MCP `tools/call` HTTP requests and waits for responses.

The bridge turns those two models into a coroutine pair:

1. On a prompt turn, the driver sends the prompt delta to the child CLI and
   awaits `bridge.waitForNextStep(signal)`.
2. When the child sends one or more MCP `tools/call` HTTP requests,
   `CoroutineMcpBridge` holds the HTTP `ServerResponse` objects open and yields
   `{ kind: "tool_calls", calls }`.
3. The driver stores `suspendedCalls`, emits Pi `toolcall_*` events via
   `StreamBlockEmitter`, records the synced prefix (`syncedPrefix.recordTurn`),
   and ends the stream with `stopReason: "toolUse"`.
4. Pi runs its own tools and calls `streamSimple` again with trailing
   `toolResult` messages (optionally followed by one or more mid-turn steering
   `user` messages queued while the tools ran).
5. `matchToolTurnContinuation` matches every suspended `callId` at
   `syncedPrefix.count` regardless of result ordering, plus any trailing
   steering `user` messages. On a full match and a still-synced prefix
   (`syncedPrefix.isSynced(nonSystem)`), the driver forwards any steering
   prompts into the active warm CLI turn first, then resolves each held HTTP
   response with the tool output and calls `bridge.waitForNextStep(signal)`
   again; if the prefix diverged (for example, after mid-turn split-turn
   compaction), the driver resets the warm subprocess and replays the compacted
   transcript instead of resuming the stale child.
6. When the child finishes the turn, the bridge yields `{ kind: "turn_done" }`
   and the driver records the synced prefix and ends the stream.

## Warm-session invariants and transcript sync

Reusing a warm subprocess avoids cold-start latency and preserves provider-side
KV cache across turns (including mid-turn user steering). A driver resets
(`resetProcess()`) and respawns whenever any invariant breaks:

- Active tool catalog signature changes (name, description, or schema).
- Host context (`agy`) or system prompt, model, or effort (`claude`) changes.
- Post-tool messages at `syncedPrefix.count` do not start with the exact
  `toolResult` batch for pending `suspendedCalls` followed only by optional
  steering `user` messages.
- `SyncedPrefixTracker.isSynced(nonSystem)` detects a modified or truncated
  prefix (user edit, rewind, compaction, or provider switch).
- Any abort signal, process exit, stdin error, or protocol error occurs.

One-off side requests (`options.disableContinuation === true` or
`options.cacheRetention === "none"`, used by Pi's compaction, turn-prefix, and
branch summarizers) run in a short-lived ephemeral session that is disposed in
`finally`, leaving the primary warm subprocess, KV cache, and any suspended tool
calls untouched.

When a cold start or reset replays prior history through `buildTurnPromptDelta`,
Pi `<summary>` checkpoints (`compactionSummary` / `branchSummary`) stay inside
`<core_context_sync>` with a 32 KB compact floor, all trailing unanswered `user`
messages are emitted outside `<core_context_sync>` as the live prompt, and the
serialized prompt is bounded to `DEFAULT_MAX_PROMPT_BYTES` (160 KB, UTF-8
codepoint-safe) with tail-first recency budgeting: older large tool arguments
and tool outputs are compacted first, earliest entries are omitted with an
explicit count only if compacted history still exceeds the budget, and the most
recent entries plus the trailing prompt are preserved verbatim so head-only CLI
input limits never cut off the live request.

### Finalized-message tolerance

Other Pi extensions may reformat an assistant message in place during
`message_end` or `turn_end`. `SyncedPrefixTracker` stores the SHA-256
fingerprint of the prior prefix (`priorFingerprint`), the full prefix, and
identity metadata (`timestamp`, `provider`, `model`) for the last assistant
message. `syncFinalizedAssistantMessage` updates `lastAssistantFingerprint` for
that matching message so formatting extensions do not force a cold respawn,
while edits to any earlier message or transcript length mismatch still trigger
a full reset.

## Stream emission invariants

`StreamBlockEmitter` guarantees balanced Pi stream events:

- `start` is emitted at most once per turn.
- Empty thinking/text deltas are ignored.
- Switching between `thinking` and `text` closes the active block (`*_end`)
  before opening the next (`*_start`).
- `emitToolCalls` closes any active thinking/text block before emitting
  `toolcall_start`, `toolcall_delta`, and `toolcall_end` triples.
- Stale buffered deltas accumulated while detached between turns are cleared
  before attaching the next turn's emitter.
