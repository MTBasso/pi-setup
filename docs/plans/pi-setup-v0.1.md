# Implementation Plan: pi-setup v0.1

## Overview
Create a new pi package, `pi-setup` (`~/Code/pi-setup`, GitHub `MTBasso/pi-setup` created at ship time), that
replaces foreman-pi's orchestrator *mode* with pi-native primitives: ambient async subagents running in herdr
panes, observational memory, and three pi-config guardrail extensions — carrying over foreman-pi's nine-role
roster, tier indirection and `foreman/hybrid` refusal-fallback routing. v0.1 is the "core three" ports plus the
role/skill salvage; everything else (pi-dictate, browser, web-search/fetch, analyze-sessions, custom-header) is
out of scope and gets built on this setup later.

## Architecture changes
All paths below are relative to the new repo `~/Code/pi-setup` unless they name a source repo.

- **`package.json`** — pi package manifest: `pi.extensions` glob over `./extensions/*/index.ts`,
  `pi.skills: ["./skills"]`, `pi.changelogPath`, `files` allowlist, `engines.node >= 22.19.0`, peer deps
  `@earendil-works/pi-{coding-agent,tui,ai,agent-core}` + `typebox` (mirrors foreman-pi's manifest).
- **`lib/agents.ts`** (new, ported from `foreman-pi/lib/agents.ts`) — agent discovery from
  `<agentDir>/agents`, nearest project `.pi/agents`, and the package's bundled `agents/`; frontmatter
  `name/description/tools/model/tier/thinking`. Drops foreman-pi's i18n; the `{{PACKAGE_ROOT}}` substitution
  used to compose worker prompts stays.
- **`lib/model-policy.ts`** (new, ported from `foreman-pi/lib/model-policy.ts`) — tier→model resolution through
  `FOREMAN_MODEL_<ROLE>` / `FOREMAN_MODEL_<TIER>` / `FOREMAN_THINKING_<ROLE>`; no model ids in agent files,
  because the user runs `foreman/hybrid`, Anthropic and local llama.cpp (default model today is a local
  Qwen3.5-9B GGUF).
- **`extensions/model-fallback/index.ts`** (new, ported from `foreman-pi/extensions/model-fallback/index.ts`) —
  virtual `foreman/hybrid` via `pi.registerVirtualModel`, refusal heuristic (≤600 chars + EN/PT opener
  regexes), `agent_end`/`agent_settled` retry, `/refuseless` command. Fixes the doc drift the audit found
  (comments claiming GPT/[OI], wrong model id in AGENTS.md).
- **`extensions/subagents/{index,herdr,session,child,status}.ts`** (new, ported from
  `/tmp/pi-research/pi-interactive-subagents/pi-extension/subagents/*`) — tmux surface replaced by a herdr
  backend; `activity.ts` scraping and the 513-line `status.ts` collapse onto herdr's native agent state;
  `tools/safe-bash.ts` is dropped in favour of pi-config's bash-guard back-loaded into children.
- **`extensions/observational-memory/**`** (vendored from `/tmp/pi-research/pi-observational-memory/{src,agent}`)
  — tiered observers → ledger → compaction → consolidator; its `Config.models` defaults are made
  provider-agnostic instead of `openrouter`/`z-ai/glm-5.3`.
- **`extensions/{bash-guard,prompt-snippets,ask-user-question}`** (ported from
  `/tmp/pi-research/pi-config/extensions/`) — import scope `@mariozechner/*`→`@earendil-works/*`,
  `@sinclair/typebox`→`typebox`.
- **`skills/{crew,plan-runner,project-memory,design-preview}/SKILL.md`** — `crew` is a rewrite of
  `foreman-pi/skills/foreman/SKILL.md` with every `foreman_delegate` call replaced by the `subagent` tool and
  all orchestrator-mode sections deleted; `plan-runner` keeps `disable-model-invocation: true` but loses the
  `/plan-runner` slash command, entering instead through the new `/plan <slug>` command.
- **`extensions/plan-command/index.ts`** (new) — the only slash command in the workflow: validates
  `docs/plans/<slug>.md` and dispatches it with
  `pi.sendUserMessage("/skill:plan-runner <path>", { expandPromptTemplates: true })`.
- **`agents/*.md`** (9, copied from `foreman-pi/agents/`) — same roles/tiers; `tools:` lists become the
  enforcement mechanism that worker-guard's policy used to provide (planner/auditor/reviewer read-only, qa
  writes only `.foreman/`, shipper gets bash, dev roles read/write/edit/bash).
