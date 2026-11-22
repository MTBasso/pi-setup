/**
 * Observational-memory configuration.
 *
 * Thresholds come from `~/.pi/agent/settings.json` and `<cwd>/.pi/settings.json` under the
 * `observational-memory` key; `PI_OM_PASSIVE` is the only env override for a threshold.
 *
 * Worker models are NOT hardcoded (the donor defaulted to `openrouter` / `z-ai/glm-5.3`, which
 * does not exist on a `foreman/hybrid` or local llama.cpp setup). They resolve through
 * `lib/model-policy.ts`, the same precedence the agent roster uses:
 *
 *   FOREMAN_MODEL_<ROLE>            (`FOREMAN_MODEL_OBSERVER`, `FOREMAN_MODEL_CONSOLIDATOR`)
 *     > settings `models.<role>`    (the analogue of an agent's `model:` frontmatter)
 *     > the session model           (whatever this session runs on, possibly `foreman/hybrid`)
 *
 * Thinking levels follow the same chain — `FOREMAN_THINKING_<ROLE>` > settings > session
 * thinking > the role's own default (`low` for observers, `medium` for the consolidator).
 *
 * When nothing resolves a model (a headless session with no model at all), the worker model is
 * `undefined` and the subprocess is spawned without `--model`, taking pi's configured default.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isThinkingLevel } from "../../../lib/agents.ts";
import { resolveModel } from "../../../lib/model-policy.ts";

export type WorkerRole = "observer" | "consolidator";

export interface ConfiguredModel {
	provider: string;
	id: string;
	thinking?: ModelThinkingLevel;
}

/**
 * A settings-file override for one worker role. Either half of the model may be absent (a
 * `thinking`-only override is legal); `resolveWorkerModel` only uses it as an explicit model
 * when both halves are present.
 */
export interface ModelOverride {
	provider?: string;
	id?: string;
	thinking?: ModelThinkingLevel;
}

/** What the session itself is running on — the last link of the resolution chain. */
export interface SessionModel {
	model?: { provider: string; id: string };
	thinking?: string;
}

/** The role's own thinking level, used when neither env nor settings nor the session sets one. */
export const ROLE_THINKING: Record<WorkerRole, ModelThinkingLevel> = {
	observer: "low",
	consolidator: "medium",
};

export interface Config {
	/** Raw-history token size of one observation chunk (fixed boundary). */
	chunkTokens: number;
	/** Overlap between adjacent chunks; default 0 in v1. */
	chunkOverlapTokens: number;
	/** Target size of the active observation pool; the buffer drains back toward this after consolidation. */
	poolTargetTokens: number;
	/** Active-pool token count that triggers a consolidation (200% of target). */
	consolidateAtPoolTokens: number;
	/** Live context-window usage that triggers compaction. */
	compactAtContextTokens: number;
	/** Verbatim raw tail kept after the cutoff; snaps to a chunk boundary. */
	tailTokens: number;
	/**
	 * Target size of `.memory/JOURNEY.md`, the running descriptive project history the
	 * consolidator appends to and pushes into every compaction block. When the file grows past
	 * this, the consolidator compresses its oldest entries (recent history stays detailed).
	 */
	journeyTargetTokens: number;
	/** Max simultaneous in-flight observer subprocesses. */
	observerConcurrency: number;
	/**
	 * Resolved worker models. `undefined` means "no `--model`": the worker inherits pi's
	 * configured default model.
	 */
	models: {
		observer: ConfiguredModel | undefined;
		consolidator: ConfiguredModel | undefined;
	};
	/**
	 * Resume the agent automatically after a compaction that fired mid-run (a `turn_end` with
	 * pending tool work). A `turn_end` that is also the run's terminal turn never auto-resumes —
	 * it stops as if nothing happened. Default true.
	 */
	resumeAfterMidRunCompaction: boolean;
	/** Power-user setting: disable all triggers (distinct from the on/off gate). */
	passive: boolean;
	/** Emit the NDJSON debug log. */
	debugLog: boolean;
}

export const DEFAULTS: Config = {
	chunkTokens: 10_000,
	chunkOverlapTokens: 0,
	poolTargetTokens: 10_000,
	consolidateAtPoolTokens: 15_000,
	compactAtContextTokens: 150_000,
	tailTokens: 20_000,
	journeyTargetTokens: 1_000,
	observerConcurrency: 4,
	resumeAfterMidRunCompaction: true,
	models: {
		observer: undefined,
		consolidator: undefined,
	},
	passive: false,
	debugLog: false,
};

const SETTINGS_KEY = "observational-memory";
const PASSIVE_ENV = "PI_OM_PASSIVE";

/** Settings-file shape: the scalars of `Config` plus per-role model overrides. */
export type SettingsConfig = Partial<Omit<Config, "models">> & {
	models?: { observer?: ModelOverride; consolidator?: ModelOverride };
};

