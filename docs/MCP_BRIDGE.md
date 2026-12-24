# Loopback MCP bridge

`src/mcp-bridge.ts` provides `CoroutineMcpBridge` and `buildSubprocessEnv`.

## Security model

The HTTP server binds exclusively to `127.0.0.1` on an ephemeral port (`listen(0, "127.0.0.1")`)
and validates every incoming request before reading its body:

1. **Host header check**: rejects anything other than `127.0.0.1:<port>` or
   `localhost:<port>` with HTTP `403` and an empty body (prevents DNS rebinding).
2. **Per-session token path**: `start()` generates 24 random bytes (48 hex
   chars) and serves only `/mcp/<token>`. Request paths are compared with
   `crypto.timingSafeEqual`; mismatches return HTTP `404` with an empty body.
3. **Method check**: non-`POST` requests return HTTP `405`.
4. **Socket resilience**: request `error` and `aborted` events mark the request
   aborted and destroy unfinished responses; response `error` events are ignored
   so disconnected clients never crash the host process.

## Supported MCP JSON-RPC methods

- Notifications (`id` absent or `null`): `202 Accepted` with empty body.
- `initialize`: returns MCP protocol version `2024-11-05`, `capabilities: { tools: {} }`,
  and `serverInfo: { name: "pi-core-mcp-bridge", version: "0.1.0" }`.
- `ping` and `server/discover`: returns `{}`.
- `tools/list`: converts Pi's active `Tool[]` into MCP tool definitions while
  preserving full JSON Schema fields (`$defs`, `$ref`, `anyOf`, `required`,
  `additionalProperties`, etc.) and ensuring `type: "object"` and `properties: {}`
  defaults.
- `tools/call`: allocates `mcp_call_<seq>`, suspends the HTTP response inside a
  `SuspendedMcpCall`, enqueues it, and schedules a batch flush.
- Unknown methods: JSON-RPC error `-32601`.

## Tool batch coalescing and FIFO ordering

Parallel tool calls arrive as separate HTTP requests within a few milliseconds.
`CoroutineMcpBridge` coalesces them into one Pi `toolUse` turn:

- **Immediate flush**: when `coalesceMs <= 0` (Antigravity uses `0ms` because
  `agy acp` dispatches MCP `tools/call` strictly sequentially), or when a driver
  knows the exact batch size (Claude reports it via
  `setExpectedToolBatchSize(count)` and flushes as soon as
  `queuedCalls.length >= expectedBatchSize`), the bridge flushes immediately
  without waiting on a timer.
- **Timer fallback**: otherwise a short coalesce timer (`coalesceMs`, default
  `75ms`; `40ms` for Claude) flushes the batch.
- **FIFO delivery**: if `turn_done` arrives while tool calls are still queued
  and no waiter is attached, `deliverOutcome` flushes the tool calls into
  `outcomeQueue` before pushing `turn_done` so calls are never dropped or
  reordered.
- **Error path**: if an `error` outcome arrives, queued tool calls are never
  flushed as `tool_calls`; instead their HTTP responses are resolved with
  `isError: true` and the error is delivered directly.
- **Clean shutdown**: `abortQueuedCalls()` and `close()` wake any pending
  `stepWaiter` with an error outcome, resolve queued HTTP calls with error
  results, and call `closeIdleConnections()` / `closeAllConnections()` so
  keep-alive sockets cannot stall shutdown.

## Subprocess environment scrubbing (`buildSubprocessEnv`)

Child `agy` and `claude` processes inherit `process.env` with two protections:

- Removes parent IDE pane/hook variables (`ORCA_PANE_KEY`, `ORCA_AGENT_PANE`,
  `ORCA_STRUCTURED_SESSION`, `ORCA_AGENT_HOOK_*`) so nested CLIs do not emit
  status hooks into the outer IDE session.
- Sets `REPLY_CHECK_DISABLE=1` and `REPLY_CHECK_MODE=off` so user-configured
  nested stop hooks do not run inside child subprocesses.
