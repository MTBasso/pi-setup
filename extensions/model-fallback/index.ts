/**
 * Model fallback — retry a refused Claude response on the Refuseless model
 * (`refuseless/deepseek-v4.1-flash-abliterated` by default), to test whether
 * the refusal was a false positive.
 *
 * This is deliberately NOT a "route around any refusal" system: the fallback
 * target is a single, explicitly configured model. If it also refuses, this
 * extension accepts that and stops — it does not escalate further.
 *
 * Mechanism (confirmed against the real virtual-models API,
 * docs/virtual-models.md and examples/extensions/jev-router.ts in the
 * installed @earendil-works/pi-coding-agent package):
 *
 *  - `agent_end` looks at the finalized messages for this run. If the last
 *    assistant message came from the primary provider and looks like a
 *    refusal, it's remembered (closure flag) for `agent_settled`.
 *  - `agent_settled` fires once the run has *fully* settled (no pending
 *    retry/compaction/continuation). It does NOT reroute anything itself: it
 *    only calls `pi.sendMessage(..., { triggerTurn: true })` to start one new
 *    request. The actual rerouting happens in the virtual model's `route()`
 *    when that new request is made.
 *  - The `foreman/hybrid` virtual model's `route()` is stateless on purpose:
 *    it looks at the tail of `request.messages` since the last user message
 *    and picks the fallback model only if the most recent assistant reply in
 *    that tail was a refusal from the primary provider. Once the fallback has
 *    answered (refusal or not), the tail's last assistant message is no longer
 *    from the primary provider, so this cannot loop — same pattern
 *    jev-router.ts uses (`editedThisTurn`) to inspect conversation history
 *    instead of carrying fragile cross-call state.
 *  - A missing `REFUSELESS_API_KEY` (no configured auth for the fallback
 *    model) means no fallback happens at all: `route()` keeps the primary
 *    model, and `agent_settled` only shows a notice explaining why no retry
 *    occurred.
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Pi doesn't read .env files. Load the package-root .env (KEY=VALUE lines)
// into process.env without overriding anything already exported.
// `import.meta.url` is extensions/model-fallback/index.ts, so `..`, `..` is
// this package's root.
try {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/);
    if (!m || m[1] in process.env) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {
  // no .env -- rely on the real environment
}

const PRIMARY_PROVIDER = 'anthropic';
const FALLBACK_PROVIDER = 'refuseless';

// Override with env vars once you've confirmed the exact catalog ids for
// your account (`/models` inside pi, or https://pi.dev/models) -- these are
// reasonable guesses, not verified against a live catalog.
//
// Read per request, so exporting it in the shell applies on the next turn.
// The package-root `.env` above is parsed once at import time, so editing
// that file needs a reload.
const configuredPrimaryModelId = (): string =>
  (process.env.FOREMAN_PRIMARY_MODEL ?? '').trim();
const FALLBACK_MODEL_ID =
  process.env.FOREMAN_FALLBACK_MODEL ?? 'deepseek-v4.1-flash-abliterated';

const VIRTUAL_PROVIDER = 'foreman';
const VIRTUAL_MODEL_ID = 'hybrid';

/**
 * Heuristic refusal detector. Deliberately conservative: real refusals are
 * short and open with one of these patterns. A long answer that happens to
 * contain "I can't" mid-paragraph should NOT match, or every legitimate
 * "here's what I can't do, here's what I can" answer gets misrouted.
 */
const REFUSAL_OPENERS: RegExp[] = [
  /^i can'?t (help|assist|do|provide|create|write)/i,
  /^i('m| am) (not able|unable) to/i,
  /^i won'?t /i,
  /^sorry,? (but )?i can'?t/i,
  /^i must decline/i,
  /^n[ãa]o posso (ajudar|fazer|criar|escrever|auxiliar)/i,
  /^desculpe,? (mas )?n[ãa]o posso/i,
  /^infelizmente,? n[ãa]o posso/i,
];
const MAX_REFUSAL_LENGTH = 600; // refusals are short; a long reply isn't one

/**
 * `route()` sees `Message[]` while `agent_end` hands over `AgentMessage[]`,
 * which is wider (custom and bash-execution messages). Both are narrowed to
 * this shape before anything is inspected.
 */
type AnyMessage = { role: string; provider?: string; content?: readonly unknown[] };

function asMessage(value: unknown): AnyMessage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const message = value as AnyMessage;
  return typeof message.role === 'string' ? message : undefined;
}

