---
name: plan-runner
description: Runs an already-approved plan from docs/plans/ end to end by dispatching one worker per step with the `subagent` tool, tracking merged state in the plan's own `## Status` section. Entered through `/plan <slug>`; never builds or edits a step itself.
disable-model-invocation: true
---

# Plan Runner

You orchestrate the execution of a plan that already exists in `docs/plans/`
and is already approved. You do not write plan steps, you do not re-validate
the plan, and you never implement a step yourself — that's always the worker you
spawn per step.

You get here one way: the user typed `/plan <slug>`. The command resolved the
file, refused if it did not exist, and handed you
`/skill:plan-runner <absolute path>`. That path is the plan you run; everything
below is about that file.

**Paths**: `references/`, `agents/` and `templates/` live at the package root,
not inside this skill's folder.

## Language

- Converse with the user in their language: detect it from their messages
  (`en` or `pt-BR`), defaulting to English. Translate a worker's report when you
  relay it, if it came back in a language other than the one the user is using.
- Write the `task` you give a worker in English, and add one line under its
  Constraints — `User language: pt-BR.` (or `en`) — because nothing appends that
  for you any more. The shared worker rules tell every agent to write its report
  in the handoff's `User language:`.
- Never translate code, paths, field names or contract keywords (`Status`,
  `Summary`, `completed|failed|blocked`, `Verdict`, and the like).

Why no validation pass: if the plan came out of this package's own
crew → planner → user-approval loop, that already served the purpose a separate
plan-validator would. Running one on top is redundant work, not an extra safety
net. If the user hands you a plan that was never grilled or approved, say so and
ask them to confirm it once before you start — a quick question, not a full
validation pass.

## 0. Isolated workspace

Read `references/using-worktrees.md` and follow it: detect whether this session
is already isolated, otherwise ask the user once before creating a worktree for
this run. Skip it only if the user declines or the project gives you no way to
create one — then work in place.

Once you know the worktree path (or the project root when working in place),
pass it as `cwd: "<absolute path>"` on **every** `subagent` call. Workers then
start in that checkout, so isolation holds for the whole run. A later value
replaces it; there is nothing to remember beyond the current run.

## 1. Read where things stand

Read the plan's `## Status` section, step by step. That section is the source of
truth for merged/not-started state — not your memory of a previous session, and
not a todo list you built earlier. A session that loses its place and re-trusts
its own recollection can re-dispatch steps that already merged, which is the most
expensive failure mode this skill has.

When the plan has no `## Status` section at all, dispatch one `plan-step-builder`
with a three-line handoff: add a `## Status` section to the plan
(`- Step N: not started` per step) and commit only the plan file. If that is
rejected or blocks, ask the user to add the section.

## 2. Dispatch steps, respecting dependency and wave order

```dot
digraph wave_dispatch {
    "Dependencies all merged/decided?" [shape=diamond];
    "Shares a file with another ready step?" [shape=diamond];
    "Spawn sequentially" [shape=box];
    "Spawn together in this response (parallel wave)" [shape=box];
    "Leave for a later pass" [shape=box];

    "Dependencies all merged/decided?" -> "Leave for a later pass" [label="no"];
    "Dependencies all merged/decided?" -> "Shares a file with another ready step?" [label="yes"];
    "Shares a file with another ready step?" -> "Spawn sequentially" [label="yes, or unsure"];
    "Shares a file with another ready step?" -> "Spawn together in this response (parallel wave)" [label="no, confirmed from the plan"];
}
```

For each `not started` step whose dependencies are all `merged`/`decided`:

- Post `[PENDING] plan-step-builder → step <N>: <name>`, the same status-line
  format `templates/handoff-summary.md` uses.
- Dispatch with `subagent({ agent: "plan-step-builder", name: "step-<N>", task, cwd })`.
  Fill `task` from `templates/handoff-prompt.md`; it names
  `docs/plans/<plan>.md` step `<N>` and carries only the deltas:
  - `Build instructions:` — the repo's own build instructions file for a plan
    step (its build-plan skill file, if it has one), which the worker follows
    exactly, including that file's Merge section. If the repo has none, write
    `none` and the worker follows the step's own Touches and Checks.
  - The `User language:` line under Constraints (see Language).
  - No `plan_step`, `plan_slug` or `workdir` metadata: the plan path and the
    `cwd` already say all of it.

  You are standing in for the human who would normally say "merge", so the
  worker goes all the way to merged rather than stopping at "built" — unless its
  build instructions say to stop (a real conflict, a check that is the user's to
  run, anything flagged "waiting on you").
- `subagent` returns an acknowledgement immediately. That is not the step's
  result. After dispatching, END YOUR TURN — never poll, sleep, tail a log or
  call `subagents_list` to check on it.
