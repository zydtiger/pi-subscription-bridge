# pi-subscription-bridge

A [Pi](https://pi.dev) extension that exposes your local **Antigravity** (`agy`)
and **Claude Code** (`claude`) CLI subscriptions as native Pi providers while
keeping all tool execution, permissions, and transcript state inside Pi.

## How it works

Each driver keeps a warm CLI subprocess alive across turns and bridges tool
calls over a loopback HTTP Streamable MCP server:

1. Built-in workspace tools inside the child CLI are disabled or rejected by
   permission policy, while each CLI keeps its native web lookup tools
   (`search_web` in `agy`, `WebSearch`/`WebFetch` in `claude`). Pi's remaining
   active tool catalog is exposed via a per-session localhost MCP endpoint.
2. When the model calls a tool, the bridge suspends the HTTP `tools/call`
   request and yields a native Pi `toolCall` block.
3. Pi executes its own tools and hooks, then passes the `toolResult` messages
   into the next `streamSimple` turn, which resumes the suspended HTTP call.
4. Thinking and text deltas stream live to Pi as balanced block events.

## Install

Requires Node.js 22.19+ and authenticated `agy` and/or `claude` CLIs on your
machine.

```sh
pi install git:github.com/zydtiger/pi-subscription-bridge
```

Run `/reload` in an active Pi session, or load a local checkout directly:

```sh
pi -e ./src/index.ts
```

## Registered providers and dynamic discovery

Providers are registered as native Pi `Provider` instances whenever their CLI
binary resolves:

| Provider | CLI | Model discovery | Effort / thinking tiers |
| --- | --- | --- | --- |
| `antigravity` | `agy` | Dynamic via `agy acp` `session/new` (`availableModels` + `configOptions`) | Derived per model from discovered effort-suffixed variants |
| `claude-code` | `claude` | Dynamic via `claude` stream-JSON `control_request` (`initialize`) | Derived per model from `supportedEffortLevels` (`supportsEffort` / `supportsAdaptiveThinking`) |

- Exact model IDs (e.g., `gemini-4-neon`, `claude-opus-5-5`) are registered
  directly—no versioned model list is hardcoded in the extension.
- Discovered catalogs are persisted in Pi's model store for offline startup and
  re-probed automatically on forced refresh, TTL expiry (6 hours), or binary
  realpath change.
- Because neither CLI protocol reports numeric token limits during discovery,
  `contextWindow` and `maxTokens` use model-family defaults (`gemini-*`:
  1,048,576 / 65,536; modern `claude-*`: 1,000,000 / 128,000; legacy Claude
  3/4.0–4.5: 200,000 / 64,000) and compose with Pi's `~/.pi/agent/models.json`
  `modelOverrides` for per-model overrides.

## Configuration

Binary discovery is controlled by two optional environment variables:

| Variable | Behavior |
| --- | --- |
| `PI_AGY_SUB_BIN` | Explicit path to `agy`; `"off"` or `"0"` (case-insensitive) disables the `antigravity` provider even if `agy` is on `PATH`; unset or empty auto-discovers `agy` on `PATH`. |
| `PI_CLAUDE_SUB_BIN` | Explicit path to `claude`; `"off"` or `"0"` (case-insensitive) disables the `claude-code` provider even if `claude` is on `PATH`; unset or empty auto-discovers `claude` on `PATH`. |

## Development

Requires Node.js 22.19+ and [`prek`](https://github.com/j178/prek):

```sh
npm ci
npm run check
prek install
prek run --all-files
prek run --all-files --hook-stage pre-push
```

See [docs/README.md](docs/README.md) for architecture, protocol details, MCP
bridge internals, and release procedures.

## License

[MIT](LICENSE)
