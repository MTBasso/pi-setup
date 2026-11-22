<!--
The `crew` skill (or plan-runner) fills this in once the build and QA waves
for a feature or plan are done, and dispatches the reviewer role with it
through `subagent`. The reviewer is read-only and shares no context with the
implementers, so paste everything it needs.
The spawning side adds no mode/workdir footer; omit it here.
-->

# Review handoff: <feature/change title>

## What was built
<one or two lines>

## Plan / requirements it should meet
<paste the relevant plan section or grilled requirements verbatim>

## Range
- Base branch: <branch>
- BASE_SHA: <sha, or "resolve from the base branch">
- HEAD_SHA: <sha, or "current HEAD">

## Unrendered visual steps
<steps whose worker report said `Rendered: unrendered`, or "none">

## Known loose ends
<anything flagged BLOCKED, deferred or out of scope, so the reviewer does not flag it as a surprise>

## QA results to cite
<the qa role's reported results for this range (tests, typecheck), or "none yet". The reviewer is read-only; it reports tests as not run by itself.>
QA covered up to: <sha or none>
