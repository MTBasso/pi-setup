/**
 * Package entry point for observational memory.
 *
 * The vendored tree keeps the donor repo's layout (`src/` orchestrator, `agent/` worker
 * extension, `tests/` suites), so this one-line shim is what the `pi.extensions` glob
 * (`./extensions/<name>/index.ts`) actually loads. Everything below `src/index.ts` is vendored
 * from pi-observational-memory; the local changes are the model resolution in `src/config.ts`
 * (no hardcoded provider) and the optional `--model` in `src/spawn/launch.ts`.
 */
export { default } from "./src/index.js";
