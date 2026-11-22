# Delete list

What foreman-pi machinery is deliberately **not** carried over into `pi-setup`,
and why. Written by step 15 of `docs/plans/pi-setup-v0.1.md`; the bash-guard
section at the end was written by step 13, which ports that extension with
behaviour unchanged and records its tuning candidates here instead of editing
them.

The point of the list is to prove the orchestrator *mode* is actually retired,
not merely unused: every entry below is something whose job is now done by a pi
primitive (`subagent`, a skill, an agent's `tools:` list, herdr) or is out of
scope for v0.1.

## foreman-pi extensions

| Dropped | Why |
| --- | --- |
| `orchestrator-guardrail` | Denied Write/Edit/code-writing Bash in the orchestrator session and restricted its active tools to force delegation. There is no orchestrator session any more: `crew` is a skill the model invokes, and an agent's `tools:` list is the boundary. |
| `foreman-mode` | The mode itself — `/foreman`, `/foreman-audit`, `/foreman-diagnose`, the `foreman-mode` session entry, the status line. Replaced by the `crew` skill (model-invocable, no mode) and the one command `/plan <slug>`. |
| `coordination` | Registered `foreman_delegate`, which blocked and then woke the orchestrator with a `foreman-task-notification`. Replaced by the `subagent` tool: it returns immediately and the child's result is steered back into the parent as a message, so there is no wake-up bus and no ledger to own. |
| `worker-guard` | Path-scoped write policy for worker children (outside-repo writes denied, read-only roles, fail-closed on an unknown role). Replaced by the child's `--tools` allowlist, built from the agent's `tools:` frontmatter. |
| `session-reminder` | Injected a one-time SessionStart reminder into the orchestrator's context. The `crew` skill does its own short orientation with `read`/`grep`/`ls`. |
| `context-filter` | Pruned stale task notifications from the orchestrator's context. With no notification bus there is nothing to prune; the subagent tools render their own compact result. |

## foreman-pi `lib/`

| Dropped | Why |
| --- | --- |
| `mode.ts` | Orchestrator-mode state shared across four extensions. No mode. |
| `i18n.ts` | v0.1 is English-only (grill decision). Conversation language is prompt-level in the skills; no UI strings to translate. |
| `spawn.ts` | Built `pi --mode json` child invocations for the blocking delegate, with prompts handed over by file pointer. `extensions/subagents/index.ts` owns its own spawn argv (herdr panes, loadout snapshot) and is the only spawn path now. |
| `workers.ts` | Worker snapshot type plus the status-bar/widget renderers fed by the delegate bus. `extensions/subagents/status.ts` renders from the in-memory registry instead. |
| `usage.ts` | Per-worker token tally over the child's `--mode json` event stream. Children are panes with their own TUI and no event stream to parse; observational memory's `agent/cost.ts` covers its own workers. |
| `retry.ts` | Retried workers that died on a transient provider error before producing output. A child is a full `pi` process in a pane whose failure is visible, and `subagent_message({ name })` resumes it deliberately — no silent re-run. |
| `backoff.ts` | Global pause gate that halved effective concurrency when one worker hit a rate limit. There is no central scheduler: spawns are paced by the skill and the user. |
| `activity.ts` | Scraped a worker's event stream into phase/health for the widget. herdr knows the pane's agent state natively (`pane report-agent` from `child.ts`), so there is nothing to scrape. |
| `plan-steps.ts` | Pulled step titles out of `docs/plans/<slug>.md` for the worker widget. The status widget shows agent, name, elapsed and last tool instead. |
| `plan-preflight.ts` | Gathered plan facts up front because the foreman orchestrator had no shell. `plan-runner` and every worker it spawns have `bash`. |
| `verify-checks.ts` | Independently re-ran the `npm` scripts a plan step declared under `Checks`, because the orchestrator could not trust a worker's "all green". The plan-runner reads the worker's report and the repo's own `npm test` is the check; a second runner inside the harness was extra machinery without extra proof. |
| `resume-state.ts` | Collected on-disk state so `/foreman resume` did not have to ask. The plan file's own `## Status` section plus `/plan <slug>` is the resume path. |
| `handoff-footer.ts` | Appended language/mode/workdir boilerplate to every handoff in code. The `crew` skill writes the `User language:` line itself; there is no mode or handoff workdir metadata left to inject. |
| `roles.ts` | The single role list, used by the delegate enum and the drift lints. The roster is `agents/*.md` and `lib/roster.test.ts` lints it. |
| `ui.ts` | Stale-context-safe UI helpers for print/JSON modes. The extensions here use pi-tui components directly. |
| `worktree.ts` | Per-worker git worktrees with automatic merge-back on finish. `references/using-worktrees.md` still has the session and its agents create and merge worktrees explicitly; nothing merges on the user's behalf here. |
| `herdr.ts` | Fire-and-forget herdr integration for the orchestrator (notifications, status line). `extensions/subagents/herdr.ts` is the surface backend and `child.ts` reports agent state to herdr itself. |
| `trace-report.ts` | Listed in the plan, but there is no such module in foreman-pi — the token audit lives in `scripts/trace-report.mjs`, dropped below. |

## foreman-pi `scripts/`, docs and skills

| Dropped | Why |
| --- | --- |
| `scripts/herdr-tail.mjs` | Followed a worker's `.jsonl` event log in a herdr pane. Children are panes showing their own TUI. |
| `scripts/trace-report.mjs` | Token audit table over `.foreman/runs/<run>/`. There are no per-run event streams to aggregate. |
| `scripts/run-suites.mjs` | Serial suite runner for worker `Checks` (`py:`/`node:`/`npm:`). One runner now: `npm test` (vitest), plus `npm run test:package`. |
| `scripts/baseline-diff.mjs` | Compared failing test names against a recorded baseline. With a single vitest runner the baseline is "the suite is green". |
| `README.pt-BR.md` | English-only v0.1. |
| `skills/foreman` | Rewritten as `skills/crew`: same grill → plan → build → QA → ship flow, `subagent` instead of `foreman_delegate`, no mode vocabulary, no session-reminder dependency. |
| `references/orchestrator-mode.md`, `worker-guard.md`, `foreman-delegation.md`, `guardrail-troubleshooting.md`, `diagnosing-a-run.md` | All describe machinery that no longer exists (the mode, the worker write policy, the delegate tool, guardrail debugging, run-dir forensics). |
| `references/foreman-audit.md` | Carried over as `references/architecture-audit.md` — the audit guidance itself is still useful; only the name and the mode wording changed. |

## pi-interactive-subagents (donor of `extensions/subagents/`)

| Dropped | Why |
| --- | --- |
| `tmux.ts` | The donor's multiplexer surface. Replaced by `herdr.ts`, which keeps the same module contract so `index.ts` needed only an import swap. |
| `activity.ts` | Scraped pane output to guess what a child was doing. herdr reports agent state; `child.ts` pushes it explicitly. |
| `status.ts` (513 lines) | Scraped screen content into a status widget. Collapsed to a pure `renderStatus()` over the in-memory registry plus one `pane list` refresh for state. |
| `plugin/` (Stop hook) | The `claude` CLI's completion hook. The claude path is gone: herdr + pi only. |
| `tools/safe-bash.ts` | A separate safe-bash implementation for children. bash-guard is the guardrail now, back-loaded into the child via `PI_SUBAGENT_DEPTH`. |
| the `cli === "claude"` branch | The donor could drive the `claude` CLI as well as pi. v0.1 drives pi only. |
| tmux layout rebalancing, `/subagent` command | The donor rebalanced panes and exposed a slash command per spawn. The workflow spawns through the `subagent` tool; `/plan` is the only command this package adds. |

## pi-config copies (the donor of the guardrails)

| Dropped | Why |
| --- | --- |
| `browser/` | Playwright-driven Chromium tools. Out of scope for v0.1; built on this setup later. |
| `web-search/`, `web-fetch/` | Out of scope for v0.1 (they also carry their own auth/Readability dependencies). |
| `custom-header.ts` | A cosmetic startup-header replacement, unrelated to the workflow. |
| `interactive-subagents/`, `observational-memory/` (as shipped in pi-config) | Only READMEs there — the real ports come from the upstream repos, not from pi-config's copies. |

## bash-guard tuning candidates

Left as-is on purpose (the grill chose fidelity over trimming: the guardrail's
value is that it is already known-good, and every one of these is a one-file
diff to revisit later). Not bugs — except where marked, which are defects the
port fixed or noted.

- **`git` prompts on every git command**, including read-only `git status` /
  `git log` / `git diff`. By design in the source, but it is the noisiest part
  of the main-session experience.
- **Read-only disk commands prompt**: `lsblk` is flagged medium, so a harmless
  `lsblk` interrupts the session.
- **Redirection and pipes prompt on their own**: `>`/`>>`/`2>` and `|` each add
  a reason, so `echo hi > notes.txt` needs confirmation.
- **The headless `rm` pattern is greedy**: `aws s3 rm s3://bucket --recursive`
  is blocked with the reason "recursive delete (rm -r / -rf / -Rf)" because
  `\s-` + `-\brecursive\b` matches the double dash. Blocking is right, the
  reason is misleading.
- **`-rf` does not report "forced delete (-f)"**: the check is
  `arg.includes("-f")`, and `"-rf"` does not contain `"-f"`. The reason list is
  cosmetic, so this only thins the explanation.
- **`hasFlag()` is close to dead code**: `flag.length === 2 && a.startsWith("-")`
  matches `-i` and anything starting `-i`, so `sed -i.bak` prompts and `sed
  --in-place` is handled by the separate `includes` check.
- **No escalation for output redirection into devices**: redirection is pinned
  to medium, so `foo > /dev/sda` is a medium prompt rather than a high one.
- **`bash` tool calls only**: the `powershell` tool (Windows) and `write`/`edit`
  are not intercepted. Irrelevant on this machine, load-bearing if the package
  is ever used cross-platform.
- **`MAIN_DISABLED_BLOCKED` is derived by string-matching `pattern.source`** for
  `git\s+commit|git\s+pull|git\s+push`, so renaming or reformatting those
  patterns silently changes which operations the disabled-mode floor keeps.

Fixed during the port (not a tuning choice): the source read its own flags as
`pi.getFlag("--bash-guard-auto-allow")` / `pi.getFlag("--bash-guard-disabled")`,
but pi registers extension flags without the `--` prefix and `getFlag` only
resolves exact registered names — both reads returned `undefined`, so
`--bash-guard-auto-allow` and `--bash-guard-disabled` were dead. The port reads
the bare names, and `extensions/bash-guard/index.test.ts` asserts both flags
take effect.
