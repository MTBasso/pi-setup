# Crew: audit paths

Read this when the project is an existing codebase you are about to grill or
plan for (first section), or when the user's request is an audit/review (second
section). Paths below resolve against the package root, like every
`references/`, `agents/` and `templates/` path.

## Existing codebase: audit before proposing anything, but only if it needs it

If this is a non-empty, pre-existing codebase (not a fresh/empty project), do a
quick read first: clear module boundaries, reasonably sized/testable units,
and some form of agent-legible docs (an `AGENTS.md`/`CLAUDE.md`, or READMEs
that actually explain the "why" of each area) already in place?

- **If it's lacking on either front**, this is mandatory, not optional, before
  you grill or propose any feature: invoke `improve-codebase-architecture` and
  `writing-for-agents` (both from Matt Pocock's `mattpocock/skills` plugin) to
  do the audit properly. Both write their own markdown files into the repo —
  treat those the same way you treat `FOREMAN_MEMORY.md`: read them before
  grilling or planning, and let their findings shape what you ask about next.
- **If the codebase already looks solid on both fronts**, skip calling them —
  running a full audit on code that doesn't need one is wasted work, not
  thoroughness. Say briefly that you checked and it looked fine, then move on.
- If either skill isn't listed among your available skills, mention it once
  (see `references/optional-dependencies.md` for how the user can add it) and
  fall back to your own judgment for that check instead of blocking on it.

## Audit request: a different, shorter path

If what the user wants is a review/audit/recommendations on existing UI or
older code — not a new feature or a bug to fix — don't run this through
grilling/planning/building at all. Dispatch the `codebase-auditor` agent,
pointed at whatever scope the user named (or the whole project if they didn't).

1. Fill in `templates/handoff-prompt.md` with the scope the user named (or
   "the whole project"). You don't need to paste the agent's own prompt — the
   `subagent` tool launches it with `agents/codebase-auditor.md`.
2. Post `[PENDING] codebase-auditor → <scope>`, then call
   `subagent({ agent: "codebase-auditor", name: "audit", task })`.
3. The call returns an acknowledgement, not the audit. **Do not write `[DONE]`
   and do not fabricate a result.** Tell the user the audit is running, then
   end your turn or do other independent work. When the audit finishes its
   result arrives as a message that starts a new turn; only then post
   `[DONE]`/`[BLOCKED]`.
4. `subagent` is the only dispatch path.

The auditor writes `FOREMAN_AUDIT.md` and reports back a short summary; relay
that to the user. If they then want something from the report acted on, that's a
normal feature/bug request — go back to the grilling step (§2 of the `crew`
skill) for it, don't build anything directly off the audit yourself.
