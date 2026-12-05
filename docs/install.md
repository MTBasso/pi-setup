# Installing and updating pi-setup

This is the "update my pi instance locally" walkthrough. It assumes pi is
already installed (`pi --version` ≥ 1.6.0, Node ≥ 22.19) and that you want
pi-setup loaded in **every** project, not just one.

Everything below happens in `~/.pi/agent/settings.json` — the user-level config
pi reads for all sessions. Project-local installs (`pi install --local`) exist
but are not what this package is for.

## 1. Install it as a package

From a published repo:

```sh
pi install https://github.com/MTBasso/pi-setup
```

From a local checkout, which is what you want while developing it (the path is
loaded in place — no copy, no version pin):

```sh
pi install ~/Code/pi-setup
```

Both write an entry to the `packages` array in `~/.pi/agent/settings.json`. By
hand it looks like this:

```json
{
  "packages": [
    "https://github.com/MTBasso/foreman-pi",
    "https://github.com/MTBasso/pi-setup"
  ]
}
```

`pi list` shows what is configured:

```sh
pi list
```

A git package is cloned under `~/.pi/agent/git/<host>/<owner>/<repo>`; a local
path is used as-is.

## 2. Reconcile, then reload

```sh
pi update --extensions     # re-fetch/refresh every installed package
```

Inside a running session, `/reload` re-reads packages, extensions, skills and
agents without restarting. A brand-new session reads everything fresh anyway.

`pi update` (no target) updates **pi itself**, not the packages — use
`pi update --all` for both.

## 3. The load check

The cheap way to know it actually loaded, without spending a session on it:

```sh
mkdir -p /tmp/pi-verify && cd /tmp/pi-verify
timeout 20 pi --no-session --print --verbose "hi" 2>&1 | grep -iE "error|failed to load"
```

No output means it loaded cleanly. Any match means a package or extension threw
while loading — read the message before going further. (`/tmp/pi-verify` matters:
running it in a project that has its own `.pi/` config tests that config, not the
package.)

## 4. Verify the surface

```sh
pi list                        # pi-setup is listed
pi --list-models | grep -i foreman   # a `foreman  hybrid` row (model-fallback loaded)
```

Then, in an interactive session:

| Check | Expect |
| --- | --- |
| `/plan` | appears in the command list; `/plan <slug>` on a missing slug lists `docs/plans/*.md` |
| `/snippets` | the prompt-snippet menu (also `alt+s` in the editor) |
| `/om:status` | observational memory's status line |
| `/bash-guard` | toggles the guard for the session |
| `alt+w` | toggles the subagent status widget |
| `subagents_list` (ask the model) | the nine roster roles, or "herdr not available" if it is missing |

The `subagent` tool needs herdr (`herdr --version`), and only works inside a
herdr pane — `isMuxAvailable()` requires `HERDR_ENV=1` and `HERDR_PANE_ID` plus
a resolvable binary. Without it, the rest of the package still works; the tool
reports the setup hint instead of spawning.

## 5. Configure it

Nothing is required. The knobs, all optional:

| Variable | Effect |
| --- | --- |
| `FOREMAN_MODEL_<ROLE>` | model id for one role (`REVIEWER`, `PLANNER`, `QA`, …) |
| `FOREMAN_MODEL_<TIER>` | model id for a whole tier: `STRONG`, `MID`, `CHEAP` |
| `FOREMAN_THINKING_<ROLE>` | thinking level for one role |
| `FOREMAN_MODEL_OBSERVER` / `FOREMAN_MODEL_CONSOLIDATOR` | observational memory's worker models |
| `REFUSELESS_API_KEY` | credential for the fallback model; without it there is no fallback |
| `FOREMAN_PRIMARY_MODEL` | model id on the `anthropic` provider; unset uses pi's default for that provider (empty id, else its first chat model — see `docs/model-fallback.md`) |
| `FOREMAN_FALLBACK_MODEL` | model id on the `refuseless` provider (default `deepseek-v4.1-flash-abliterated`) |

Unset role/tier variables fall through to the agent's own frontmatter and then
to the session model — so on a local llama.cpp default, the roster just uses
that.

pi does not read `.env` files, but `extensions/model-fallback/index.ts` loads
`<package root>/.env` itself at load time. For a **local checkout** that is
`~/Code/pi-setup/.env`; for a **git install** it is
`~/.pi/agent/git/github.com/MTBasso/pi-setup/.env`. Simpler for a git install:
export the variables from your shell profile. An existing environment variable
is never overridden.

## 6. Run the package check against a tarball

`npm run test:package` is the install path's own test: it packs the repo, then
in a throwaway `HOME` + `PI_CODING_AGENT_DIR` it runs `pi install <tarball>`,
`pi list`, an RPC `get_commands` (asserting the four skills and eight commands
come from the package), `pi --list-models` (asserting `foreman hybrid`), and
imports the packed `lib/agents.ts` to assert the nine agents. It never writes to
the real `~/.pi/agent`; it hashes `settings.json`, `auth.json` and `models.json`
before and after and fails if any changed.

```sh
cd ~/Code/pi-setup
npm install
npm run test:package
```

Run it after changing `package.json`, the `files` allowlist, or anything that
adds/removes an extension, command, skill or agent. `npm test` cannot catch a
manifest mistake.

## 7. Rollback

```sh
pi remove https://github.com/MTBasso/pi-setup
# or, for a local install:
pi remove ~/Code/pi-setup
```

That drops the `packages` entry; `/reload` unloads it. Nothing in your projects
depends on the package — `FOREMAN_MEMORY.md`, `.memory/` and `.foreman/` are
plain files that stay behind, and are safe to delete.

## Coexisting with foreman-pi

Both packages register the virtual model `foreman/hybrid` and pi replaces a
re-registration rather than erroring, so the expected outcome is "last loaded
wins", not a crash. Keep foreman-pi installed while pi-setup proves out; if
routing misbehaves, remove one of the two and `/reload` rather than debugging
the overlap.