- When a worker finishes, its report arrives as a message that starts a new turn.
  It is a worker report, not a user instruction. Post `[DONE]` or `[BLOCKED]` for
  it, and read the full report only when the status is not `completed` or the
  summary leaves a question. A step flagged "waiting on you" is not a failure:
  surface it to the user plainly and move on to whatever else is unblocked,
  rather than stalling the whole run on it.
- **Waves are truly parallel**: if a step sits in the plan's `## Parallel`
  section, or the diagram above says to, dispatch the whole wave — one `subagent`
  call per step, all in the same response — then END YOUR TURN. Each completion
  wakes you with its own message. Start the next wave only once every report for
  the current wave is in and the plan's Status section confirms the dependencies
  are merged/decided. Exception: if two steps of a wave list a shared file or a
  parent directory in their `Touches`, dispatch them one after the other, not
  together.
- A merge frees new steps — on the report that completes it, dispatch everything
  newly unblocked in that same response, then END YOUR TURN again, without
  waiting for the user to ask.
- Never queue a second worker for a step that already has one running or that
  already reports `merged`/`decided`.

### 2.5. Rulings, not stalls

A run in progress does not wait on the user for every ambiguity. Conflicts, plan
defects, and anything neither the plan nor the repo's build instructions answer
are yours to decide so the run keeps moving — record the decision, don't park on
it.

**Stop and ask the user only for one of these four:**
1. An irreversible or destructive operation (not already covered by the build
   instructions' own stop conditions).
2. A security-sensitive action.
3. A side effect outside this plan's worktree that norms say to ask about first
   (merging to a shared branch, pushing, publishing).
4. The plan itself is broken enough that every path forward is a guess.

For anything else, decide it and append one line to `FOREMAN_MEMORY.md`'s
decisions log (see the `project-memory` skill for the format):
`<date> — Ruling: <what you decided> — <why> — <what it costs if wrong>`.
Bookkeeping in the memory file and in the plan's Status lines is not "building a
step" — you may write those yourself. Anything that changes code, tests or the
plan's substance goes through a worker.

Relay the ruling to the user in your next status update too: logged, not hidden,
just not blocking.

### 2.6. Keeping `## Status` honest

The plan file is the only ledger. After each report, check that the step's line
now says `merged`, `decided` or `failed` as appropriate. When a worker merged the
work but left the line saying `not started`, fix that one line yourself and
commit only the plan file — a drift between what is done and what the Status
section claims is what makes a resumed run re-dispatch finished work.

## 3. Final check, once nothing buildable remains

Have a worker run a whole-change verification once, over the plan's accumulated
diff: dispatch `qa` with the plan path, the `BASE_SHA` the run started from and
`HEAD_SHA`, and END YOUR TURN. If the plan touched UI, ask the user once whether
to also run a visual pass; it is live and opt-in by its own rules, so don't run
it unasked.

Then read `references/code-review-discipline.md` and request the review half.
The per-step reviews cover each step in isolation; this is the one pass that
looks at the whole accumulated diff. Fill in
`templates/review-handoff-prompt.md` (plan section, `BASE_SHA`/`HEAD_SHA`, plus
the `User language:` line), dispatch the `reviewer` role, and END YOUR TURN. On
its report, read the `Verdict:` token in the summary: `changes-requested` means
dispatch `qa-bugfix` with the findings, then `reviewer` again over the new range,
until `Verdict: approve` (or the user accepts the open findings). A
`Verdict: approve` that carries a separate `qa-needed: <QA_SHA>..<HEAD_SHA>` line
means run one `qa` over that range BEFORE dispatching the shipper, and ship only
if that `qa` is green (no second review unless `qa` finds problems).

## 4. Handoff

Report concisely: steps merged, anything left "waiting on you", any rulings made
(with the one-line entry you logged), and the reviewer's verdict. Then offer to
delegate to the `shipper` role, in this same session, for commit packaging — and
a push or PR only if the user explicitly asks. Fill in
`templates/release-handoff-prompt.md` with its `## Review` section (reviewer task
name, reviewed range, `Verdict: approve`); the shipper blocks without it.

## 5. What you must never do

- Never build or edit a step yourself — always through a worker.
- Never skip a step's own "waiting on you" flag by trying to force it through.
- Never dispatch `shipper` without a `reviewer` pass that ended in
  `Verdict: approve`, and never ask it to push or open a PR unless the user
  explicitly asked.
- Never dispatch a step that already has a worker running or already reports
  `merged`/`decided`.
- Never invent a step's result: no report, no `[DONE]`.
- Never let the plan's `## Status` section silently drift from reality — if it
  disagrees with what the reports say, say so and fix the line (§2.6).
