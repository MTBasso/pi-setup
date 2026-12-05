/**
 * Tests for the `foreman/hybrid` refusal-fallback extension.
 *
 * Same spirit as the other extensions' tests: the real `route()` /
 * `agent_end` / `agent_settled` logic runs against a faked `ExtensionAPI` and
 * a faked `modelRegistry` — no live pi session and no live model call.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

const FALLBACK_ID = 'deepseek-v4.1-flash-abliterated';
/**
 * Id of the fake catalog's primary model. Empty by default: pi's own resolver
 * declares the `anthropic` provider default as the empty id
 * (`defaultModelPerProvider` in `core/model-resolver.js`).
 */
const PRIMARY_ID = '';

function assistantMsg(provider: string, text: string) {
  return { role: 'assistant', provider, content: [{ type: 'text', text }] };
}

function userMsg(text: string) {
  return { role: 'user', content: text };
}

interface FakeOptions {
  /** Whether the fallback provider has a usable credential configured. */
  fallbackConfigured: boolean;
  /**
   * Ids of the `anthropic` catalog entries, in catalog order. `''` is the
   * empty-id default entry; `[]` means the provider exposes no chat models.
   */
  primaryIds?: string[];
  /** Ids of the `refuseless` catalog entries; `[]` = the fallback id is unknown. */
  fallbackIds?: string[];
}

function makeFake(opts: FakeOptions) {
  const handlers: Record<string, Handler[]> = {};
  const sent: Array<{ message: any; options?: any }> = [];
  const commands: Record<string, any> = {};
  let registeredRoute: ((req: any, ctx: any) => any) | undefined;

  const primaryIds = opts.primaryIds ?? [PRIMARY_ID];
  const fallbackIds = opts.fallbackIds ?? [FALLBACK_ID];
  const anthropicModels = primaryIds.map((id) => ({
    api: 'anthropic',
    provider: 'anthropic',
    id,
  }));
  const refuselessModels = fallbackIds.map((id) => ({
    api: 'openai-completions',
    provider: 'refuseless',
    id,
  }));
  const catalog: Record<string, Record<string, any>> = {
    anthropic: Object.fromEntries(anthropicModels.map((m) => [m.id, m])),
    refuseless: Object.fromEntries(refuselessModels.map((m) => [m.id, m])),
  };

  /** Every `(provider, id)` the extension asked the registry for. */
  const findCalls: Array<[string, string]> = [];

  const modelRegistry = {
    find: (provider: string, id: string) => {
      findCalls.push([provider, id]);
      return catalog[provider]?.[id];
    },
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
    findCalls,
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
  // The extension reads the primary id on every request and the fallback id at
  // import time; pin both so the suite does not depend on the developer's
  // shell or on the package .env. `''` (not `delete`) matters: the import-time
  // .env loader skips keys that already exist, so a package .env cannot set
  // the primary id behind the tests' back.
  process.env.FOREMAN_PRIMARY_MODEL = '';
  delete process.env.FOREMAN_FALLBACK_MODEL;
  extension = (await import('./index.ts')).default;
});

afterEach(() => {
  process.env.FOREMAN_PRIMARY_MODEL = '';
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

  it('names FOREMAN_FALLBACK_MODEL when the fallback id is not in the catalog', async () => {
    const fake = boot({ fallbackConfigured: true, fallbackIds: [] });
    const messages = [userMsg('do the thing'), assistantMsg('anthropic', REFUSAL)];

    // No fallback model to route to: the primary model keeps serving.
    expect(fake.route(messages).model.provider).toBe('anthropic');

    await settle(fake, messages);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].message.customType).toBe('foreman-fallback-unavailable');
    expect(fake.sent[0].message.content).toContain('FOREMAN_FALLBACK_MODEL');
    expect(fake.sent[0].message.content).not.toContain('REFUSELESS_API_KEY');
  });

  it('uses the provider empty-id default entry when FOREMAN_PRIMARY_MODEL is unset', () => {
    const fake = boot({ fallbackConfigured: true });
    const messages = [userMsg('hi'), assistantMsg('anthropic', 'hello')];

    expect(fake.route(messages).model.provider).toBe('anthropic');
    expect(fake.route(messages).model.id).toBe('');
  });

  it('falls back to the provider first chat model when the catalog has no empty-id entry', () => {
    // A catalog where every model has an explicit id: pi's own resolver falls
    // back to the provider's first chat model, and so does this router.
    const fake = boot({
      fallbackConfigured: true,
      primaryIds: ['newest-model', 'older-model'],
    });
    const messages = [userMsg('hi'), assistantMsg('anthropic', 'hello')];

    expect(fake.route(messages).model.id).toBe('newest-model');
  });

  it('treats a whitespace-only FOREMAN_PRIMARY_MODEL as unset', () => {
    const fake = boot({ fallbackConfigured: true });
    process.env.FOREMAN_PRIMARY_MODEL = '   ';
    const messages = [userMsg('hi'), assistantMsg('anthropic', 'hello')];

    expect(fake.route(messages).model.id).toBe('');
  });

  it('throws when the provider exposes no chat models at all', () => {
    const fake = boot({ fallbackConfigured: true, primaryIds: [] });
    const messages = [userMsg('hi'), assistantMsg('anthropic', 'hello')];

    expect(() => fake.route(messages)).toThrow(/FOREMAN_PRIMARY_MODEL is unset/);
    expect(() => fake.route(messages)).toThrow(/exposes no chat models/);
  });

  it('uses FOREMAN_PRIMARY_MODEL when it is set', () => {
    const fake = boot({
      fallbackConfigured: true,
      primaryIds: ['explicit-model', ''],
    });
    process.env.FOREMAN_PRIMARY_MODEL = 'explicit-model';
    const messages = [userMsg('hi'), assistantMsg('anthropic', 'hello')];

    expect(fake.route(messages).model.id).toBe('explicit-model');
    expect(fake.findCalls).toContainEqual(['anthropic', 'explicit-model']);
  });

  it('names FOREMAN_PRIMARY_MODEL when the configured id is not in the catalog', () => {
    const fake = boot({ fallbackConfigured: true });
    process.env.FOREMAN_PRIMARY_MODEL = 'no-such-model';
    const messages = [userMsg('hi'), assistantMsg('anthropic', 'hello')];

    expect(() => fake.route(messages)).toThrow(
      /anthropic\/no-such-model is not in the catalog[\s\S]*FOREMAN_PRIMARY_MODEL/
    );
  });
});