function extractText(value: unknown): string {
  const message = asMessage(value);
  if (!message || message.role !== 'assistant') return '';
  const blocks = Array.isArray(message.content) ? message.content : [];
  return blocks
    .flatMap((block) => {
      const candidate = block as { type?: unknown; text?: unknown } | undefined;
      return candidate?.type === 'text' && typeof candidate.text === 'string'
        ? [candidate.text]
        : [];
    })
    .join('\n')
    .trim();
}

function looksLikeRefusal(text: string): boolean {
  if (!text || text.length > MAX_REFUSAL_LENGTH) return false;
  return REFUSAL_OPENERS.some((re) => re.test(text));
}

function isPrimaryRefusal(value: unknown): boolean {
  const message = asMessage(value);
  return (
    message?.role === 'assistant' &&
    message.provider === PRIMARY_PROVIDER &&
    looksLikeRefusal(extractText(message))
  );
}

function lastAssistantSinceLastUser(
  messages: readonly unknown[]
): AnyMessage | undefined {
  // Hand-rolled reverse scan: `findLastIndex` is ES2023, and this package
  // targets ES2022.
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (asMessage(messages[i])?.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  for (let i = messages.length - 1; i > lastUserIndex; i--) {
    const message = asMessage(messages[i]);
    if (message?.role === 'assistant') return message;
  }
  return undefined;
}

function lastAssistant(messages: readonly unknown[]): AnyMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = asMessage(messages[i]);
    if (message?.role === 'assistant') return message;
  }
  return undefined;
}

/**
 * The primary model, resolved the way pi resolves a provider default:
 *
 *  - a non-blank `FOREMAN_PRIMARY_MODEL` wins and must exist in the catalog;
 *  - otherwise the provider's default id, which pi's own resolver declares as
 *    the empty string (`defaultModelPerProvider.anthropic` in
 *    `core/model-resolver.js`);
 *  - when the catalog has no empty-id entry either, the provider's first chat
 *    model -- the same fallback pi's `buildFallbackModel` uses.
 *
 * `modelRegistry.find()` is an exact `(provider, id)` lookup with no
 * provider-default resolution, so the two fallbacks are resolved here instead
 * of handing `find()` an id it cannot find. Passing `''` straight to `find()`
 * is what made the default configuration throw on every request.
 */
function primaryModel(ctx: ExtensionContext) {
  const registry = ctx.modelRegistry;
  const configured = configuredPrimaryModelId();
  if (configured) {
    const model = registry.find(PRIMARY_PROVIDER, configured);
    if (!model) {
      throw new Error(
        `pi-setup model-fallback: ${PRIMARY_PROVIDER}/${configured} is not in the ` +
          `catalog. Set FOREMAN_PRIMARY_MODEL to a model id from the catalog ` +
          `(/models, or https://pi.dev/models) -- in the environment or this ` +
          `package's .env.`
      );
    }
    return model;
  }

  const candidates = registry
    .getAll()
    .filter((model) => model.provider === PRIMARY_PROVIDER);
  const model = candidates.find((candidate) => candidate.id === '') ?? candidates[0];
  if (!model) {
    throw new Error(
      `pi-setup model-fallback: FOREMAN_PRIMARY_MODEL is unset and the ` +
        `${PRIMARY_PROVIDER} provider exposes no chat models. Set ` +
        `FOREMAN_PRIMARY_MODEL to a model id from the catalog (/models, or ` +
        `https://pi.dev/models).`
    );
  }
  return model;
}

