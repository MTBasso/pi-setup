/**
 * Model tier env vars for pi-setup's subagent dispatch.
 *
 * `git/github.com/MTBasso/pi-setup`'s `lib/model-policy.ts` resolves a
 * dispatched agent's model from `process.env.FOREMAN_MODEL_<ROLE>` or
 * `process.env.FOREMAN_MODEL_<TIER>` (TIER = STRONG | MID | CHEAP, from the
 * agent's own `tier:` frontmatter) at the moment `extensions/subagents/index.ts`
 * spawns it -- it reads `process.env` live, not a cached snapshot, so these
 * only need to be set somewhere in-process before a subagent actually runs.
 *
 * Unlike pi-setup's own `model-fallback` extension, `subagents` does not load
 * a `.env` file itself, and Pi has no built-in env-var injection in
 * `settings.json`. This extension closes that one gap using the exact same
 * technique `model-fallback` already uses for its own vars: load a local
 * `KEY=VALUE` file into `process.env`, never overriding a value that is
 * already exported in the real environment.
 *
 * The `FOREMAN_` prefix is pi-setup's existing, hardcoded env var name (a
 * holdover from the foreman-pi project it was ported from, per that file's
 * own comments) -- not something this extension chose, and not a
 * reintroduction of Foreman orchestration. See `../model-tiers.env` for the
 * actual tier -> model id mapping and the reasoning behind each choice.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

try {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), "..", "model-tiers.env");
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/);
    if (!m || m[1] in process.env) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
} catch {
  // no model-tiers.env -- rely on the real environment
}

export default function (_pi: ExtensionAPI) {
  // Pure env-var loader: all the work happens at module-load time above, so
  // it runs before any subagent dispatch regardless of extension load order.
  // Nothing to register.
}
