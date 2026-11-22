/**
 * Tests for the prompt-snippets extension.
 *
 * The menu itself needs a live TUI, so the coverage here is the pure parts:
 * frontmatter parsing, group ordering, message composition, and the
 * reset-after-send contract driven through a faked `ExtensionAPI`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import extension, {
  composeMessage,
  loadSnippets,
  parseSnippet,
  type Snippet,
} from "./index.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;

const tmpDirs: string[] = [];
let tmpDir: string;

function writeSnippet(dir: string, file: string, frontmatter: string, body: string) {
  fs.writeFileSync(path.join(dir, file), `---\n${frontmatter}\n---\n${body}\n`, "utf8");
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-snippets-"));
  tmpDirs.push(tmpDir);
});

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function snippet(overrides: Partial<Snippet> & { id: string }): Snippet {
  return {
    name: overrides.id,
    description: "",
    placement: "append",
    order: 9999,
    body: `body of ${overrides.id}`,
    ...overrides,
  };
}

describe("parseSnippet", () => {
  it("reads name, description, placement and order from the frontmatter", () => {
    const parsed = parseSnippet(
      "concise.md",
      "---\nname: Concise\ndescription: Keep it short\nplacement: prepend\norder: 10\n---\nBe brief.\n"
    );
    expect(parsed).toEqual({
      id: "concise.md",
      name: "Concise",
      description: "Keep it short",
      placement: "prepend",
      order: 10,
      body: "Be brief.",
    });
  });

  it("defaults placement to append and order to 9999", () => {
    const parsed = parseSnippet("bare.md", "---\nname: Bare\n---\nJust text.\n");
    expect(parsed?.placement).toBe("append");
    expect(parsed?.order).toBe(9999);
    expect(parsed?.name).toBe("Bare");
  });

  it("falls back to the filename when name is missing, and strips quotes", () => {
    const parsed = parseSnippet("no-name.md", '---\ndescription: "Quoted"\n---\nBody.\n');
    expect(parsed?.name).toBe("no-name");
    expect(parsed?.description).toBe("Quoted");
  });

  it("rejects a file with no frontmatter", () => {
    expect(parseSnippet("plain.md", "Just a body, no frontmatter.\n")).toBeNull();
  });

  it("rejects a file whose body is empty", () => {
    expect(parseSnippet("empty.md", "---\nname: Empty\n---\n\n")).toBeNull();
  });

  it("tolerates CRLF frontmatter", () => {
    const parsed = parseSnippet(
      "crlf.md",
      "---\r\nname: CRLF\r\nplacement: prepend\r\norder: 3\r\n---\r\nBody.\r\n"
    );
    expect(parsed?.name).toBe("CRLF");
    expect(parsed?.placement).toBe("prepend");
    expect(parsed?.order).toBe(3);
  });
});

describe("loadSnippets", () => {
  it("orders the prepend group before the append group, each by order then name", () => {
    writeSnippet(tmpDir, "a-append-late.md", "name: Append late\norder: 40", "a");
    writeSnippet(tmpDir, "b-append-early.md", "name: Append early\norder: 20", "b");
    writeSnippet(tmpDir, "c-prepend.md", "name: Prepend\nplacement: prepend\norder: 30", "c");
    writeSnippet(tmpDir, "d-prepend-first.md", "name: Prepend first\nplacement: prepend\norder: 10", "d");
    fs.writeFileSync(path.join(tmpDir, "notes.txt"), "ignored", "utf8");
    fs.writeFileSync(path.join(tmpDir, "broken.md"), "no frontmatter", "utf8");

    expect(loadSnippets(tmpDir).map((s) => s.name)).toEqual([
      "Prepend first",
      "Prepend",
      "Append early",
      "Append late",
    ]);
  });

  it("breaks order ties by name", () => {
    writeSnippet(tmpDir, "z.md", "name: Zeta\norder: 5", "z");
    writeSnippet(tmpDir, "a.md", "name: Alpha\norder: 5", "a");
    expect(loadSnippets(tmpDir).map((s) => s.name)).toEqual(["Alpha", "Zeta"]);
  });

  it("returns an empty list for a missing directory", () => {
    expect(loadSnippets(path.join(tmpDir, "nope"))).toEqual([]);
  });
});

describe("composeMessage", () => {
  it("puts prepends first, the typed text in the middle, appends last", () => {
    const active = [
      snippet({ id: "p1.md", placement: "prepend", body: "P1" }),
      snippet({ id: "a1.md", placement: "append", body: "A1" }),
      snippet({ id: "p2.md", placement: "prepend", body: "P2" }),
      snippet({ id: "a2.md", placement: "append", body: "A2" }),
    ];
    expect(composeMessage(active, "typed")).toBe("P1\n\nP2\n\ntyped\n\nA1\n\nA2");
  });

  it("leaves the text alone when nothing is active", () => {
    expect(composeMessage([], "typed")).toBe("typed");
  });
});

describe("bundled snippet set", () => {
  const snippets = loadSnippets();

  it("ships the five kept snippets plus delegate-work", () => {
    expect(snippets.map((s) => s.id).sort()).toEqual([
      "ask-questions.md",
      "delegate-exploration.md",
      "delegate-work.md",
      "diagnose-report.md",
      "session-kickoff.md",
      "verify-not-assume.md",
    ]);
  });

  it("no longer names the retired orchestrator mode", () => {
    expect(snippets.some((s) => s.id === "orchestrator-mode.md")).toBe(false);
    for (const s of snippets) {
      expect(`${s.name}\n${s.description}\n${s.body}`).not.toMatch(/orchestrator/i);
    }
  });

  it("keeps delegate-work as a prepend that tells you to outsource mechanical work", () => {
    const delegate = snippets.find((s) => s.id === "delegate-work.md");
    expect(delegate?.placement).toBe("prepend");
    expect(delegate?.body).toMatch(/subagents/i);
    expect(delegate?.body).toMatch(/context/i);
  });

  it("gives every snippet a non-empty name and body", () => {
    for (const s of snippets) {
      expect(s.name.length).toBeGreaterThan(0);
      expect(s.body.length).toBeGreaterThan(0);
    }
  });
});

describe("extension wiring", () => {
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

  function boot() {
    const handlers: Record<string, Handler[]> = {};
    const widgets: Array<[string, string[] | undefined]> = [];
    const shortcuts: Record<string, any> = {};
    const commands: Record<string, any> = {};

    const api = {
      on(event: string, handler: Handler) {
        (handlers[event] ??= []).push(handler);
        return () => {};
      },
      registerShortcut(shortcut: string, options: any) {
        shortcuts[shortcut] = options;
      },
      registerCommand(name: string, options: any) {
        commands[name] = options;
      },
    };
    extension(api as unknown as ExtensionAPI);

    const ctx: any = {
      mode: "tui",
      hasUI: true,
      ui: {
        theme,
        setWidget: (id: string, lines: string[] | undefined) => {
          widgets.push([id, lines]);
        },
        notify: () => {},
        // Drive the menu without a terminal: toggle the first entry, then confirm.
        custom: (factory: any) =>
          new Promise((resolve) => {
            let settled = false;
            const done = (value: unknown) => {
              if (settled) return;
              settled = true;
              resolve(value);
            };
            const component = factory(
              { terminal: { rows: 40 }, requestRender: () => {} },
              theme,
              {},
              done
            );
            queueMicrotask(() => {
              component.handleInput(" ");
              component.handleInput("\r");
            });
          }),
      },
    };

    return {
      ctx,
      widgets,
      shortcuts,
      commands,
      fire: async (event: string, payload: any) => {
        let result: any;
        for (const handler of handlers[event] ?? []) result = await handler(payload, ctx);
        return result;
      },
    };
  }

  it("registers the alt+s shortcut and the /snippets command", () => {
    const fake = boot();
    expect(typeof fake.shortcuts["alt+s"]?.handler).toBe("function");
    expect(typeof fake.commands["snippets"]?.handler).toBe("function");
  });

  it("clears toggles on session start and passes messages through untouched", async () => {
    const fake = boot();
    await fake.fire("session_start", {});
    expect(fake.widgets.at(-1)?.[1]).toBeUndefined();

    const result = await fake.fire("input", { text: "hello" });
    expect(result).toBeUndefined(); // undefined = continue unchanged
  });

  it("prepends the toggled snippet, then resets to all-off after the send", async () => {
    const fake = boot();
    await fake.fire("session_start", {});

    // Open the menu (alt+s handler), toggle the first snippet, apply.
    await fake.shortcuts["alt+s"].handler(fake.ctx);
    const widget = fake.widgets.at(-1)?.[1];
    expect(widget?.join("\n")).toMatch(/prepend: Session kickoff/);

    const first = await fake.fire("input", { text: "hello" });
    expect(first.action).toBe("transform");
    expect(first.text.startsWith("Familiarize yourself with this project")).toBe(true);
    expect(first.text.endsWith("\n\nhello")).toBe(true);

    // Toggles reset after the send, so the next message is untouched.
    expect(fake.widgets.at(-1)?.[1]).toBeUndefined();
    expect(await fake.fire("input", { text: "again" })).toBeUndefined();
  });
});
