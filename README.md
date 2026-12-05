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
hard-block floor in children). `/bash-guard [guard|auto|yolo|status] [persist]`
switches the main session between prompting, no-prompts-with-a-catastrophic
floor, and 100% pass-through; `persist` writes the mode to
`~/.pi/agent/bash-guard.json` so it survives restarts. `model-fallback`
(`foreman/hybrid` — retry a refused Claude answer once on a configured fallback
model), `prompt-snippets`
(alt+s reusable prompt fragments) and `ask-user-question` (a typed question
popup).

## The roster

Ten roles in `agents/`, discovered from the package, a project's `.pi/agents/`
or the user's agent dir — nearest wins, so a project can override a bundled
role by name. No model id appears in an agent file; each declares a tier and a
thinking level:

| Agent | Tier / thinking | Writes? |
| --- | --- | --- |
| `planner` | strong / high | design docs and architecture tests only |
| `codebase-auditor` | cheap / low | report only |
| `reviewer` | strong / high | no (read-only) |
| `shipper` | mid / low | commits, no code |
| `ticket-builder` | mid / medium | one ticket, on its own branch |
| `merger` | mid / medium | merges and the board status |
| `backend-dev` | mid / medium | yes |
| `frontend-dev` | mid / medium | yes |
| `qa` | cheap / low | `.foreman/` only |
| `qa-bugfix` | mid / medium | yes |

Resolution order for a worker's model, from `lib/model-policy.ts`:

```
FOREMAN_MODEL_<ROLE> > frontmatter model > FOREMAN_MODEL_<TIER> > session model
FOREMAN_THINKING_<ROLE> > frontmatter thinking > session thinking level
```

`<ROLE>` is the agent name upper-cased (`ticket-builder` →
`TICKET_BUILDER`), `<TIER>` is `STRONG`, `MID` or `CHEAP`. Nothing here names
a provider, so the same roster works on `foreman/hybrid`, on Anthropic, or on a
local llama.cpp model.

## The pipeline

There is no umbrella skill and no mode. Each step is a small skill that ends by
naming the next one:

```text
grill-me → to-spec → (planner: design + architecture tests) → to-tickets → run-tickets → review → ship
```

- `grill-me`, `to-spec`, `implement` come from Matt Pocock's skills; install them
  under `~/.agents/skills/`.
- `to-tickets` cuts the spec into a slice board at `docs/plans/<slug>/board/`:
  vertical tickets, each with `Blocked by`, `Type: AFK | HITL` and
  `Modules touched`.
- `run-tickets` (start it with `/skill:run-tickets docs/plans/<slug>/board`) builds
  the board: one `ticket-builder` per ready ticket in its own worktree, the lead
  reads every diff, a `merger` integrates and is the only writer of `Status`,
  then `qa`, a fresh-context `reviewer`, and the `shipper`.
- `project-memory` (the per-project `FOREMAN_MEMORY.md`) and `design-preview` (a
  real, clickable HTML preview of a UI option) support those steps.
- `design-plan`: decide a visual change by looking. A switchable HTML preview before
  building, a side-by-side comparison with the real result after, and a generated
  approval page (`assets/approval-page.mjs`) to approve, change or skip the proposed fixes.

Utility commands registered by extensions: `/refuseless`, `/om*`, `/snippets`,
`/bash-guard`.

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
