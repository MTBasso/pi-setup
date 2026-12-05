# AGENTS.md

Working notes for anyone (human or agent) changing this repo. For what the
package *is*, read [`README.md`](./README.md); for the fallback in detail,
[`docs/model-fallback.md`](./docs/model-fallback.md).

## Layout

| Path | What lives there |
| --- | --- |
| `extensions/*/index.ts` | what `pi.extensions` loads — one directory per extension |
| `lib/agents.ts`, `lib/model-policy.ts` | agent discovery and tier → model resolution (pure, no pi runtime) |
| `agents/*.md` | the ten-role roster; frontmatter is the contract |
| `skills/*/SKILL.md` | `run-tickets`, `project-memory`, `design-preview`, `design-plan` |
| `references/*.md` | long-form guidance the skills point at |
| `templates/*.md` | handoff shapes the `run-tickets` skill fills in |
| `scripts/check-package.ts` | `npm run test:package` — the packaging + install check |
| `test/fake-herdr.mjs` | a stand-in for the herdr CLI, so spawn paths are testable |

## Checks before reporting done

```sh
npm run typecheck
npm test
npm run test:package   # only when you touched package.json, files/, or an extension's exports
```

`npm test` alone does not prove the manifest. A typo in `pi.extensions`, or a
file missing from `files`, passes every vitest suite and fails
`test:package` — which is why that check exists.

## Model selection: `foreman/hybrid`

`extensions/model-fallback/index.ts` registers one virtual model,
`foreman/hybrid`. It routes ordinary requests to the `anthropic` provider and
retries a refused answer once on the configured `refuseless` model.

The mechanism, precisely — the parts that are easy to get wrong:

1. **`route()` chooses the model, on every request.** It is stateless. It looks
   at `request.messages` since the last user message; if the most recent
   assistant reply in that tail came from the primary provider and looks like a
   refusal, it returns the fallback model (when one exists *and* has
   credentials). Otherwise it returns the primary model — whose id comes from
   `FOREMAN_PRIMARY_MODEL`, or, when that is unset, pi's provider default: the
   catalog's empty-id entry, else the provider's first chat model (mirroring
   `defaultModelPerProvider` / `buildFallbackModel` in pi's
   `core/model-resolver.js`). A provider with no chat models makes `route()`
   throw an error naming the variable.
2. **`agent_end` + `agent_settled` only nudge the conversation one turn
   further.** `agent_end` records that the run ended on a primary-provider
   refusal; `agent_settled` (after the run has fully settled) sends one message
   with `{ triggerTurn: true }`. It does **not** reroute anything itself — it is
   not on the request path. The rerouting happens in `route()` on that new turn.
3. **A refusal is `≤ 600` characters opening with a known EN/PT pattern.** A
   long answer that happens to contain "I can't" mid-paragraph stays on the
   primary model.
4. **No `REFUSELESS_API_KEY` means no fallback at all** — `route()` keeps the
   primary model and `agent_settled` posts a notice saying why. Nothing is
   silently rerouted to an unauthenticated provider.
5. **It cannot loop.** Once the fallback has answered, the tail's last assistant
   message is no longer from the primary provider, so `route()` returns to the
   primary model.

There is no second fallback model and no automatic escalation beyond the one
configured target. If the fallback also refuses, that is accepted.

## Conventions

- **No model ids in `agents/*.md`.** Agents declare `tier` + `thinking`; the
  ids come from `FOREMAN_MODEL_*` or the session model (`lib/model-policy.ts`).
- **`tools:` is the boundary.** A worker's tool list becomes its `--tools`
  allowlist. Read-only roles (`planner`, `codebase-auditor`, `reviewer`) get no
  `write`/`edit`; `qa` writes only under `.foreman/`.
- **Retired vocabulary stays retired.** No file in `agents/`, `references/`,
  `skills/` or `templates/` may mention `foreman_delegate`, `orchestrator mode`,
  `foreman-status` or `safe_bash` — `lib/roster.test.ts` and `lib/skills.test.ts`
  fail if it reappears, and `npm run test:package` re-lints the packed copies.
  `README.md` and this file must not describe a fallback to a second provider.
- **Children are headless.** They spawn with `--no-extensions` and
  `PI_SUBAGENT_DEPTH` set, so bash-guard runs its hard-block floor and herdr's
  own `pi` extension is absent — which is why `extensions/subagents/child.ts`
  reports agent state to herdr itself.
