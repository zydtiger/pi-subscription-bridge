# Testing and release workflow

## Local test suite

Run typechecking and unit tests together:

```sh
npm run check
```

Individual commands:

- `npm run typecheck`: `tsc --noEmit` with `strict: true` and
  `erasableSyntaxOnly: true`.
- `npm test`: `node --test tests/*.test.ts` (uses Node.js 22.19+ native TypeScript
  type stripping; no transpiler required).

Test files:

- `tests/binary-resolution.test.ts`: `resolveRunnerBinary`, `"off"`/`"0"`
  disable semantics, `PATH` discovery, extension registration, and runtime
  driver env disable behavior.
- `tests/drivers.test.ts`: effort/model mapping, `findOnPath`, ACP permission
  gating, error handling, `disposeSync` sandbox cleanup, warm-session sync
  across `message_end` edits, mid-turn warm steering across single/parallel
  tools and multi-message queues, ephemeral side-call isolation
  (`cacheRetention: "none"` / `disableContinuation`), split-turn compaction +
  concurrent steering recovery, bounded cold-sync prompt replay, multi-block
  Claude deduplication, abort signals, and usage accounting using deterministic
  fake CLI scripts and a `node:module` `registerHooks` mock for
  `@earendil-works/pi-ai`.
- `tests/mcp-bridge.test.ts`: loopback HTTP authentication, JSON Schema
  preservation, batch coalescing, FIFO outcome ordering, abort signals,
  keep-alive shutdown, malformed socket resilience, and error handling.
- `tests/model-catalog.test.ts`: family metadata defaults, `agy`/`claude`
  catalog normalization, `isOfflineEnv`, `isPersistedCatalogFresh`,
  `readPersistedCatalog`, `createSubscriptionProvider` refresh/TTL/persistence
  lifecycle, and fake-subprocess discovery probes.
- `tests/stream-emitter.test.ts`: balanced `thinking_*`, `text_*`, and
  `toolcall_*` event emission.
- `tests/transcript-sync.test.ts`: SHA-256 prefix fingerprinting, tail-safe
  prompt delta budgeting and UTF-8 middle clipping, tool-turn steering
  continuation matching, trailing tool-result matching, and Antigravity host
  context extraction.

## Non-destructive Pi smoke check

When `pi` is installed locally, verify cold-start online discovery from local
CLIs (populates `models-store.json` without starting a chat session):

```sh
pi --no-extensions -e ./src/index.ts --list-models
```

Verify warm-cache offline loading without subprocess discovery (with an empty
`models-store.json`, `--offline` skips subprocess discovery by design):

```sh
pi --no-extensions -e ./src/index.ts --offline --list-models
```

Verify disable flags hide providers even when `agy`/`claude` exist on `PATH`:

```sh
PI_AGY_SUB_BIN=off PI_CLAUDE_SUB_BIN=0 \
  pi --no-extensions -e ./src/index.ts --offline --list-models
```

## CI workflow

`.github/workflows/ci.yml` runs on pull requests, pushes to `main`, and manual
dispatch on `ubuntu-latest` with Node.js 22:

1. `npm ci` (verifies `package-lock.json` matches `package.json`).
2. `prek` commit-stage hooks (`--all-files`, including `actionlint`, docs
   layout, and line-limit checks).
3. `prek` push-stage hooks (`--all-files --hook-stage pre-push`, running
   `npm run check`).
4. Packaged tarball smoke test (`npm pack`, extract to temp directory, verify
   published files and Node ESM import of `src/index.ts`).

## Release procedure

Releases are cut from a clean, remote-synchronized `main` branch after explicit
user authorization:

1. Verify `git status` is clean, `main` matches `origin/main`, and CI passes.
2. Update `version` in `package.json` (and protocol metadata version strings in
   `src/agy-acp-driver.ts` and `src/mcp-bridge.ts` if desired), then refresh
   the lockfile:
   ```sh
   npm install --package-lock-only
   ```
   Commit `package.json` and `package-lock.json` together (for example,
   `chore: release v0.2.0`) and push to `main` once authorized. (Skip this
   preparation commit when `package.json` already holds the target version on
   the initial release.)
3. Confirm the GitHub `refs/tags/v*` tag immutability ruleset is active.
4. Create an annotated tag and push it:
   ```sh
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Publish a GitHub Release titled `vX.Y.Z` with grouped user-visible notes
   (`Added`, `Changed`, `Fixed`, `Deprecated`, `Breaking`).
6. Verify the tag, release page, and installation via `pi install git:github.com/zydtiger/pi-subscription-bridge@vX.Y.Z`.