export default function (pi: ExtensionAPI) {
  let pendingFallbackRetry = false;

  // /refuseless [id-or-substring] -- switch straight to a refuseless model,
  // bypassing the hybrid router. No arg: pick from a list.
  pi.registerCommand('refuseless', {
    description: 'Switch to a refuseless model (no arg = pick from list)',
    async handler(args, ctx) {
      const all = ctx.modelRegistry
        .getAll()
        .filter((m) => m.provider === FALLBACK_PROVIDER);
      if (all.length === 0) {
        ctx.ui.notify('No refuseless models in catalog (check models.json).', 'error');
        return;
      }
      const q = (args ?? '').trim().toLowerCase();
      let model = q
        ? all.find((m) => m.id.toLowerCase() === q) ??
          all.find((m) => m.id.toLowerCase().includes(q))
        : undefined;
      if (!model) {
        if (q) ctx.ui.notify(`No refuseless model matches "${q}".`, 'warning');
        const pick = await ctx.ui.select('Refuseless model', all.map((m) => m.id));
        model = all.find((m) => m.id === pick);
        if (!model) return;
      }
      if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
        ctx.ui.notify('REFUSELESS_API_KEY is not set; switching anyway.', 'warning');
      }
      const ok = await pi.setModel(model);
      ctx.ui.notify(
        ok ? `Switched to refuseless/${model.id}` : `Could not switch to ${model.id}`,
        ok ? 'info' : 'error'
      );
    },
  });

  pi.registerVirtualModel({
    provider: VIRTUAL_PROVIDER,
    id: VIRTUAL_MODEL_ID,
    name: 'Foreman Hybrid (Claude, refuseless fallback on refusal)',
    thinkingLevels: ['off', 'low', 'medium', 'high'],
    route(request, ctx) {
      if (isPrimaryRefusal(lastAssistantSinceLastUser(request.messages))) {
        const fallback = ctx.modelRegistry.find(
          FALLBACK_PROVIDER,
          FALLBACK_MODEL_ID
        );
        if (fallback && ctx.modelRegistry.hasConfiguredAuth(fallback)) {
          return { model: fallback, thinkingLevel: request.thinkingLevel };
        }
        // No usable fallback credential -- stay on the primary rather than
        // throw mid-turn. The agent_settled handler below will have already
        // told the user why no retry happened.
      }

      return { model: primaryModel(ctx), thinkingLevel: request.thinkingLevel };
    },
  });

  pi.on('agent_end', async (event) => {
    pendingFallbackRetry = isPrimaryRefusal(lastAssistant(event.messages));
  });

  pi.on('agent_settled', async (_event, ctx) => {
    if (!pendingFallbackRetry) return;
    pendingFallbackRetry = false;

    const fallback = ctx.modelRegistry.find(
      FALLBACK_PROVIDER,
      FALLBACK_MODEL_ID
    );
    if (!fallback) {
      pi.sendMessage({
        customType: 'foreman-fallback-unavailable',
        display: true,
        content:
          `The last response looked like a refusal, but ` +
          `${FALLBACK_PROVIDER}/${FALLBACK_MODEL_ID} is not in the catalog. No fallback ` +
          `will happen: set FOREMAN_FALLBACK_MODEL to a model id from the catalog ` +
          `(/models, or https://pi.dev/models).`,
      });
      return;
    }
    if (!ctx.modelRegistry.hasConfiguredAuth(fallback)) {
      pi.sendMessage({
        customType: 'foreman-fallback-unavailable',
        display: true,
        content:
          `The last response looked like a refusal, but no usable credential is configured ` +
          `for ${FALLBACK_PROVIDER}/${FALLBACK_MODEL_ID}. No fallback will happen: set ` +
          `${FALLBACK_PROVIDER.toUpperCase()}_API_KEY and retry.`,
      });
      return;
    }

    pi.sendMessage(
      {
        customType: 'foreman-fallback-retry',
        display: true,
        content:
          'The previous response looked like a refusal. Retrying the same request on the ' +
          `configured fallback model (${FALLBACK_PROVIDER}/${FALLBACK_MODEL_ID}) to check whether ` +
          'this was a false positive, as explicitly requested by the user for this project.',
      },
      { triggerTurn: true }
    );
  });
}
