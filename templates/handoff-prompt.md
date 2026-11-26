<!--
Standard handoff template. The `run-tickets` skill fills this in and hands it
verbatim as the `task` of the `subagent` tool, which spawns the
ticket-builder/merger/planner/qa-bugfix agent. One shape means the receiver gets
the context it needs and the relevant FOREMAN_MEMORY.md fields pasted in directly.
The spawning side adds no mode/workdir footer: `subagent` composes the
worker's system prompt from the agent file plus `references/worker-common.md`
(discipline, tool boundary, report contract), and the child runs in the
`cwd` you pass. Add a `User language:` line under Constraints.
-->

# Handoff: <short task title>

## Build instructions
Build instructions: <path to a file with the repo's own build steps for this
task, or `none`. If a path is given, read it and follow it exactly; if
`none`, follow the ticket's acceptance criteria and Modules touched.>

## Work item
- Ticket: <path to the ticket file, e.g. docs/plans/<slug>/board/03-x.md>
- Spec: <path or issue>
- Glossary: <path to CONTEXT.md, or none>
- Branch / worktree: <ticket/NN-slug, absolute path>

## Decided context (do not re-ask these)
- Stack / library: <...>
- Architecture pattern: <...>
- Other standing conventions: <paste the relevant FOREMAN_MEMORY.md section
  verbatim here.>

## Deliverable
<what exactly should come back: a diff + passing tests with red/green evidence,
a merge result, a design, a root-cause + fix — and the done condition.>

## Constraints
<anything time/scope-boxing the work: files off limits, patterns to avoid,
performance/security notes.>
User language: <en | pt-BR>