function positiveIntegerOrUndefined(value: unknown): number | undefined {
	return Number.isInteger(value) && typeof value === "number" && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Split `provider/id` at the FIRST slash, so ids may themselves contain slashes. */
export function parseModelRef(value: string): { provider: string; id: string } | undefined {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return undefined;
	return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

/**
 * Resolve one worker role's model, or `undefined` to let the worker take pi's default model.
 *
 * Model:    FOREMAN_MODEL_<ROLE> > settings `models.<role>` > session model
 * Thinking: FOREMAN_THINKING_<ROLE> > settings `models.<role>.thinking` > session thinking
 *           > ROLE_THINKING[role]
 *
 * The model chain is `lib/model-policy.ts`'s `resolveModel`, called with the role as the
 * "agent name" and the settings override as its `model:` frontmatter — so this extension and
 * the agent roster resolve models by exactly the same rules.
 */
export function resolveWorkerModel(
	role: WorkerRole,
	override: ModelOverride | undefined,
	session: SessionModel = {},
	env: NodeJS.ProcessEnv = process.env,
): ConfiguredModel | undefined {
	const configured = override?.provider && override.id ? `${override.provider}/${override.id}` : undefined;
	const resolved = resolveModel(
		{ name: role, model: configured, thinking: override?.thinking },
		env,
		{
			model: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
			thinking: session.thinking,
		},
	);
	const ref = resolved.model ? parseModelRef(resolved.model) : undefined;
	if (!ref) return undefined;
	const thinking = isThinkingLevel(resolved.thinking) ? resolved.thinking : ROLE_THINKING[role];
	return { provider: ref.provider, id: ref.id, thinking };
}

function normalizeOverride(value: unknown): ModelOverride | undefined {
	if (!isRecord(value)) return undefined;
	const override: ModelOverride = {};
	const provider = nonEmptyString(value.provider);
	const id = nonEmptyString(value.id);
	if (provider) override.provider = provider;
	if (id) override.id = id;
	if (isThinkingLevel(value.thinking)) override.thinking = value.thinking;
	return Object.keys(override).length > 0 ? override : undefined;
}

function normalizeSettingsConfig(value: Record<string, unknown>): SettingsConfig {
	const normalized: SettingsConfig = {};
	const numberKeys = [
		"chunkTokens",
		"chunkOverlapTokens",
		"poolTargetTokens",
		"consolidateAtPoolTokens",
		"compactAtContextTokens",
		"tailTokens",
		"journeyTargetTokens",
		"observerConcurrency",
	] as const;
	for (const key of numberKeys) {
		const normalizedValue = positiveIntegerOrUndefined(value[key]);
		if (normalizedValue !== undefined) normalized[key] = normalizedValue;
	}
	// chunkOverlapTokens may legitimately be 0.
	if (value.chunkOverlapTokens === 0) normalized.chunkOverlapTokens = 0;
	if (typeof value.resumeAfterMidRunCompaction === "boolean")
		normalized.resumeAfterMidRunCompaction = value.resumeAfterMidRunCompaction;
	if (typeof value.passive === "boolean") normalized.passive = value.passive;
	if (typeof value.debugLog === "boolean") normalized.debugLog = value.debugLog;
	if (isRecord(value.models)) {
		const observer = normalizeOverride(value.models.observer);
		const consolidator = normalizeOverride(value.models.consolidator);
		normalized.models = {
			...(observer ? { observer } : {}),
			...(consolidator ? { consolidator } : {}),
		};
	}
	return normalized;
}

export function readEnvConfig(env: NodeJS.ProcessEnv = process.env): Partial<Config> {
	const rawPassive = env[PASSIVE_ENV];
	if (rawPassive === undefined) return {};
	const passive = rawPassive.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(passive)) return { passive: true };
	if (["0", "false", "no", "off"].includes(passive)) return { passive: false };
	return {};
}

function readNamespacedConfig(path: string): SettingsConfig {
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
		const nested = raw[SETTINGS_KEY];
		return isRecord(nested) ? normalizeSettingsConfig(nested) : {};
	} catch {
		return {};
	}
}

export function loadConfig(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
	session: SessionModel = {},
): Config {
	const globalConfig = readNamespacedConfig(join(getAgentDir(), "settings.json"));
	const projectConfig = readNamespacedConfig(join(cwd, ".pi", "settings.json"));
	const envConfig = readEnvConfig(env);

	const { models: globalModels, ...globalScalars } = globalConfig;
	const { models: projectModels, ...projectScalars } = projectConfig;
	const overrides = { ...globalModels, ...projectModels };

	return {
		...DEFAULTS,
		...globalScalars,
		...projectScalars,
		...envConfig,
		models: {
			observer: resolveWorkerModel("observer", overrides.observer, session, env),
			consolidator: resolveWorkerModel("consolidator", overrides.consolidator, session, env),
		},
	};
}
