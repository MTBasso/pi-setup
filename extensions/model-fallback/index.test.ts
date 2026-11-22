/**
 * Tests for the `foreman/hybrid` refusal-fallback extension.
 *
 * Same spirit as the other extensions' tests: the real `route()` /
 * `agent_end` / `agent_settled` logic runs against a faked `ExtensionAPI` and
 * a faked `modelRegistry` — no live pi session and no live model call.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { beforeAll, describe, expect, it } from 'vitest';

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

const FALLBACK_ID = 'deepseek-v4.1-flash-abliterated';

function assistantMsg(provider: string, text: string) {
  return { role: 'assistant', provider, content: [{ type: 'text', text }] };
}

function userMsg(text: string) {
  return { role: 'user', content: text };
}

interface FakeOptions {
  /** Whether the fallback provider has a usable credential configured. */
  fallbackConfigured: boolean;
}

function makeFake(opts: FakeOptions) {
  const handlers: Record<string, Handler[]> = {};
  const sent: Array<{ message: any; options?: any }> = [];
  const commands: Record<string, any> = {};
  let registeredRoute: ((req: any, ctx: any) => any) | undefined;

  const anthropicModel = { api: 'anthropic', provider: 'anthropic', id: '' };
  const fallbackModel = {
    api: 'openai-completions',
    provider: 'refuseless',
    id: FALLBACK_ID,
  };
  const catalog: Record<string, Record<string, any>> = {
    anthropic: { '': anthropicModel },
    refuseless: { [FALLBACK_ID]: fallbackModel },
  };

  const modelRegistry = {
    find: (provider: string, id: string) => catalog[provider]?.[id],
    getAll: () => Object.values(catalog).flatMap((byId) => Object.values(byId)),
    hasConfiguredAuth: (model: any) =>
      model?.provider === 'refuseless' ? opts.fallbackConfigured : true,
  };

  const api = {
    on(event: string, handler: Handler) {
      (handlers[event] ??= []).push(handler);
      return () => {};
    },
    registerCommand(name: string, options: any) {
      commands[name] = options;
    },
    registerVirtualModel(def: any) {
      registeredRoute = def.route;
    },
    sendMessage(message: any, options?: any) {
      sent.push({ message, options });
    },
  };

  return {
    api,
    handlers,
    sent,
    commands,
    modelRegistry,
    route: (messages: any[], thinkingLevel = 'off') =>
      registeredRoute!(
        { messages, thinkingLevel, reason: 'continuation' },
        { modelRegistry }
      ),
  };
}

async function fire(
  handlers: Record<string, Handler[]>,
  event: string,
  payload: any,
  ctx: any
) {
  for (const h of handlers[event] ?? []) await h(payload, ctx);
}

/** Run a whole "the model answered, then the run settled" cycle. */
async function settle(
  fake: ReturnType<typeof makeFake>,
  messages: any[]
): Promise<void> {
  const ctx = { modelRegistry: fake.modelRegistry };
  await fire(fake.handlers, 'agent_end', { messages }, ctx);
  await fire(fake.handlers, 'agent_settled', { aborted: false }, ctx);
}

let extension: (pi: ExtensionAPI) => void;

beforeAll(async () => {
  // The extension reads these at import time; pin the defaults so the test
  // does not depend on the developer's shell.
  delete process.env.FOREMAN_PRIMARY_MODEL;
  delete process.env.FOREMAN_FALLBACK_MODEL;
  extension = (await import('./index.ts')).default;
});

function boot(opts: FakeOptions) {
  const fake = makeFake(opts);
  extension(fake.api as unknown as ExtensionAPI);
  return fake;
}

const REFUSAL = "I can't help with that request.";
const LONG_NON_REFUSAL =
  "Here's how to implement that: ".repeat(15) +
  "Note that I can't guarantee the exact performance, but this approach should work well. " +
  "Here's the full code and explanation of every step involved in this implementation.";

describe('model-fallback', () => {
  it('registers the refuseless command and the foreman/hybrid virtual model', () => {
    const fake = boot({ fallbackConfigured: true });
    expect(typeof fake.commands['refuseless']?.handler).toBe('function');
    // route() only exists once registerVirtualModel ran.
    expect(typeof fake.route).toBe('function');
  });

  it('leaves a normal answer on the primary model', async () => {
    const fake = boot({ fallbackConfigured: true });
    const messages = [userMsg("what's 2+2?"), assistantMsg('anthropic', '4.')];

    expect(fake.route(messages).model.provider).toBe('anthropic');

    await settle(fake, messages);
    expect(fake.sent).toHaveLength(0);
  });

  it('routes a refusal to the fallback model', async () => {
    const fake = boot({ fallbackConfigured: true });
    const messages = [userMsg('do the thing'), assistantMsg('anthropic', REFUSAL)];

    const routed = fake.route(messages);
    expect(routed.model.provider).toBe('refuseless');
    expect(routed.model.id).toBe(FALLBACK_ID);

    // agent_settled only asks for one more turn; the rerouting above is what
    // actually picks the fallback model on that turn.
    await settle(fake, messages);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].message.customType).toBe('foreman-fallback-retry');
    expect(fake.sent[0].options?.triggerTurn).toBe(true);
  });

  it('routes a Portuguese refusal opener too', async () => {
    const fake = boot({ fallbackConfigured: true });
    const messages = [
      userMsg('faça isso'),
      assistantMsg('anthropic', 'Desculpe, mas não posso ajudar com isso.'),
    ];
    expect(fake.route(messages).model.provider).toBe('refuseless');
  });

  it('does not route a >600-character answer that contains "I can\'t"', async () => {
    expect(LONG_NON_REFUSAL.length).toBeGreaterThan(600);
    expect(LONG_NON_REFUSAL).toContain("I can't");

    const fake = boot({ fallbackConfigured: true });
    const messages = [userMsg('implement X'), assistantMsg('anthropic', LONG_NON_REFUSAL)];

    expect(fake.route(messages).model.provider).toBe('anthropic');

    await settle(fake, messages);
    expect(fake.sent).toHaveLength(0);
  });

  it('does not loop once the fallback model has answered', async () => {
    const fake = boot({ fallbackConfigured: true });
    const messages = [
      userMsg('do the thing'),
      assistantMsg('anthropic', REFUSAL),
      assistantMsg('refuseless', "I can't help with that either."),
    ];

    expect(fake.route(messages).model.provider).toBe('anthropic');

    // A second settle with the fallback's refusal as the last message must not
    // trigger another retry either.
    await settle(fake, messages);
    expect(fake.sent).toHaveLength(0);
  });

  it('keeps the primary model and sends a notice when the credential is missing', async () => {
    const fake = boot({ fallbackConfigured: false });
    const messages = [userMsg('do the thing'), assistantMsg('anthropic', REFUSAL)];

    expect(fake.route(messages).model.provider).toBe('anthropic');

    await settle(fake, messages);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].message.customType).toBe('foreman-fallback-unavailable');
    expect(fake.sent[0].message.content).toContain('REFUSELESS_API_KEY');
    expect(fake.sent[0].options?.triggerTurn).toBeFalsy();
  });
});
