# Status

Updated 2026-12-24.

| Area | Current state | Evidence |
| --- | --- | --- |
| Providers (`antigravity`, `claude-code`) | Native Pi `Provider` instances with dynamic `refreshModels` discovery, family defaults, warm sessions, mid-turn warm steering, tail-safe context sync budgeting, and native tool routing | `src/index.ts`, `src/model-catalog.ts`, `src/agy-acp-driver.ts`, `src/claude-driver.ts`, `src/transcript-sync.ts` |
| Loopback MCP bridge | Implemented with per-session token auth, Host validation, and batch coalescing | `src/mcp-bridge.ts`, `tests/mcp-bridge.test.ts` |
| Binary discovery and overrides | `PI_AGY_SUB_BIN` / `PI_CLAUDE_SUB_BIN` explicit path, `"off"`/`"0"` disable, `PATH` discovery | `src/index.ts`, `tests/binary-resolution.test.ts` |
| Packaging and CI | Released `v0.2.1` with `prek` hooks and GitHub Actions CI | `package.json`, `.pre-commit-config.yaml`, `.github/workflows/ci.yml` |

## Active

- Maintenance of `@zydtiger/pi-subscription-bridge` (`v0.2.1`).

## Blocked or undecided

- None.