- **`references/worker-common.md`** (rewritten) — shared worker discipline and report contract, with
  `foreman_delegate`→`subagent` and the "guard will block you" prose replaced by the tool whitelist.
- **`templates/{handoff-prompt,handoff-summary,review-handoff-prompt,release-handoff-prompt}.md`** (copied,
  lightly edited) — handoff shapes the `crew` skill fills in.
- **`scripts/check-package.ts`** (adapted from `foreman-pi/scripts/check-package.ts`) — sandboxed
  `npm pack` → `pi install` → RPC `get_commands` → `pi --list-models` install check; this is both the packaging
  test and the executable form of `docs/install.md`.
- **`docs/install.md`** (new) — how to update the local pi instance: add the package to
  `~/.pi/agent/settings.json`, `pi update`, `/reload`, and the load check.
- **`docs/delete-list.md`** (new) — what foreman-pi machinery is deliberately *not* carried over and why.

## Prerequisite: bootstrap the target repo and re-anchor the build

**Not a worker step — do this before dispatching step 1.** The user (not a delegate) runs
`mkdir -p ~/Code/pi-setup && git -C ~/Code/pi-setup init -b main`, copies this plan to
`~/Code/pi-setup/docs/plans/pi-setup-v0.1.md`, and the remaining steps run in a foreman / `/plan` session whose
workdir **is** `~/Code/pi-setup`.

Why: `extensions/worker-guard/policy.ts:pathProblem` (default role branch) denies any write whose real path is
outside `ctx.root`, and `makeCtx` sets `root = worker cwd`; there is no override env var. Every step below writes
into the new repo, so an unanchored run fails closed on its first edit.

Done when: `git -C ~/Code/pi-setup rev-parse --show-toplevel` prints `~/Code/pi-setup` and
`ls ~/Code/pi-setup/docs/plans` shows this file.

## Steps

1. **Scaffold the package** (Touches: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `LICENSE`, `README.md`, `CHANGELOG.md`)
   - Action: create the manifest (`name: pi-setup`, `version: 0.1.0`, `type: module`, `pi` manifest, `files`
     allowlist that excludes `**/*.test.ts`, `test/`, `node_modules`), strict `tsconfig.json`
     (`target ES2022`, `module Node16`, `noEmit`, `types: ["node"]`), vitest config (`include: ["**/*.test.ts"]`,
     `passWithNoTests: true`), and scripts `typecheck`/`test`/`test:package`. Add deps:
     `@earendil-works/pi-coding-agent@^1.6.0` (+ peer `pi-ai`, `pi-tui`, `pi-agent-core`, `typebox`),
     dev `typescript`, `tsx`, `vitest`, `@types/node`, `shell-quote`.
   - Why: every later step's `Checks` runs `npm test` / `npm run typecheck`; the `pi` manifest is what makes the
     repo installable as a package at all.
   - Dependencies: requires the prerequisite
   - Risk: low
   - Checks: `npm install`, `npm run typecheck`, `npm test`
   - Renders: no

2. **Shared agent discovery and model tiers** (Touches: `lib/agents.ts`, `lib/model-policy.ts`, `lib/agents.test.ts`, `lib/model-policy.test.ts`)
   - Action: port `foreman-pi/lib/agents.ts` (drop `lib/i18n` imports; keep package/user/project precedence,
     `parseToolList` accepting both `tools: a, b` and `tools: [a, b]`, invalid tier/thinking → `notes` instead of
     throw) and `lib/model-policy.ts` verbatim. Tests: bundled roster is discovered from the package dir, a
     project agent overrides a bundled one of the same name, invalid frontmatter is skipped not fatal, and the
     resolution order `FOREMAN_MODEL_<ROLE>` > `model` > `FOREMAN_MODEL_<TIER>` > session model.
   - Why: the roster's `tools:`/`tier:` frontmatter is the replacement for worker-guard's policy and the
     "no model ids in agent files" rule the brief locks in.
   - Dependencies: requires step 1
   - Risk: medium (discovery paths are the seam every spawn depends on)
   - Checks: `npm run typecheck`, `npm test -- lib/agents.test.ts lib/model-policy.test.ts`
   - Renders: no

