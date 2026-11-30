# Changelog

## [Unreleased]

The `crew` umbrella and `/plan` are retired in favour of small composable skills
along a slice-board pipeline (grill-me → to-spec → to-tickets → run-tickets →
review → ship).

### Added

- `design-plan` skill: preview, build, compare, decide loop for visual changes, with an
  offline approval-page generator.
- `to-tickets` skill: cuts a spec into vertical tickets with `Blocked by`,
  `Type: AFK | HITL` and `Modules touched`, written to `docs/plans/<slug>/board/`.
- `run-tickets` skill: one `ticket-builder` per ready ticket in its own worktree,
  the lead reads each diff before anything merges, then `qa`, a fresh-context
  `reviewer` and the `shipper`.
- `ticket-builder` role (replaces `plan-step-builder`): builds test-first and
  reports red/green evidence in a new `Tests:` report field. Never merges, never
  writes status.
- `merger` role: integrates ticket branches in dependency order and is the only
  writer of the board's `Status`, which removes the stranded-merge failure of
  many builders editing one ledger.

### Changed

- `planner` now designs module interfaces, a `CONTEXT.md` vocabulary and
  executable architecture tests, instead of writing a step list.

### Removed

- Skills `crew` and `plan-runner`, the `/plan` command (`extensions/plan-command`),
  and the `grilling-fallback` / `optional-dependencies` references.

## [0.1.0]

First release: foreman-pi's orchestrator mode replaced by pi-native primitives.
There is no mode, no `/foreman` command and no `foreman_delegate` — the workflow
is a skill, delegation is a tool, and worker boundaries are tool lists.

### Added

- **Subagents** (`extensions/subagents/`) — `subagent` spawns a full `pi` process
  in its own herdr pane and returns immediately; the result is steered back into
  the parent as a message. `subagent_message` steers a running child, answers its
  `ask_question`, or resumes a finished one by name. `subagents_list` shows what
  is running. Children get a loadout snapshot (`--no-extensions`, a `--tools`
  allowlist from the agent's `tools:` frontmatter, the composed worker prompt,
  resolved model/thinking) and run with `PI_SUBAGENT_DEPTH` set.
- **Observational memory** (`extensions/observational-memory/`) — tiered
  observers, a ledger, compaction and a consolidator writing `.memory/<session>/`
  (`INDEX.md`, topic files, `JOURNEY.md`). Worker models resolve through
  `FOREMAN_MODEL_OBSERVER` / `FOREMAN_MODEL_CONSOLIDATOR` / the session model
  instead of a hardcoded provider.
- **Guardrails** — `bash-guard` (interactive confirm in the main session,
  hard-block floor in children, `/bash-guard` toggle, `--bash-guard-auto-allow`),
  `model-fallback` (`foreman/hybrid`: one retry of a refused Claude answer on a
  configured fallback model, `/refuseless`), `prompt-snippets` (alt+s menu,
  `/snippets`) and `ask-user-question`.
- **Nine-role roster** (`agents/`) — planner, codebase-auditor, reviewer,
  shipper, plan-step-builder, backend-dev, frontend-dev, qa, qa-bugfix. Tiers and
  thinking levels only; no model ids in agent files.
- **Skills** — `crew` (grill → plan → build → QA → ship by delegating),
  `plan-runner`, `project-memory`, `design-preview`.
- **`/plan <slug>`** — the one workflow command: resolves `docs/plans/<slug>.md`,
  lists what exists when it does not, and dispatches the plan to `plan-runner`.
- **`npm run test:package`** — packs the repo and, in a sandboxed `HOME` +
  `PI_CODING_AGENT_DIR`, runs `pi install`, `pi list`, an RPC `get_commands`, and
  `pi --list-models` against the real install path.
- Docs: `docs/install.md` (updating a local pi instance), `docs/delete-list.md`
  (what was not carried over and why), `docs/model-fallback.md` (the fallback as
  it actually works), `AGENTS.md`.

### Changed

- `model-fallback`'s header comment and docs now describe the real mechanism: the
  virtual model's `route()` picks the model, and `agent_settled` only sends the
  retry message with `triggerTurn: true`. No claim that a settled event reroutes.
- `bash-guard` reads its own flags without the `--` prefix, so
  `--bash-guard-auto-allow` and `--bash-guard-disabled` actually take effect.

### Removed

Orchestrator mode and everything built only for it — see
[`docs/delete-list.md`](./docs/delete-list.md) for the full list with reasons.
