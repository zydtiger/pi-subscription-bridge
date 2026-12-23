# Goal

`@zydtiger/pi-subscription-bridge` lets Pi users run models backed by local
Antigravity (`agy`) and Claude Code (`claude`) CLI subscriptions without giving
up Pi's tool implementations, permission model, hooks, or transcript ownership.

## Success criteria

- Pi discovers and loads the extension with zero build step on Node.js 22.19+.
- Both `antigravity` and `claude-code` providers stream thinking, text, tool
  calls, and usage cleanly through Pi's `streamSimple` contract.
- Child CLI subprocesses cannot invoke their own built-in workspace tools; all
  workspace effects flow through Pi's tool loop via the loopback MCP bridge.
- Multi-turn warm sessions stay synchronized across normal turns and in-place
  `message_end` formatting, and reset cleanly on transcript edits, rewinds,
  aborts, or errors.

## Non-goals

- Reimplementing CLI OAuth login flows or storing provider credentials.
- Replacing Pi's tool definitions, TUI rendering, or session storage.
- Supporting non-subscription API keys (use Pi's built-in API providers).

## Constraints

- Zero runtime npm dependencies beyond Node.js built-ins and peer `@earendil-works/pi-*`
  packages provided by Pi.
- Erasable TypeScript syntax only so Node.js 22.19+ executes `src/*.ts` directly.
- Self-contained public repository with no external private tooling.
