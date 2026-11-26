---
name: to-tickets
description: Break a spec or the current conversation into a slice board of tracer-bullet tickets, each with blocking edges, an AFK or HITL type and the modules it touches, written as one file per ticket. Use after a spec exists and before run-tickets.
disable-model-invocation: true
---

# To Tickets

Break a spec (or the conversation) into a **slice board**: vertical, tracer-bullet
tickets that parallel builders can pick up without colliding. Adapted from Matt
Pocock's `to-tickets` with two extra fields, `Type` and `Modules touched`, that
`run-tickets` schedules on.

## Process

### 1. Gather context

Use what is in the conversation. If the user passes a spec path or issue, read
its full body. If `docs/plans/<slug>/design.md` exists, the module list and seams
in it are the contract: slice along them, do not redesign.

### 2. Explore the codebase

Skim the code the work touches. Use the glossary in `CONTEXT.md` (if present) for
every title and description, and respect any ADRs. Look for a **prefactor**:
"make the change easy, then make the easy change." A prefactor ticket comes first
and blocks the rest.

### 3. Draft vertical slices

- Each slice cuts a narrow but complete path through every layer (schema, API,
  UI, tests). Never a horizontal slice of one layer.
- Each slice is demoable or verifiable alone.
- Each slice fits one fresh context window, roughly 100k tokens of work. If it
  cannot, split it.
- Name the **Modules touched**: the files or modules the builder will edit.
  Two tickets that touch the same module are not independent. Either add a
  blocking edge between them or say so in the board so `run-tickets` serialises
  them.
- Type each ticket **AFK** (an agent can finish it alone) or **HITL** (it needs a
  human decision, a design choice, credentials or the real desktop). Prefer AFK;
  a HITL ticket is a question, so say what it asks.
- **Wide refactors** (one mechanical change fanning across the codebase) are the
  exception: sequence them expand, migrate in batches, contract. Each batch is its
  own ticket blocked by the expand; the contract ticket is blocked by every batch.

### 4. Quiz the user

Present the breakdown as a numbered list: title, blocked by, type, modules
touched, what it delivers. Ask whether the granularity is right, whether each
edge genuinely gates its ticket, and whether any ticket should merge or split.
Iterate until approved.

### 5. Write the board

Write `docs/plans/<slug>/board/NN-<slug>.md`, one file per ticket, numbered in
dependency order (blockers first), using the template below. Also write
`docs/plans/<slug>/board/README.md` with the one-line list of tickets and their
edges. Commit the board on its own.

A tracker such as GitHub Issues works too: publish one issue per ticket with the
same fields in the body, and use native blocking links.

Do not close or modify any parent issue.

<ticket-template>

# <NN>: <Ticket title>

**What to build:** the end-to-end behaviour this ticket makes work, from the
user's perspective, not a layer-by-layer list.

**Blocked by:** numbers/titles of tickets that gate this one, or `None`.

**Type:** AFK | HITL

**Modules touched:** `path/or/module`, `other/module`

**Status:** ready-for-agent

- [ ] Acceptance criterion 1
- [ ] Acceptance criterion 2

</ticket-template>

Avoid code snippets in tickets: they go stale. Inline one only when it encodes a
decision prose cannot (a state machine, a schema, a type shape).

## Next

Run `/skill:run-tickets docs/plans/<slug>/board` to build the board.