3. **Port model-fallback and fix its documentation drift** (Touches: `extensions/model-fallback/index.ts`, `extensions/model-fallback/index.test.ts`, `docs/model-fallback.md`)
   - Action: copy the extension, keep `foreman/hybrid`, the EN/PT refusal openers, `MAX_REFUSAL_LENGTH = 600`,
     `FOREMAN_PRIMARY_MODEL`/`FOREMAN_FALLBACK_MODEL` env overrides and the `.env` loader (path becomes the new
     package root). Rewrite the header comment and `docs/model-fallback.md` to describe what the code does — no
     "[OI]/GPT" claims, no claim that `agent_settled` itself reroutes (it only sends the retry message with
     `triggerTurn: true`; routing happens in `route()` on the next turn), and state plainly that a missing
     `REFUSELESS_API_KEY` means no fallback, only a notice. Tests (fake `ExtensionAPI` + fake `modelRegistry`,
     same style as `foreman-pi/extensions/model-fallback/smoke-test.ts`): refusal text routes to the fallback,
     a >600-char answer containing "I can't" does not, a fallback answer cannot loop, missing credential keeps
     the primary and sends the notice.
   - Why: the auditor found the extension works but its own comments and README/AGENTS.md describe a different
     mechanism and model; porting the drift would bake it into a fresh repo.
   - Dependencies: requires step 1
   - Risk: low
   - Checks: `npm test -- extensions/model-fallback/index.test.ts`, `npm run typecheck`
   - Renders: no

4. **Carry over the role roster, worker discipline and handoff templates** (Touches: `agents/*.md`, `references/worker-common.md`, `templates/*.md`, `lib/roster.test.ts`)
   - Action: copy the nine role files, keeping `tier`/`thinking` and rewriting `tools:` to real pi tool names
     (`read`, `grep`, `find`, `ls`, `bash`, `write`, `edit`) — no `safe_bash`; `planner`/`codebase-auditor`/
     `reviewer` read-only, `qa`/`qa-bugfix` write only under `.foreman/`, `shipper` gets `bash`. Rewrite
     `references/worker-common.md`: `subagent` instead of `foreman_delegate`, the report contract block stays,
     the "the guard will deny writes outside the repo" paragraph becomes "your `tools:` list is your boundary".
     Copy the four templates, replacing "foreman session"/"orchestrator mode" wording. Test: every `agents/*.md`
     parses with a valid tier/thinking, every `tools:` entry is a known tool name, and no file in `agents/`,
     `references/` or `templates/` contains `foreman_delegate`, `orchestrator mode` or `safe_bash`.
   - Why: this is the "carry-over of foreman-pi's role/skill design" half of the brief; the drift test stops the
     retired mode's vocabulary leaking back in.
   - Dependencies: requires step 2
   - Risk: low
   - Checks: `npm test -- lib/roster.test.ts`
   - Renders: no

