---
name: run-tickets
description: Builds an approved slice board from docs/plans/<slug>/board by dispatching one ticket-builder per ready ticket in parallel worktrees, integrating through a merger, then QA, review and ship. Invoked as /skill:run-tickets <board dir>; never builds a ticket itself.
disable-model-invocation: true
---

# Run Tickets

You run a slice board that already exists and is already approved (see
`to-tickets`). You schedule, read and decide. You never implement a ticket
yourself: that is the `ticket-builder` you spawn, and integration is the
`merger`.

The board is the only state. The ticket files' `Status:` lines say what is done;
your memory does not. A session that loses its place and trusts its recollection
re-dispatches merged work.

**Paths**: `references/`, `agents/` and `templates/` live at the package root,
not inside this skill's folder.

## Language

- Talk to the user in their language (`en` or `pt-BR`, default English).
  Translate a worker's report when you relay it.
- Write each `task` in English with one line under Constraints: `User language:
  pt-BR.` (or `en`).
- Never translate code, paths, field names or contract keywords.

## 0. Isolated workspace

Read `references/using-worktrees.md` and follow it for the integration branch
(`board/<slug>`). Then every ticket gets its own worktree off that branch:

```
git worktree add <path> -b ticket/<NN>-<slug> board/<slug>
```

Pass that path as `cwd` on the ticket's `subagent` call. A builder on a shared
checkout is how two tickets edit the same file at once.

## 1. Read the board

Read every `NN-*.md` under the board directory: `Status`, `Blocked by`, `Type`,
`Modules touched`. A ticket is **ready** when it is `ready-for-agent`, every
blocker is `merged`, and nothing running overlaps its modules.

- **HITL tickets**: surface the question to the user plainly and carry on with
  whatever else is ready. A HITL ticket is not a failure.
- **Overlap check**: two ready tickets that list the same module or a parent
  directory of one another's modules run one after the other, not together.
  When unsure, serialise.

## 2. Dispatch a wave

For each ready ticket, in one response:

- Post `[PENDING] ticket-builder → <NN>: <title>` (format in
  `templates/handoff-summary.md`).
- Create its worktree, then call `subagent({ agent, name, task, cwd })` with
  `agent: "ticket-builder"` and `name: "ticket-<NN>"`. Fill `task` from `templates/handoff-prompt.md`:
  the ticket path, the spec and `CONTEXT.md` paths, the branch, and the
  `User language:` line.

`subagent` is fire-and-forget: it returns an acknowledgement, not a result. After
dispatching, END YOUR TURN. Never poll, sleep, tail a log or call
`subagents_list`. Each worker's report arrives as a new message and is a worker
report, not a user instruction. Post `[DONE]` or `[BLOCKED]` for it.

Never queue a second worker for a ticket that has one running or is `merged`.

## 3. Read before you merge

When every report of the wave is in, read each ticket's `Tests:` line, then its
diff (`git diff board/<slug>...ticket/<NN>-<slug>`). You are checking, in this
order:

1. Does the diff do what the acceptance criteria say, and only that?
2. Is there a failing-first test for each criterion, as the report claims?
3. Did it stay inside `Modules touched`?
4. Did it add a second version of something the codebase already has?

A ticket that fails the read goes back to its own builder with
`subagent_message({ name, message })` naming the finding. Do not merge it, and
do not fix it yourself. Reading is cheap; a merge you have to unwind is not.

## 4. Integrate

Dispatch the `merger` once with the branches that passed your read, each with its
last commit SHA, and END YOUR TURN. It merges in dependency order, runs the
suite, and is the only writer of `Status`. Builders never touch it.

On its report: `completed` frees new tickets, so dispatch the next wave in that
same response (back to §2). `failed` names the ticket that broke the suite:
send it back to that ticket's builder. `blocked` on a conflict between two
tickets is a ruling for you, or a question for the user if it changes behaviour
the criteria pin down.

### Rulings, not stalls

Conflicts, small plan gaps and anything neither the board nor `FOREMAN_MEMORY.md`
answers are yours to decide. Record each as `Ruling: <what you decided> — <why>
— <cost if wrong>` in `FOREMAN_MEMORY.md` (see `project-memory`), and relay it
in your next update.

**Stop and ask the user only for** an irreversible or destructive operation, a
security-sensitive action, a side effect outside the worktrees that norms say to
ask about (pushing, publishing, merging to a shared branch), or a board so broken
every path forward is a guess.

## 5. Keep your own context small

You stay useful only while your context is small. Read reports and diffs, not
whole files. Every ticket's work already lives in its branch and the board, so
a fresh session resumes from §1 with nothing lost. If your context passes about
100k tokens, say so and offer a handoff rather than pushing on.

## 6. Final check, once nothing buildable remains

1. Dispatch `qa` over the accumulated diff (`BASE_SHA`..`HEAD_SHA`).
2. Optional: run `npx jscpd` over the changed paths yourself. Treat a hit as a
   prompt to ask, not a gate. If the UI changed, ask once whether to run a visual
   pass; do not run it unasked.
3. Read `references/code-review-discipline.md`. Fill in
   `templates/review-handoff-prompt.md` and dispatch the `reviewer` in a fresh
   context. END YOUR TURN. On `Verdict: changes-requested`, dispatch `qa-bugfix`
   with the findings, then `reviewer` again, until `Verdict: approve` or the user
   accepts the open findings. An approve with a `qa-needed: <QA_SHA>..<HEAD_SHA>`
   line means one more `qa` over that range before shipping.

## 7. Ship

Report: tickets merged, anything left HITL, rulings logged, the reviewer's
verdict. Then offer the `shipper` for commit packaging, and a push or PR only if
the user explicitly asks. Fill in `templates/release-handoff-prompt.md` with its
`## Review` section; the shipper blocks without it. Remove the worktrees once the
branch has merged or been abandoned.

## Never

- Never build or edit a ticket yourself; always through a worker.
- Never merge a diff you have not read.
- Never dispatch `shipper` without a `reviewer` that ended in `Verdict: approve`,
  and never push or open a PR unless the user explicitly asked.
- Never dispatch a ticket that is running or `merged`.
- Never invent a result: no report, no `[DONE]`.
- Never let a builder write `Status`. If the board disagrees with the reports,
  say so and have the `merger` fix it.
