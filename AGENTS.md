# Project contract

This public repository (`github.com/zydtiger/pi-subscription-bridge`) owns the
`@zydtiger/pi-subscription-bridge` Pi extension. Keep all files, docs, tests,
and CI self-contained: never embed personal paths, hostnames, credentials, or
references to private repositories or external skills.

## Documentation

Read [docs/STATUS.md](docs/STATUS.md) before starting work.
[docs/README.md](docs/README.md) maps each topic to its owning document; read
only what the task needs:

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing driver
  lifecycle, transcript synchronization, or provider registration.
- Read [docs/PROTOCOLS.md](docs/PROTOCOLS.md) before changing Antigravity ACP
  or Claude stream-JSON wire handling, model IDs, or effort mapping.
- Read [docs/MCP_BRIDGE.md](docs/MCP_BRIDGE.md) before changing the loopback
  MCP server, authentication, batch coalescing, or subprocess env scrubbing.
- Read [docs/TESTING_AND_RELEASE.md](docs/TESTING_AND_RELEASE.md) before
  changing test harnesses, CI, or preparing a release.

Documentation rules:

- `docs/GOAL.md` owns scope; `docs/STATUS.md` owns current state (overwrite
  rows; do not append history); GitHub Issues own future work.
- Add Markdown only in slots declared in `docs/README.md` (enforced by
  `docs-layout`). Do not commit task summaries, handoffs, or audit reports.
- State each fact once, in the present tense, and link instead of copying.
- Update the owning document in the same change that alters its subject.

## Layout and toolchain

- `src/`: runtime TypeScript modules (erasable syntax only; Node 22.19+ executes
  `.ts` directly without a build step).
- `tests/`: `node:test` unit and fake-subprocess integration tests.
- Runtime: Node.js 22.19+. Dependencies are pinned in `package-lock.json`.
- Hooks: `.pre-commit-config.yaml` is the single definition of local and CI
  checks. Install `prek` (`>= 0.4.14`) per machine and run `prek install` per
  checkout. CI pins `node-version` and `prek-version` as workflow inputs; those
  inputs are updated manually rather than by Dependabot.

## Validation

- Local full check: `npm run check` (`tsc --noEmit && node --test tests/*.test.ts`).
- Hook gates (also run by CI):
  - `prek run --all-files` (`pre-commit` stage: hygiene, JSON/YAML, docs layout
    and line limits, `actionlint`)
  - `prek run --all-files --hook-stage pre-push` (`pre-push` stage: `npm run check`)
- Before committing, rely on installed `pre-commit` and `commit-msg` hooks.
  Before handoff without committing, run `npm run check` and targeted `prek`
  checks for modified files.

## Git workflow and approvals

- Base branch: `main`. Publication target: public GitHub
  (`github:zydtiger/pi-subscription-bridge.git`).
- Small isolated edits may stay on `main` only when explicitly authorized;
  substantial or reviewable changes use a semantic branch
  (`<prefix>/<lowercase-hyphenated-topic>`) and pull request.
- Commit subjects: `<prefix>: <imperative summary>` or
  `<prefix>(<scope>): <imperative summary>` with no trailing period. Allowed
  prefixes: `feat`, `fix`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`,
  `revert`. No AI attribution trailers or signatures (enforced by `commit-msg`).
- Never commit, push, merge, tag, or publish a release without explicit user
  authorization for that operation. Preserve unrelated working-tree edits.

## Release policy

- Versioning follows SemVer with `vX.Y.Z` annotated tags and GitHub Releases as
  the single version history (no `CHANGELOG.md`).
- Public surfaces governing bumps: registered provider/model IDs, environment
  variables (`PI_AGY_SUB_BIN`, `PI_CLAUDE_SUB_BIN`), package entry point
  (`pi.extensions`), and exported helper functions in `src/index.ts`.
- Pre-`1.0.0`: breaking changes to a public surface bump minor (`0.X.0`);
  compatible features and fixes bump patch (`0.Y.Z`). Never bump to `1.0.0`
  without explicit user confirmation.
- Version source of truth: `package.json` (`version` without `v`). When bumping,
  run `npm install --package-lock-only` and commit `package.json` and
  `package-lock.json` together in a dedicated release-preparation commit.
- Release tags (`refs/tags/v*`) are immutable and protected by an active GitHub
  tag ruleset (`deletion`, `non_fast_forward`, `update`) with no bypass. Never
  move, replace, or delete a published tag.
