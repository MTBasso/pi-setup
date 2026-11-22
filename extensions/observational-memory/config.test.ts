import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	DEFAULTS,
	loadConfig,
	parseModelRef,
	ROLE_THINKING,
	resolveWorkerModel,
	type ModelOverride,
	type SessionModel,
} from "./src/config.js";

const SESSION: SessionModel = {
	model: { provider: "anthropic", id: "claude-sonnet-4-5" },
	thinking: "medium",
};

const SETTINGS_OVERRIDE: ModelOverride = { provider: "openrouter", id: "z-ai/glm-5.3", thinking: "high" };

describe("no hardcoded worker model", () => {
	it("ships no provider/model id in DEFAULTS", () => {
		// The donor defaulted both roles to openrouter/z-ai/glm-5.3, a provider that does not
		// exist on a foreman/hybrid or local llama.cpp setup.
		expect(DEFAULTS.models.observer).toBeUndefined();
		expect(DEFAULTS.models.consolidator).toBeUndefined();
	});
});

describe("resolveWorkerModel precedence", () => {
	it("FOREMAN_MODEL_<ROLE> beats the settings override and the session model", () => {
		expect(
			resolveWorkerModel("observer", SETTINGS_OVERRIDE, SESSION, {
				FOREMAN_MODEL_OBSERVER: "refuseless/deepseek-v4.1-flash",
			}),
		).toEqual({ provider: "refuseless", id: "deepseek-v4.1-flash", thinking: "high" });
	});

	it("falls back to the settings override, then to the session model", () => {
		expect(resolveWorkerModel("observer", SETTINGS_OVERRIDE, SESSION, {})).toEqual({
			provider: "openrouter",
			id: "z-ai/glm-5.3",
			thinking: "high",
		});
		expect(resolveWorkerModel("observer", undefined, SESSION, {})).toEqual({
			provider: "anthropic",
			id: "claude-sonnet-4-5",
			thinking: "medium",
		});
	});

	it("treats a half-specified override as no override at all", () => {
		expect(resolveWorkerModel("observer", { id: "only-an-id" }, SESSION, {})).toEqual({
			provider: "anthropic",
			id: "claude-sonnet-4-5",
			thinking: "medium",
		});
	});

	it("returns undefined when nothing resolves a model (worker takes pi's default)", () => {
		expect(resolveWorkerModel("consolidator", undefined, {}, {})).toBeUndefined();
	});

	it("keeps each role's own thinking level when nothing sets one", () => {
		expect(resolveWorkerModel("observer", { provider: "p", id: "m" }, {}, {})).toEqual({
			provider: "p",
			id: "m",
			thinking: ROLE_THINKING.observer,
		});
		expect(resolveWorkerModel("consolidator", { provider: "p", id: "m" }, {}, {})).toEqual({
			provider: "p",
			id: "m",
			thinking: ROLE_THINKING.consolidator,
		});
	});

	it("FOREMAN_THINKING_<ROLE> beats the settings and session thinking", () => {
		expect(resolveWorkerModel("observer", SETTINGS_OVERRIDE, SESSION, { FOREMAN_THINKING_OBSERVER: "xhigh" })?.thinking).toBe(
			"xhigh",
		);
	});
});

describe("parseModelRef", () => {
	it("splits at the first slash so ids may contain slashes", () => {
		expect(parseModelRef("openrouter/z-ai/glm-5.3")).toEqual({ provider: "openrouter", id: "z-ai/glm-5.3" });
		expect(parseModelRef("anthropic/claude-sonnet-4-5")).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5" });
	});

	it("rejects a string that is not provider/id", () => {
		expect(parseModelRef("noslash")).toBeUndefined();
		expect(parseModelRef("/leading-slash")).toBeUndefined();
		expect(parseModelRef("trailing-slash/")).toBeUndefined();
	});
});

describe("loadConfig", () => {
	let agentDir: string;
	let cwd: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "om-agent-"));
		cwd = mkdtempSync(join(tmpdir(), "om-cwd-"));
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	it("resolves both roles from the session when no settings or env name a model", () => {
		const config = loadConfig(cwd, {}, SESSION);
		expect(config.models.observer).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5", thinking: "medium" });
		expect(config.models.consolidator).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5", thinking: "medium" });
	});

	it("reads per-role models from project settings and FOREMAN_MODEL_<ROLE> from env", () => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"observational-memory": { models: { observer: { provider: "openrouter", id: "z-ai/glm-5.3" } } },
			}),
		);
		const config = loadConfig(
			cwd,
			{ FOREMAN_MODEL_CONSOLIDATOR: "local/qwen3.5-9b" },
			{ model: { provider: "anthropic", id: "claude-sonnet-4-5" } },
		);
		expect(config.models.observer).toEqual({ provider: "openrouter", id: "z-ai/glm-5.3", thinking: "low" });
		expect(config.models.consolidator).toEqual({ provider: "local", id: "qwen3.5-9b", thinking: "medium" });
	});

	it("still reads the global settings file under the agent dir", () => {
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ "observational-memory": { chunkTokens: 1234, observerConcurrency: 2 } }),
		);
		const config = loadConfig(cwd, {}, {});
		expect(config.chunkTokens).toBe(1234);
		expect(config.observerConcurrency).toBe(2);
		expect(config.models.observer).toBeUndefined();
	});
});
