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

## Registered providers and models

Providers are registered automatically when their CLI binary is resolved:

| Provider | CLI | Models | Reasoning / effort tiers |
| --- | --- | --- | --- |
| `antigravity` | `agy` | `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-helium` | `low`, `medium`, `high`, `xhigh` |
| `antigravity` | `agy` | `gemini-4-carbon` | `low`, `medium`, `high` |
| `claude-code` | `claude` | `claude-opus-5-5`, `claude-sonnet-5-5` | `low`, `medium`, `high`, `xhigh`, `max` |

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
