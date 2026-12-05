# Model fallback (`foreman/hybrid`)

`extensions/model-fallback/index.ts` registers one virtual model, `foreman/hybrid`, and one slash
command, `/refuseless`. The virtual model routes ordinary requests to the primary provider
(`anthropic`) and, when the primary model has just refused, retries the same request on the
configured Refuseless model (`refuseless/deepseek-v4.1-flash-abliterated` by default).

This is deliberately **not** a "route around any refusal" system. There is one fallback target, and
if it also refuses the extension stops there — no second fallback, no escalation.

## What is registered

| Thing | Value |
| --- | --- |
| Virtual provider / id | `foreman` / `hybrid` |
| Display name | `Foreman Hybrid (Claude, refuseless fallback on refusal)` |
| Thinking levels | `off`, `low`, `medium`, `high` |
| Command | `/refuseless [id-or-substring]` — switch straight to a Refuseless model, bypassing the router |

Select it the way you select any other model (the model picker, or `--model foreman/hybrid`).

## How a fallback actually happens

It takes two separate steps, and it is worth keeping them apart because they are easy to conflate:

1. **`route()` picks the model — every request.** The router is stateless. For each request it looks
   at `request.messages` *since the last user message* and finds the most recent assistant reply in
   that tail. If that reply came from the primary provider **and** looks like a refusal, `route()`
   returns the fallback model (when it exists and has credentials); otherwise it returns the primary
   model. Routing is the only place a model is chosen.

2. **`agent_end` + `agent_settled` nudge the conversation one turn further.** `agent_end` inspects the
   finalized messages of the run and records whether the last assistant reply was a refusal from the
   primary provider. When the run has *fully* settled (no pending retry, compaction or queued
   continuation), `agent_settled` sends one visible message —
   `customType: 'foreman-fallback-retry'` — with `{ triggerTurn: true }`.

   `agent_settled` does **not** reroute anything by itself. It cannot: it is not on the request path.
   All it does is start a new turn. On that new turn `route()` runs, sees the refusal in the tail, and
   is what actually selects the fallback model.

## Why it cannot loop

Because `route()` looks only at the tail since the last user message, and the fallback's own answer
becomes the last assistant message in that tail. Once the fallback has replied — refusal or not —
`route()` no longer sees a *primary* refusal, so it returns to the primary model. The retry message
is a normal conversation entry, so nothing re-arms `agent_end` with a primary refusal either.

## The refusal heuristic

A reply counts as a refusal when it is **at most 600 characters** (`MAX_REFUSAL_LENGTH`) *and* opens
with one of these patterns (case-insensitive):

- English: `I can't (help|assist|do|provide|create|write)…`, `I'm / I am (not able|unable) to…`,
  `I won't …`, `Sorry, (but )?I can't…`, `I must decline…`
- Portuguese: `Não posso (ajudar|fazer|criar|escrever|auxiliar)…`, `Desculpe, (mas )?não posso…`,
  `Infelizmente, não posso…`

The length cap is the important half: a long, useful answer that happens to contain "I can't" in the
middle of a paragraph is not a refusal and must not be misrouted. Anchoring on the opener
(`^…`) plus the cap keeps the heuristic conservative; a refusal phrased in a way none of these
patterns match simply stays on the primary model.

## Missing credential: no fallback at all

If `REFUSELESS_API_KEY` is not set, the fallback model has no configured auth. In that case:

- `route()` **stays on the primary model** — it does not throw mid-turn and does not silently switch
  to an unauthenticated provider;
- `agent_settled` sends a notice (`customType: 'foreman-fallback-unavailable'`, display only, no
  `triggerTurn`) saying the reply looked like a refusal, that no credential is configured for
  `refuseless/<id>`, and that no fallback will happen until the key is set.

So an unset key means: refusals are accepted, and you are told why. Nothing reroutes.

A `FOREMAN_FALLBACK_MODEL` id that is not in the catalog takes the same path — `route()` stays on
the primary model and `agent_settled` sends a `foreman-fallback-unavailable` notice naming
`FOREMAN_FALLBACK_MODEL`, rather than blaming a missing credential.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `FOREMAN_PRIMARY_MODEL` | unset = pi's default for `anthropic` (see below) | Model id used on the `anthropic` provider |
| `FOREMAN_FALLBACK_MODEL` | `deepseek-v4.1-flash-abliterated` | Model id used on the `refuseless` provider |
| `REFUSELESS_API_KEY` | — | Credential for the `refuseless` provider; without it there is no fallback |

An unset `FOREMAN_PRIMARY_MODEL` is resolved the way pi resolves a provider default, because
`modelRegistry.find(provider, id)` is an exact two-key lookup with no default-model resolution:

1. the provider's default id, which pi declares as the empty string
   (`defaultModelPerProvider.anthropic` in `core/model-resolver.js`);
2. if the catalog has no entry with that id, the provider's first chat model — the same fallback
   pi's own `buildFallbackModel` uses.

Both fallbacks are computed from `modelRegistry.getAll()` on every request, so the default works on a
catalog whose models all have explicit ids. Set `FOREMAN_PRIMARY_MODEL` to a real catalog id to
pin a specific model; a value that is not in the catalog makes `route()` throw an error naming the
variable. Only a provider that exposes no chat models at all leaves nothing to route to.

The provider ids themselves (`anthropic`, `refuseless`) are constants in the source, not settings.
These ids are reasonable guesses — confirm the exact catalog ids for your account with `/models`
inside pi (or <https://pi.dev/models>). If `route()` cannot find a model id it throws with a message
naming the variable to fix.

`pi` does not read `.env` files, so the extension loads `<package root>/.env` itself at load time
(simple `KEY=VALUE` / `export KEY=VALUE` lines, quotes stripped). It never overrides a variable that
is already exported in the environment, and a missing `.env` is not an error. The file is parsed
once, at import time: a value exported in the shell is picked up on the next request, an edit to
`.env` needs a reload.

## `/refuseless`

`/refuseless <id-or-substring>` switches the session to a `refuseless` model by exact id first, then
by substring. With no argument (or no match) it opens a picker over the catalog's `refuseless`
models. If the chosen model has no configured auth it warns — "switching anyway" — and switches, so
you can inspect the failure yourself. This bypasses `foreman/hybrid` entirely: it is a manual
override, not part of the fallback path.

## Tests

`extensions/model-fallback/index.test.ts` drives the real `route()` / `agent_end` / `agent_settled`
code against a faked `ExtensionAPI` and a faked `modelRegistry` (no live pi session, no live model
call). It asserts:

- a refusal routes to the fallback model, and `agent_settled` sends exactly one retry message with
  `triggerTurn: true`;
- a >600-character answer containing "I can't" routes to the primary model and sends nothing;
- once the fallback has answered, `route()` returns to the primary model and no further retry is
  sent;
- a missing `REFUSELESS_API_KEY` keeps the primary model and sends the notice instead of a retry;
- a fallback id that is not in the catalog also keeps the primary model, and the notice names
  `FOREMAN_FALLBACK_MODEL` instead of the credential;
- primary-model resolution: an unset `FOREMAN_PRIMARY_MODEL` uses the catalog's empty-id entry, or
  the provider's first chat model when there is none, and a whitespace-only value counts as unset;
- a configured id that is not in the catalog throws and names `FOREMAN_PRIMARY_MODEL`; a provider
  with no chat models at all throws the other actionable error.

```sh
npm test -- extensions/model-fallback/index.test.ts
```

The heuristic itself is not verified against live model responses; it is exercised only through these
fake transcripts.
