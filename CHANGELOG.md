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

- Subagent panes show a three-row card instead of the "N tools" line: agent and state,
  the task title, and a plain-language description of the current step ("Reading
  auth/session.ts", "Running npm test", "Waiting for the parent"). The tool list moves
  behind Ctrl+Alt+O. A pane of 8 rows or fewer shows only the card.
- The subagent column no longer stops at three panes: each new subagent splits the tallest
  pane and the column is re-balanced to equal slices, down to three rows each. Tabs are the
  fallback only once the column is full. `PI_SUBAGENT_MAX_VISIBLE` is now an optional cap.
- Focusing a squeezed subagent pane expands it over nearly the whole column (the others
  shrink to stripes); focusing the parent restores the equal list. Built on herdr's
  `pane.focused` events and `pane.resize`, since herdr's own zoom would hide the parent.
- The column opens with the parent keeping 60% of the width. herdr's split ratio is the
  source pane's share, so the old 0.4 had given the column 60%.
- The card title comes from the `subagent` tool's new `title` parameter, else from the
  ticket file's heading, a handoff heading, a brief file the task points to, or the first
  sentence. A child started without one derives it from its first prompt.
- Subagents survive a session replacement (handoff, `/new`, `/reload`): the old session
  detaches instead of closing their panes, and the next session adopts them from
  `~/.pi/agent/subagents-live/` and receives their results. Quitting pi still closes them.
- A subagent result arriving after the session was replaced no longer throws a stale-context
  error; the Subagents widget follows the theme accent instead of a fixed blue.
- guardrails no longer shows the `ctx Nk` status; the context warnings are unchanged.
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
