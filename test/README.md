# test/

Test-only fixtures. Nothing here is shipped: `package.json`'s `files` list
excludes `test/`.

## `fake-herdr.mjs`

A stand-in for the herdr CLI. `extensions/subagents/herdr.ts` shells out to the
binary named by `HERDR_BIN_PATH`; pointing that at this script means the
production runner (`spawnSync`/`execFile`) is what runs in the lifecycle tests,
so the argv the extension builds, the JSON envelopes it parses and the exit
codes it branches on are all exercised for real.

```sh
HERDR_ENV=1 HERDR_PANE_ID=w1:p1 \
HERDR_FAKE_STATE=/tmp/state.json HERDR_FAKE_RECORD=/tmp/record.jsonl \
  ./test/fake-herdr.mjs pane list
```

### What it mirrors

The subset pi-setup calls — the surface documented in
`docs/plans/pi-setup-v0.1.md` (step 5's module contract and step 9's harness),
plus `pane report-agent`, which `extensions/subagents/child.ts` calls on every
lifecycle transition:

| Command | Answer |
| --- | --- |
| `pane split <id\|--current> --direction right\|down --ratio F --no-focus --cwd P [--env K=V]…` | `{"result":{"pane":{"pane_id":"w1:pN"}}}` |
| `pane run <pane> <command>` | records the command, agent → `working` |
| `pane send-text <pane> <text>` | types into the pane's input buffer |
| `pane send-keys <pane> Enter` | submits the buffer, echoes `> <text>` |
| `pane read <pane> --lines N --format text` | `{"result":{"read":{"text":…}}}` |
| `pane wait-output --regex R --lines N --timeout MS <pane>` | `{"result":{"matched_line":…}}`, or exit 1 on timeout |
| `pane close <pane>` | forgets the pane (a second close exits 1) |
| `pane rename <pane> <label>` | sets the label |
| `pane list` | `{"result":{"panes":[…]}}` |
| `pane report-agent <pane> --source S --agent A --state …` | sets the pane's reported agent state |
| `agent get <pane>` | `{"result":{"agent":{"agent_status":…}}}` |

Errors print a JSON error envelope on stdout and exit 1; anything herdr cannot
parse (an unknown command, a missing binary) degrades to `undefined` through
`herdr.ts`'s parsers rather than throwing.

This surface comes from the plan and from the code that calls it — **not** from
a recorded session against a live herdr. If real herdr disagrees (different
flag names, a different envelope), fix this fake first: the lifecycle tests will
then fail for the right reason instead of passing against a fiction. A first run
against real herdr should be treated as exploratory.

### Knobs

| Variable / flag | Meaning |
| --- | --- |
| `HERDR_FAKE_STATE` | JSON state file (default: a file under the temp dir) |
| `HERDR_FAKE_RECORD` | JSONL record of every invocation: `{"argv":[…],"cwd":"…","time":"…"}` |
| `--record <file>` | same as `HERDR_FAKE_RECORD`, per invocation |

The state file is the fake's own artifact, not part of herdr's CLI. Tests drive a
child by writing to it: appending a line to `panes[<id>].output` is exactly what a
child's terminal would print, including the `__SUBAGENT_DONE_<code>__` completion
sentinel. Helpers for that (`readFakeState`, `updateFakeState`, `appendOutput`)
live in `extensions/subagents/lifecycle.test.ts`.

A `pane run` is recorded and never executed — the fake does not spawn a `pi`
child. That is the seam's one honest gap: the tests prove the parent's half of
the conversation (launch argv, polling, sentinel handling, question delivery,
steering, closing), while the child's half is either simulated through the state
file or loaded in-process (`child.ts`).

## Running

```sh
npm test                                        # everything
npm test -- extensions/subagents/lifecycle.test.ts
```
