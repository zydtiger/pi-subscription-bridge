# Status

Updated 2026-12-23.

| Area | Current state | Evidence |
| --- | --- | --- |
| Providers (`antigravity`, `claude-code`) | Implemented with warm sessions, live streaming, and native tool routing | `src/index.ts`, `src/agy-acp-driver.ts`, `src/claude-driver.ts` |
| Loopback MCP bridge | Implemented with per-session token auth, Host validation, and batch coalescing | `src/mcp-bridge.ts`, `tests/mcp-bridge.test.ts` |
| Binary discovery and overrides | `PI_AGY_SUB_BIN` / `PI_CLAUDE_SUB_BIN` explicit path, `"off"`/`"0"` disable, `PATH` discovery | `src/index.ts`, `tests/binary-resolution.test.ts` |
| Packaging and CI | Ready for `v0.1.0` with `prek` hooks and GitHub Actions CI | `package.json`, `.pre-commit-config.yaml`, `.github/workflows/ci.yml` |

## Active

- Initial public release (`v0.1.0`) of `@zydtiger/pi-subscription-bridge`.

## Blocked or undecided

- None.
