<!--
The `crew` skill fills this in once its delegated waves for a feature are
done (planning + building + any QA/bugfix loop), and hands it to the
`shipper` agent through `subagent` -- the handoff is the child's whole task,
no copy-paste into a new session.
The spawning side adds no mode/workdir footer; omit it here.
-->

# Release handoff: <feature/change title>

## Waves completed
- <role> — <one-line task> — [DONE|BLOCKED] <outcome> — <sequential | parallel with: role(s)>
- <role> — <one-line task> — [DONE|BLOCKED] <outcome> — <sequential | parallel with: role(s)>
<!-- one line per subagent dispatch, reuse the handoff-summary status lines
as-is; flag which ones ran in parallel so shipper knows where to actually
check for file overlap, not just trust each wave's own report -->

## Review
<!-- required: the shipper reports Status: blocked without it, or if the verdict is not approve -->
- Reviewer task id: <name or session of the reviewer subagent>
- Reviewed range: <BASE_SHA>..<HEAD_SHA>
- Verdict: approve
<!-- paste the reviewer's `Verdict:` token verbatim; it is always English -->

## Instructions
<!-- "Commit only" by default. Write "Push and open a PR" only if the user explicitly asked for it. -->
<commit only | push and open a PR>

## Why (from FOREMAN_MEMORY.md)
<paste the relevant decisions-log entries verbatim — the reasoning behind the
stack/pattern choices this release embodies, so commit messages/PR
description can reflect it instead of guessing>

## Unrendered visual steps
<every step whose report said `Rendered: unrendered` (or lacked a screenshot while
changing something visual). The shipper lists them in the PR body under "Not verified
visually" so the human reviewer knows what to look at first. "none" if all were rendered.>

## Known loose ends
<anything flagged as BLOCKED, deferred, or explicitly out of scope — the
shipper should see these before packaging, not discover them>

## Branch / target
<branch name, base branch, whether a PR already exists>
