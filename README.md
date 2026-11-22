# pi-setup

A [pi](https://pi.dev) package: ambient async subagents running in herdr panes,
observational memory, and the guardrails worth keeping — a pi-native replacement
for foreman-pi's orchestrator *mode*.

There is no mode to enter. Everything here is ambient: skills that describe a
workflow, tools that spawn workers, and extensions that load on start.

- Install and update: [`docs/install.md`](./docs/install.md)
- What was deliberately **not** carried over from foreman-pi, and why:
  [`docs/delete-list.md`](./docs/delete-list.md)
- The refusal-fallback mechanism, described as it actually works:
  [`docs/model-fallback.md`](./docs/model-fallback.md)

## The three ports

**1. Subagents (`extensions/subagents/`).** The `subagent` tool spawns a full
`pi` process in its own herdr pane and returns immediately — the caller does not
poll. When the child finishes, its result is steered back into the parent as a
message. `subagent_message({ name })` steers a running child, answers its
`ask_question`, or resumes a finished one by the same handle; `subagents_list`
shows what is running and which agents may be spawned from here.

Each child gets a loadout snapshot: `--no-extensions`, a `--tools` allowlist
matching its agent's `tools:` frontmatter, one `-e` per tool-backing extension,
the composed worker prompt, and `--model`/`--thinking` resolved from its tier.
Children run with `PI_SUBAGENT_DEPTH` set, which is what puts bash-guard into
its headless hard-block floor instead of the interactive prompt.

**2. Observational memory (`extensions/observational-memory/`).** Tiered
observers write a ledger, compaction folds it, and a consolidator turns it into
`.memory/<session>/` — `INDEX.md`, topic files and `JOURNEY.md`, all plain
markdown the main session reads with ordinary `ls`/`read`/`grep`. Commands:
`/om`, `/om:compact`, `/om:consolidate`, `/om:status`.

**3. Guardrails.** `bash-guard` (interactive confirm in the main session,
hard-block floor in children), `model-fallback` (`foreman/hybrid` — retry a
refused Claude answer once on a configured fallback model), `prompt-snippets`
(alt+s reusable prompt fragments) and `ask-user-question` (a typed question
popup).

## The roster

Nine roles in `agents/`, discovered from the package, a project's `.pi/agents/`
or the user's agent dir — nearest wins, so a project can override a bundled
role by name. No model id appears in an agent file; each declares a tier and a
thinking level:

| Agent | Tier / thinking | Writes? |
| --- | --- | --- |
| `planner` | strong / high | plan file only |
| `codebase-auditor` | cheap / low | report only |
| `reviewer` | strong / high | no (read-only) |
| `shipper` | mid / low | commits, no code |
| `plan-step-builder` | mid / medium | one plan step |
| `backend-dev` | mid / medium | yes |
| `frontend-dev` | mid / medium | yes |
| `qa` | cheap / low | `.foreman/` only |
| `qa-bugfix` | mid / medium | yes |

Resolution order for a worker's model, from `lib/model-policy.ts`:

```
FOREMAN_MODEL_<ROLE> > frontmatter model > FOREMAN_MODEL_<TIER> > session model
FOREMAN_THINKING_<ROLE> > frontmatter thinking > session thinking level
```

`<ROLE>` is the agent name upper-cased (`plan-step-builder` →
`PLAN_STEP_BUILDER`), `<TIER>` is `STRONG`, `MID` or `CHEAP`. Nothing here names
a provider, so the same roster works on `foreman/hybrid`, on Anthropic, or on a
local llama.cpp model.

## The one command

```text
/plan <slug>
```

Resolves `docs/plans/<slug>.md` (a bare slug or the full path both work),
refuses and lists what is available when the file is missing, and otherwise
dispatches the plan to the `plan-runner` skill, which spawns one
`plan-step-builder` per step and tracks merged state in the plan's own
`## Status` section.

Everything else is a skill the model invokes on its own: `crew` (grill → plan →
build → QA → ship by delegating), `plan-runner`, `project-memory` (the
per-project `FOREMAN_MEMORY.md` of agreed conventions) and `design-preview`
(a real, clickable HTML preview of a UI option). Utility commands registered by
extensions: `/refuseless`, `/om*`, `/snippets`, `/bash-guard`.

## Development

```sh
npm install
npm run typecheck
npm test            # vitest: lib/, extensions/, subagent lifecycle against a fake herdr
npm run test:package   # npm pack -> pi install -> RPC get_commands -> pi --list-models
```

`npm run test:package` is the only check that proves the manifest, the tarball
contents, the install and the command surface together. It runs entirely in a
sandbox (`HOME` and `PI_CODING_AGENT_DIR` under a temp dir) and never touches
the real `~/.pi/agent`.

MIT licensed.