5. **herdr surface backend** (Touches: `extensions/subagents/herdr.ts`, `extensions/subagents/herdr.test.ts`)
   - Action: implement the exact module contract `pi-interactive-subagents/pi-extension/subagents/tmux.ts`
     exports, so `index.ts` needs only an import swap: `isMuxAvailable` (true only when `HERDR_ENV=1` and
     `HERDR_PANE_ID` set and the binary resolves), `muxSetupHint`, `createSurface`/`createSurfaceSplit`
     (`herdr pane split <id|--current> --direction right|down --ratio F --no-focus --cwd P`, pane id parsed from
     `.result.pane.pane_id`), `sendCommand` (`pane send-text` + `pane send-keys Enter`), `sendLongCommand` (script
     file + `pane run`), `readScreen`/`readScreenAsync` (`pane read <id> --lines N --format text`),
     `closeSurface` (`pane close`), `shellEscape`, and `pollForExit`. `pollForExit` keeps the `.exit` sidecar and
     sentinel paths but replaces screen scraping with `pane wait-output --regex` where possible and
     `pane list`/`agent get --state` for liveness; when herdr reports the pane's agent `idle` after a clean
     `agent_settled`, that is a completion signal, not a crash.
   - Why: this is the single highest seam in the whole port — one file isolates every multiplexer call, so the
     port is testable without herdr running and `index.ts` stays almost untouched.
   - Dependencies: requires step 1
   - Risk: high (herdr's JSON shapes and exit semantics are the least-proven part; see Risks)
   - Checks: `npm test -- extensions/subagents/herdr.test.ts` (injected runner asserts argv for split/send/
     read/close, parses `{"result":{"pane":{"pane_id":"…"}}}`, returns `undefined` on garbage JSON, and never
     throws when herdr is absent)
   - Renders: no

6. **Port the subagent tools (spawn, resume, list)** (Touches: `extensions/subagents/index.ts`, `extensions/subagents/session.ts`, `extensions/subagents/index.test.ts`)
   - Action: port `index.ts` with the tmux import swapped for `./herdr.ts`; keep `subagent` (async, returns
     immediately), `subagents_list`, `subagent_message` (steer running / resume finished by unique name), the
     loadout snapshot (`applySandboxToParts`: `--no-extensions` + `--tools <allowlist>` + one `-e` per
     tool-backing extension + `--system-prompt`/`--append-system-prompt` + `--model`), the name→session registry
     under `artifacts/`, and spawn-depth restriction via `subagent_agents`. Delete: the `cli === "claude"` branch
     and `plugin/hooks`, `activity.ts` wiring, `tools/safe-bash.ts`, the tmux layout rebalancing. Add
     `PI_SUBAGENT_DEPTH=<parent+1>` to the child env on both spawn and resume — pi-config's bash-guard branches
     on that variable (`extensions/bash-guard/index.ts:357`) and would otherwise stay in interactive mode inside
     a headless child. Model selection comes from `lib/model-policy.ts`, not from a model id in the agent file.
   - Why: this is the delegation primitive the whole workflow rests on; the flags are already verified against
     pi 1.6.0 (`--no-extensions`, `--tools`, `--system-prompt`, `--append-system-prompt`, `--model`,
     `--thinking`, `-e`, `-n`, `--session`).
   - Dependencies: requires steps 2 and 5
   - Risk: high (2.5k lines of ported logic; resume + sandbox replay is where drift hides)
   - Checks: `npm test -- extensions/subagents/index.test.ts` (fake pi API + injected herdr runner: spawn writes
     a loadout snapshot and a `--tools` allowlist matching the agent's `tools:`, `subagent_message` on a finished
     name rebuilds the same argv, `subagents_list` shows only permitted agents under `PI_SUBAGENT_ALLOWED`,
     refusal to spawn an unknown agent is a tool error not a crash), `npm run typecheck`
   - Renders: no

7. **Child-side extension: ask_question, identity, herdr state** (Touches: `extensions/subagents/child.ts`, `extensions/subagents/child.test.ts`)
   - Action: port `subagent-done.ts` as `child.ts`: `ask_question` writes `${sessionFile}.ask` and parks the
     session (auto-exit suppressed for that turn), identity/tools widget, `agent_end` auto-exit rules, and — new —
     report lifecycle to herdr with `herdr pane report-agent <pane> --source pi-setup --agent <name> --state
     working|blocked|idle` on `agent_start` / `ask_question` / `agent_settled`, guarded by `HERDR_ENV=1`. The
     report is needed because children spawn with `--no-extensions`, which disables herdr's own
     `~/.pi/agent/extensions/herdr-agent-state.ts` integration.
   - Why: `ask_question` is what makes subagents interactive (the parent answers with `subagent_message`), and
     the explicit `report-agent` is what lets the parent's widget show real state instead of scraped screens.
   - Dependencies: requires step 6
   - Risk: medium
   - Checks: `npm test -- extensions/subagents/child.test.ts` (ask file written and deleted once delivered,
     auto-exit suppressed while waiting, no herdr call when `HERDR_ENV` unset, exact argv when set)
   - Renders: yes — capture the child widget + reported state with `herdr pane read <pane> --lines 40 --format text`
     into `.foreman/`, or report `unrendered` with the widget snapshot test as evidence

8. **Minimal status widget** (Touches: `extensions/subagents/status.ts`, `extensions/subagents/status.test.ts`)
   - Action: replace the 513-line scraped `status.ts` with a small renderer over the in-memory registry (name,
     agent, elapsed, state, last tool) refreshed on spawn/steer/exit, plus one `pane list` refresh on a timer for
     state only. Pure `renderStatus(entries): string[]` so it is snapshot-testable; wire it into `index.ts` with a
     toggle key.
   - Why: the brief says the hand-rolled widget "should largely collapse" — herdr already knows identity and
     state; only the aggregate line is ours to draw.
   - Dependencies: requires step 6
   - Risk: low
   - Checks: `npm test -- extensions/subagents/status.test.ts` (snapshot for 0/1/3 running, a `waiting` entry,
     a finished entry, and width truncation)
   - Renders: yes — `herdr pane read` of the live TUI with two running subagents, saved under `.foreman/`

9. **Lifecycle integration harness with a fake herdr** (Touches: `test/fake-herdr.mjs`, `extensions/subagents/lifecycle.test.ts`, `test/README.md`)
   - Action: a node script that emulates the herdr CLI subset (`pane split|run|send-text|send-keys|read|
     wait-output|close|rename|list`, `agent get`) with JSON on stdout and a `--record <file>` flag writing every
     invocation; tests drive spawn → pane run → sentinel → result steered into the parent, an `ask_question` →
     `subagent_message` reply round trip, and close/abort. `HERDR_BIN_PATH` points at the fake.
   - Why: CI and this machine both lack a herdr pane, and every spawn path is otherwise only exercised live;
     this is the seam that makes the port verifiable.
   - Dependencies: requires steps 5–8
   - Risk: medium (the fake can drift from real herdr)
   - Checks: `npm test -- extensions/subagents/lifecycle.test.ts`; `docs/` note that the fake mirrors the CLI
     surface recorded in this plan
   - Renders: no

10. **`crew` skill: the workflow without the mode** (Touches: `skills/crew/SKILL.md`, `skills/project-memory/SKILL.md`, `skills/design-preview/SKILL.md`, `references/code-review-discipline.md`, `references/architecture-audit.md`, `references/grilling-fallback.md`, `references/optional-dependencies.md`, `references/using-worktrees.md`, `lib/skills.test.ts`)
    - Action: rewrite `foreman-pi/skills/foreman/SKILL.md` as `crew`: description names the trigger ("build or fix
     something end-to-end: grill → plan → build → QA → ship by delegating to the agent roster"), no slash
     command, no orchestrator mode, no session-reminder dependency (the skill does its own short orientation with
     `read`/`grep`/`ls`). Replace every `foreman_delegate` call with `subagent({ agent, name, task })`, every
     "end your turn and wait for the notification" loop with "the result is steered back as a message", and keep
     the `[PENDING]`/`[DONE]` status lines, the overlap check, the reviewer-before-shipper rule and the rulings
     discipline. Copy the reference files, dropping `orchestrator-mode.md`, `guardrail-troubleshooting.md`,
     `worker-guard.md`, `foreman-delegation.md` and `diagnosing-a-run.md`; rename `foreman-audit.md` →
     `architecture-audit.md`. Copy `project-memory` and `design-preview` unchanged. Test: every `skills/*/SKILL.md`
     has `name` + `description` frontmatter, `crew` is model-invocable (no `disable-model-invocation`), and no
     skill or reference mentions `foreman_delegate`, `orchestrator mode`, `/foreman`, `foreman-status`.
    - Why: this is the piece the user actually types; the mode's vocabulary must not survive into it.
    - Dependencies: requires step 6 (the skill's tool calls must exist)
    - Risk: medium (a rewritten workflow skill is prompt code: it can be internally consistent and still mislead)
    - Checks: `npm test -- lib/skills.test.ts`; manual read-through against `foreman-pi/skills/foreman/SKILL.md`
    - Renders: no

11. **`/plan <slug>` command and plan-runner skill** (Touches: `extensions/plan-command/index.ts`, `extensions/plan-command/index.test.ts`, `skills/plan-runner/SKILL.md`)
    - Action: register the one command: resolve `docs/plans/<slug>.md` (accepting `slug` or `docs/plans/<slug>.md`),
     warn and list available plans when missing, otherwise
     `pi.sendUserMessage(`/skill:plan-runner ${absPath}`, { expandPromptTemplates: true })`. Rewrite
     `skills/plan-runner/SKILL.md` for the ambient model: keep `disable-model-invocation: true`, replace
     `foreman_delegate` with `subagent`, drop `plan_step`/`plan_slug`/`workdir` handoff metadata, keep the
     `## Status` bookkeeping in the plan file and the per-step dispatch discipline.
    - Why: the grill settled on exactly one command, and it earns its existence by taking an argument.
    - Dependencies: requires steps 6 and 10
    - Risk: medium (`/skill:` expansion through `sendUserMessage` is the one unverified API behaviour here — see Risks)
    - Checks: `npm test -- extensions/plan-command/index.test.ts` (missing slug → notice, no send; valid slug →
     one `sendUserMessage` with the absolute path and `expandPromptTemplates: true`; traversal `../` rejected)
    - Renders: no

12. **Port observational-memory** (Touches: `extensions/observational-memory/**`, `extensions/observational-memory/config.ts`, `extensions/observational-memory/*.test.ts`)
    - Action: vendor `src/` and `agent/` from `/tmp/pi-research/pi-observational-memory`, keeping the `.memory/`
     layout, ledger, hooks and `/om`, `/om:compact`, `/om:consolidate`, `/om:status` commands. Bump the peer deps
     to 1.6.0 (the source already targets `@earendil-works/*` at 0.74). Replace the `openrouter` / `z-ai/glm-5.3`
     defaults in `config.ts` with resolution through `lib/model-policy.ts` semantics (`FOREMAN_MODEL_OBSERVER`,
     `FOREMAN_MODEL_CONSOLIDATOR`, else the session model) so it works on `foreman/hybrid`, Anthropic or the
     local llama.cpp model. Keep the 14 vitest files as-is and add one config test for the new defaults.
    - Why: this is the memory half of the core three, and the hardcoded provider is the one thing that would not
     work on this machine's setup.
    - Dependencies: requires steps 1 and 2
    - Risk: medium (subprocess workers spawn `pi` with `--no-extensions --no-skills --no-prompt-templates
     --no-context-files --no-builtin-tools --model --thinking -e -n -p`; all verified present in 1.6.0)
    - Checks: `npm test -- extensions/observational-memory`, `npm run typecheck`
    - Renders: yes — `/om:status` output plus the status widget line captured with `herdr pane read` into `.foreman/`

13. **Port bash-guard** (Touches: `extensions/bash-guard/index.ts`, `extensions/bash-guard/index.test.ts`)
    - Action: copy pi-config's 550-line extension; swap `@mariozechner/*`→`@earendil-works/*`,
     `@sinclair/typebox`→`typebox`, keep `shell-quote` as a dependency, keep the `/bash-guard` toggle and the
     `--bash-guard-auto-allow` flag. Confirm the `PI_SUBAGENT_DEPTH` branch (already in the source) is reached:
     step 6 sets that variable, so a child gets the hard-block floor and no prompt. Keep behaviour as-is (the grill
     chose fidelity over trimming); list the tuning candidates in `docs/delete-list.md` instead of changing them.
    - Why: it is the only guardrail that survives the mode, and children need a headless hard-block floor because
     `--no-extensions` removed foreman's worker-guard.
    - Dependencies: requires steps 1 and 6 (for the depth variable)
    - Risk: low
    - Checks: `npm test -- extensions/bash-guard/index.test.ts` (each hard-block pattern blocks with depth ≥1,
     a benign command passes, the interactive path is skipped without UI, the abort-recently cache blocks the
     retry)
    - Renders: yes — the interactive confirm dialog captured with `herdr pane read` into `.foreman/`

14. **Port prompt-snippets and ask-user-question** (Touches: `extensions/prompt-snippets/index.ts`, `extensions/prompt-snippets/snippets/*.md`, `extensions/prompt-snippets/index.test.ts`, `extensions/ask-user-question.ts`, `extensions/ask-user-question.test.ts`)
    - Action: copy both; prompt-snippets already imports `@earendil-works/*` at the right version, so only its
     snippet set needs a decision — keep `ask-questions`, `delegate-exploration`, `diagnose-report`,
     `session-kickoff`, `verify-not-assume`, and rewrite `orchestrator-mode.md` as `delegate-work.md` (prepend,
     "outsource mechanical work to subagents; keep your own context lean") so no snippet names the retired mode.
     ask-user-question needs `@sinclair/typebox`→`typebox` and the `@mariozechner/pi-tui`→`@earendil-works/pi-tui`
     swap. Tests: snippet frontmatter parse + prepend/append ordering + reset-after-send; question payload
     construction and the shared UI lock (pure parts only).
    - Why: these are the two remaining pi-config pieces the brief names, and both are small once the imports move.
    - Dependencies: requires step 1
    - Risk: low
    - Checks: `npm test -- extensions/prompt-snippets extensions/ask-user-question.test.ts`
    - Renders: yes — the alt+s snippet menu and one question popup captured with `herdr pane read` into `.foreman/`

15. **Package check, install docs, README and delete list** (Touches: `scripts/check-package.ts`, `docs/install.md`, `docs/delete-list.md`, `README.md`, `AGENTS.md`, `CHANGELOG.md`)
    - Action: adapt `foreman-pi/scripts/check-package.ts` with this repo's `EXPECTED_*` lists (extensions:
     `ask-user-question`, `bash-guard`, `model-fallback`, `observational-memory`, `plan-command`,
     `prompt-snippets`, `subagents`; skills: `crew`, `design-preview`, `plan-runner`, `project-memory`; commands:
     `plan`, `refuseless`, `om*`, `bash-guard`; agents: the nine roles) and keep its sandboxed
     `npm pack` → `pi install` → RPC `get_commands` → `pi --list-models` (asserts `foreman hybrid`) flow.
     Write `docs/install.md` as the "teach me to update my pi instance locally" deliverable: add
     `https://github.com/MTBasso/pi-setup` to `settings.json` packages, `pi update`, `/reload`, then the load
     check `cd /tmp/pi-verify && timeout 20 pi --no-session --print --verbose "hi" 2>&1 | grep -iE "error|failed to load"`,
     plus how to run `npm run test:package` against a packed tarball. Write `README.md` (what it is, the three
     ports, the roster, the one command) and `AGENTS.md` describing the *actual* fallback mechanism (the drift the
     audit found, not repeated). `docs/delete-list.md` lists orchestrator-guardrail, foreman-mode, coordination,
     worker-guard, session-reminder, context-filter, `lib/{mode,i18n,spawn,workers,usage,retry,backoff,activity,plan-steps,plan-preflight,verify-checks,resume-state,trace-report}.ts`,
     `scripts/{herdr-tail,trace-report,run-suites}.mjs`, `README.pt-BR.md`, `skills/foreman`, interactive-subagents'
     `tmux.ts`/`activity.ts`/`status.ts`/`plugin/`/`safe-bash.ts` and the claude-CLI path, and pi-config's
     browser/web-search/web-fetch/custom-header/interactive-subagents/observational-memory copies — each with the
     one-line reason.
    - Why: the install path is an explicit deliverable ("create a PR, teach me to update our pi instance locally"),
     and the delete list is what proves the mode is actually retired rather than merely unused.
    - Dependencies: requires steps 3–14
    - Risk: medium (`pi install <dir>` + RPC in a sandbox is the only check that the manifest is right)
    - Checks: `npm run test:package`, `npm test`
    - Renders: no

16. **Final gate: full suite, live load check, review, ship** (Touches: `package.json`, `CHANGELOG.md`)
    - Action: run the whole suite plus `npm run test:package`; run the load check from step 15 against a real
     installed copy; confirm `pi --list-models` still lists `foreman hybrid` and that `foreman-pi` and `pi-setup`
     loaded together do not double-register it in a way that breaks routing (the grill's Q5: both stay installed);
     bump `CHANGELOG.md` to 0.1.0; hand to `reviewer`, then `shipper` for commits, `gh repo create MTBasso/pi-setup`
     (needs the user's explicit consent at that moment), push and the initial PR.
    - Why: the repo is created at ship time, not during the build, and the guardrails only count if they load.
    - Dependencies: requires step 15
    - Risk: medium
    - Checks: `npm test`, `npm run test:package`, the load-check grep, `git status --short`
    - Renders: no

## Testing strategy
- One runner: `vitest` (`npm test`), with `npm run typecheck` and `npm run test:package` alongside. Ported
  `node:test`/tsx smoke tests become `*.test.ts` files; behaviour and assertions are kept, only the harness changes.
- Seams, highest first: (1) the herdr surface module — every multiplexer call goes through `herdr.ts`, so a fake
  runner and `test/fake-herdr.mjs` cover spawn/resume/ask/close without herdr; (2) `lib/agents.ts` +
  `lib/model-policy.ts` are pure and cover roster/tier resolution; (3) `scripts/check-package.ts` is the only test
  that proves the manifest, install and command surface together.
- Every ported extension keeps at least one negative test (no herdr, no credential, no UI, unknown agent, missing
  plan) — the failure paths are what the old mode used to handle.
- Drift lint: no file under `agents/`, `skills/`, `references/` or `templates/` may mention `foreman_delegate`,
  `orchestrator mode`, `foreman-status` or `safe_bash`; `README.md`/`AGENTS.md` must not describe a GPT fallback.
- Before reporting done: `npm test`, `npm run typecheck`, `npm run test:package`, the load check, and
  `git diff --stat` scope review.

## Risks & open questions
- **The worker guard blocks writes outside the run's workdir** — `extensions/worker-guard/policy.ts` `pathProblem`
  denies any path outside `ctx.root` (= worker cwd) and there is no override env var. Mitigated by the
  prerequisite: the build must run anchored at `~/Code/pi-setup`. If the orchestrator cannot re-anchor, this plan
  is blocked, not merely awkward.
- **herdr's CLI/JSON surface is taken from the handoff, not verified here** — `herdr --version` and every other
  `herdr` invocation are denied to the planner role. The backend is written against the documented surface
  (`pane split|run|send-text|send-keys|read|wait-output|close|rename|list`, `agent get`, `pane report-agent`,
  `notification show`) and step 9's fake mirrors it, so a wrong assumption fails in tests, not in a live run. First
  real-herdr run should be treated as exploratory.
- **`/skill:` expansion through `pi.sendUserMessage(..., { expandPromptTemplates: true })`** — the API exists in
  1.6.0 (`dist/core/extensions/types.d.ts:1312`) and docs say it expands skill commands, but it is not exercised
  by any test here. Fallback if it misbehaves: the command reads `skills/plan-runner/SKILL.md` and sends its body
  plus the plan path as plain text.
- **Capture tooling for `Renders: yes` steps** — `herdr` exists at `/home/null/.local/bin/herdr`, but running it
  is denied to this role, so `herdr pane read --format text` is an assumption. If it cannot produce a pane dump at
  build time, those steps report `unrendered` with their snapshot tests as the evidence.
- **`Checks` runners do not exist yet** — `npm test`, `npm run typecheck` and `npm run test:package` are created in
  step 1; the prerequisite and step 1 are the only ones that must be run by hand first.
- **`/tmp/pi-research` is volatile** — the three source repos are clones in a temp dir. Step 1 should not be
  delayed; if `/tmp/pi-research` is gone, re-clone from the GitHub URLs in the brief before porting.
- **Children lose herdr's own integration under `--no-extensions`** — herdr's managed
  `~/.pi/agent/extensions/herdr-agent-state.ts` is a user-level extension, so it is not loaded in a sandboxed
  child. Mitigated by `child.ts` calling `pane report-agent` itself; if herdr's `pane list` also loses the session
  path for children, the parent falls back to the name→session registry it writes anyway.
- **Two packages registering `foreman/hybrid`** — foreman-pi stays installed during the transition (grill Q5).
  Both call `pi.registerVirtualModel({provider:'foreman', id:'hybrid'})`; docs say re-registering replaces it, so
  the expected outcome is "last loaded wins", not an error. Verify in step 16 rather than assume.
- **observational-memory's default provider** — its config hardcodes `openrouter`/`z-ai/glm-5.3`; on this machine
  that provider does not exist, so an unported default would silently fail every observer run. Step 12 changes
  the defaults; the risk is that the source's cost accounting assumes a priced provider.
- **English-only UI** — the grill locked English-only v0.1, so no `lib/i18n` is ported; conversation language still
  follows the user's messages because that is prompt-level in the skills.

## Success criteria
- [ ] `~/Code/pi-setup` installs as a pi package (`pi install <path>` then `pi list` shows it).
- [ ] `pi --list-models` lists `foreman hybrid`, and a refused Anthropic reply reroutes to
      `refuseless/deepseek-v4.1-flash-abliterated` on the next turn.
- [ ] `subagent` spawns a herdr pane, returns immediately, and the result is steered back into the parent session
      without polling.
- [ ] `subagent_message` steers a running child and resumes a finished one by name; `ask_question` parks a child
      and the parent's reply reaches it.
- [ ] The nine-role roster loads from the package, with tiers resolved from env and no model ids in agent files.
- [ ] The `crew` skill runs grill → plan → build → QA → ship using `subagent`, with no mention of orchestrator
      mode or `foreman_delegate` anywhere in the repo.
- [ ] `/plan <slug>` opens an approved plan in `docs/plans/` and dispatches its steps.
- [ ] Observational memory records, compacts and consolidates into `.memory/<session>/` on this machine's model
      setup.
- [ ] bash-guard prompts in the main session and hard-blocks in children; prompt-snippets and ask-user-question
      work in the TUI.
- [ ] `npm test`, `npm run typecheck`, `npm run test:package` and the load check are green.
- [ ] `docs/install.md` is enough for the user to update their local pi instance unaided.
- [ ] Initial PR open in `MTBasso/pi-setup` (repo created at ship time, with consent).

## Status
- Step 1: merged
- Step 2: not started
- Step 3: not started
- Step 4: not started
- Step 5: not started
- Step 6: not started
- Step 7: not started
- Step 8: not started
- Step 9: not started
- Step 10: not started
- Step 11: not started
- Step 12: not started
- Step 13: not started
- Step 14: not started
- Step 15: not started
- Step 16: not started

## Out of scope
- pi-dictate Linux port, browser, web-search/web-fetch, analyze-sessions, custom-header — the "remaining extras"
  the user will build on this setup later.
- pt-BR UI/i18n (`lib/i18n`, `README.pt-BR.md`); conversation language still follows the user.
- Any tmux support: herdr is the only multiplexer (the user offered to install tmux if needed — not needed).
- Changing bash-guard's prompt list (grill Q6: fidelity first, tuning is a later one-file diff).
- Renaming `foreman/hybrid`, the `FOREMAN_*` env vars or the `FOREMAN_MEMORY.md` convention.
- Removing foreman-pi from `settings.json`; it stays installed in parallel until pi-setup proves out.
- Running `gh repo create`, pushing or opening a PR before step 16's explicit consent.
