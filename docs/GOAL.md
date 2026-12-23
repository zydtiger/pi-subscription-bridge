# Goal

`@zydtiger/pi-subscription-bridge` bridges local Antigravity (`agy`) and Claude
Code (`claude`) CLI subscriptions into Pi as a thin, pragmatic adapter, so Pi
users can treat Pi as a unified programmable layer for hooks, extensions, tools,
compaction, and session storage across both API and subscription models.

## Success criteria

- Pi discovers and loads the extension with zero build step on Node.js 22.19+.
- Both `antigravity` and `claude-code` providers stream thinking, text, tool
  calls, and single-step context occupancy cleanly through Pi's `streamSimple`
  contract.
- Child CLI subprocesses cannot invoke their own built-in workspace tools; all
  workspace effects flow through Pi's tool loop via the loopback MCP bridge.
- Pi remains the source of truth for transcripts and compaction: warm sessions
  stay synchronized across normal turns and in-place `message_end` formatting,
  and reset cleanly on transcript edits, rewinds, compaction (including
  mid-turn split-turn compaction), aborts, or errors.

## Non-goals

- Reimplementing CLI OAuth login flows or storing provider credentials.
- Replacing Pi's tool definitions, TUI rendering, compaction, or session
  storage.
- Supporting non-subscription API keys (use Pi's built-in API providers).
- Pursuing 1:1 telemetry or feature parity with direct model APIs or native
  CLI harnesses: avoid brittle complexity to reconstruct unavailable per-step
  cache/output breakdowns, hook CLI-internal web tools, or mirror
  harness-exclusive features (native IDE integrations, native multi-agent
  orchestration); use the native CLI directly when those are needed.

## Constraints

- Zero runtime npm dependencies beyond Node.js built-ins and peer `@earendil-works/pi-*`
  packages provided by Pi.
- Erasable TypeScript syntax only so Node.js 22.19+ executes `src/*.ts` directly.
- Self-contained public repository with no external private tooling.
