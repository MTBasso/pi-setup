/**
 * Tests for the ask_user_question extension.
 *
 * The popups themselves need a live TUI, so the coverage here is the pure
 * parts: option/question payload construction, the answer text the model
 * sees, and the process-wide UI lock that serializes popups across
 * extensions.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import extension, {
  AskUserQuestionParams,
  buildResult,
  cancelledResult,
  getOtherLabel,
  getSharedUiLock,
  normalizeOptions,
  sortAnswers,
  unavailableResult,
  withUILock,
  type AskAnswer,
} from "./index.ts";

const option = (index: number, label: string): AskAnswer => ({
  type: "option",
  label,
  value: label,
  index,
});
const other = (label: string): AskAnswer => ({ type: "other", label, value: label });
const text = (label: string): AskAnswer => ({ type: "text", label, value: label });

function boot() {
  const tools: Record<string, any> = {};
  const api = {
    registerTool(def: any) {
      tools[def.name] = def;
    },
  };
  extension(api as unknown as ExtensionAPI);
  return tools;
}

describe("normalizeOptions", () => {
  it("trims labels and descriptions and defaults the value to the label", () => {
    expect(
      normalizeOptions([{ label: "  Use SQLite  ", description: "  local, no server  " }, { label: "Postgres" }])
    ).toEqual([
      { label: "Use SQLite", value: "Use SQLite", description: "local, no server" },
      { label: "Postgres", value: "Postgres", description: undefined },
    ]);
  });

  it("keeps an explicit value", () => {
    expect(normalizeOptions([{ label: "Yes", value: "y" }])[0].value).toBe("y");
  });

  it("drops blank labels and treats a missing list as no options", () => {
    expect(normalizeOptions([{ label: "   " }, { label: "Keep" }])).toHaveLength(1);
    expect(normalizeOptions(undefined)).toEqual([]);
  });
});

describe("getOtherLabel", () => {
  it("uses plain Other when no option claims it", () => {
    expect(getOtherLabel([{ label: "A", value: "A" }])).toBe("Other");
  });

  it("disambiguates when the user already supplied an Other option", () => {
    expect(getOtherLabel([{ label: "other", value: "other" }])).toBe("Other (custom)");
  });
});

describe("sortAnswers", () => {
  it("orders by option index, then Other, then free text", () => {
    const sorted = sortAnswers([text("typed"), other("custom"), option(2, "B"), option(1, "A")]);
    expect(sorted.map((a) => a.label)).toEqual(["A", "B", "custom", "typed"]);
  });

  it("does not mutate the input", () => {
    const answers = [option(2, "B"), option(1, "A")];
    sortAnswers(answers);
    expect(answers.map((a) => a.label)).toEqual(["B", "A"]);
  });
});

describe("answer payloads", () => {
  it("reports a free-text answer", () => {
    const result = buildResult("Which db?", undefined, "text", [text("sqlite")]);
    expect(result.content[0].text).toBe("User answered: sqlite");
    expect(result.details).toMatchObject({ status: "answered", mode: "text", question: "Which db?" });
  });

  it("flags an empty free-text answer", () => {
    expect(buildResult("Which db?", undefined, "text", [text("  ")]).content[0].text).toBe(
      "User submitted an empty response"
    );
  });

  it("numbers a single-select answer and carries the context", () => {
    const result = buildResult("Which db?", "pick one", "single-select", [option(2, "Postgres")]);
    expect(result.content[0].text).toBe("User selected: 2. Postgres");
    expect(result.details.context).toBe("pick one");
    expect(result.details.answers).toEqual([option(2, "Postgres")]);
  });

  it("bullets a multi-select answer", () => {
    const result = buildResult("Which dbs?", undefined, "multi-select", [
      option(1, "SQLite"),
      other("DuckDB"),
    ]);
    expect(result.content[0].text).toBe("User selected:\n- 1. SQLite\n- Other: DuckDB");
  });

  it("returns a cancelled payload with no answers", () => {
    const result = cancelledResult("Which db?", "single-select", "ctx");
    expect(result.content[0].text).toBe("User cancelled the question");
    expect(result.details).toMatchObject({ status: "cancelled", answers: [], context: "ctx" });
  });

  it("returns an unavailable payload when there is no UI", () => {
    const result = unavailableResult("Which db?", "text", "needs interactive mode", "ctx");
    expect(result.content[0].text).toBe("needs interactive mode");
    expect(result.details).toMatchObject({ status: "unavailable", answers: [], context: "ctx" });
  });
});

describe("shared UI lock", () => {
  it("is one object shared through globalThis, so separate extensions serialize", () => {
    expect(getSharedUiLock()).toBe(getSharedUiLock());
    expect((globalThis as any).__piSharedUiLock).toBe(getSharedUiLock());
  });

  it("runs locked sections one at a time, in call order", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = withUILock(async () => {
      events.push("a:start");
      await gate;
      events.push("a:end");
    });
    const second = withUILock(async () => {
      events.push("b");
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(["a:start"]);

    release();
    await Promise.all([first, second]);
    expect(events).toEqual(["a:start", "a:end", "b"]);
  });

  it("releases the lock when the locked section throws", async () => {
    await expect(
      withUILock(async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    await expect(withUILock(async () => "after")).resolves.toBe("after");
  });
});

describe("tool registration", () => {
  it("registers ask_user_question with a single-question schema", () => {
    const tool = boot().ask_user_question;
    expect(tool.label).toBe("ask_user_question");
    expect(tool.description).toMatch(/exactly one question/i);
    expect(Object.keys(AskUserQuestionParams.properties).sort()).toEqual([
      "details",
      "multiSelect",
      "options",
      "question",
    ]);
    expect(AskUserQuestionParams.required).toEqual(["question"]);
  });

  it("reports unavailable instead of popping a UI when there is no terminal", async () => {
    const tool = boot().ask_user_question;
    const result = await tool.execute(
      "call-1",
      { question: "Which db?", options: [{ label: "SQLite" }] },
      undefined,
      undefined,
      { hasUI: false }
    );
    expect(result.details).toMatchObject({ status: "unavailable", mode: "single-select" });
    expect(result.content[0].text).toMatch(/interactive mode/);
  });

  it("reports cancelled when the turn was already aborted", async () => {
    const tool = boot().ask_user_question;
    const result = await tool.execute(
      "call-2",
      { question: "Which db?" },
      { aborted: true },
      undefined,
      { hasUI: true }
    );
    expect(result.details).toMatchObject({ status: "cancelled", mode: "text" });
  });
});
