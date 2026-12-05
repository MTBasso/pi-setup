# Project Memory

## Project

`pi-setup` — a pi package (not an app): foreman-pi's nine-role crew, herdr-backed
ambient subagents, observational memory and config guardrails, ported to pi-native
primitives. Installed globally into `~/.pi/agent/settings.json` and used from inside
other projects, so everything here must stay project-agnostic.

## Stack

- **pi package** — `package.json` declares `pi.extensions` (`./extensions/*/index.ts`),
  `pi.skills`, `pi.changelogPath`, a `files` allowlist and `engines.node >= 22.19.0`.
  Extensions are loaded by pi itself; there is no build step and no bundler.
- **TypeScript, strict** — `tsc --noEmit -p tsconfig.json` (`npm run typecheck`). No
  emit: pi loads the `.ts` sources directly.
- **vitest** — `npm test` (`vitest run`). `vitest.config.ts` scopes `include` to this
  checkout and excludes `.foreman/`, `dist/`, `coverage/`; `.gitignore` does not apply
  to vitest's glob, so anything that generates test files must be excluded explicitly.
- **Peer deps only** — `@earendil-works/pi-{coding-agent,tui,ai,agent-core}` and
  `typebox` are peers (pi provides them at runtime); the sole runtime dependency is
  `shell-quote`. Imports must use `@earendil-works/*`, never `@mariozechner/*`.
- **herdr is the only multiplexer** — subagents run in herdr panes. No tmux support,
  and none planned.
- **Packaging gate** — `npm run test:package` (`scripts/check-package.ts`) packs,
  installs into a sandbox, checks `get_commands` / `--list-models` / agent discovery and
  lints the packed prose. A typo in `pi.extensions` or a file missing from `files`
  passes vitest and fails only here.

## Conventions

- **No model ids in `agents/*.md`.** Agents declare `tier` + `thinking`; ids come from
  `FOREMAN_MODEL_<ROLE>` / `FOREMAN_MODEL_<TIER>` / the session model
  (`lib/model-policy.ts`).
- **`tools:` is the worker boundary.** A worker's tool list becomes its `--tools`
  allowlist. Read-only roles (`planner`, `codebase-auditor`, `reviewer`) get no
  `write`/`edit`; `qa` writes only under `.foreman/`.
- **Locked names.** `FOREMAN_*` env vars, the `foreman/hybrid` virtual model and the
  `FOREMAN_MEMORY.md` convention are fixed — renaming any of them is out of scope.
- **Retired vocabulary stays retired.** No file under `agents/`, `references/`,
  `skills/` or `templates/` may mention `foreman_delegate`, `orchestrator mode`,
  `foreman-status` or `safe_bash`; `lib/roster.test.ts` and `lib/skills.test.ts` fail if
  it reappears, and `test:package` re-lints the packed copies.
- **Children are headless.** Subagents spawn with `--no-extensions` and
  `PI_SUBAGENT_DEPTH` set, so bash-guard runs its hard-block floor and herdr's own pi
  extension is absent — which is why `extensions/subagents/child.ts` reports agent
  state to herdr itself.
- **`.foreman/` is scratch** — gitignored, disposable: worktrees, run evidence, QA
  logs, renders.

## Decisions log

- 2026-11-22 — Ruling: keep parallel waves and repair `## Status` merge conflicts in one rebase pass rather than serializing steps — every step edits that section, so the conflicts are bookkeeping, not real divergence — cost: a few extra merge cycles.
- 2026-11-22 — Ruling: fix `foreman/hybrid`'s empty primary-model default instead of shipping it broken — it threw on every request on this machine, so the package's headline model did not work at all — cost: one commit outside step 16's `Touches`.
- 2026-11-22 — Ruling: scope vitest's `include` to this checkout — `npm test` is the documented gate and 65% of the tests it was running were foreign copies from `.foreman/worktrees` — cost: one config file.
- 2026-11-22 — Ruling: take review minors 1/2/5, defer 3/4 — the reviewer approved without them, and the deferred ones are a doc sentence, an optional auth filter and a stale comment, none behaviour-changing — cost: three small follow-ups.
- 2026-11-22 — Ruling: dropped the `scripts/run-suites.mjs` / `baseline-diff.mjs` references from `references/worker-common.md` — step 15's delete list removes those scripts, so naming them would point at files that no longer exist — cost: the prose describes the behaviour instead of naming files.
- 2026-11-22 — Ruling: coexistence fix went into pi-setup's bash-guard (no-op when FOREMAN_PI_SUBAGENT=1), not into foreman-pi's spawn env — Why: PI_SUBAGENT_DEPTH would subject foreman-pi workers to the headless floor that hard-blocks git commit, the shipper's core deliverable; worker-guard already enforces per-role policy so the deferral loses no protection — Cost if wrong: foreman-pi needs a compensating change and this check becomes redundant.
