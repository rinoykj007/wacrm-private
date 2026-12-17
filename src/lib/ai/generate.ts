import {
  AiError,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
  type GenerateResult,
} from './types';
import {
  HANDOFF_SENTINEL,
  ORDER_CLOSE,
  ORDER_OPEN,
  START_ORDER_SENTINEL,
  aiRequestTimeoutMs,
} from './defaults';
import { generateOpenAi } from './providers/openai';
import { generateAnthropic } from './providers/anthropic';
import { generateOpenRouter } from './providers/openrouter';
import { generateGroq } from './providers/groq';

export interface GenerateArgs {
  config: AiConfig;
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string;
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[];
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 */
export async function generateReply(
  args: GenerateArgs
): Promise<GenerateResult> {
  const { config, systemPrompt, messages } = args;
  const timeoutMs = aiRequestTimeoutMs();
  const providerArgs = {
    apiKey: config.apiKey,
    model: config.model,
    systemPrompt,
    messages,
    timeoutMs,
  };

  let result: { text: string; usage: AiUsage | null };
  switch (config.provider) {
    case 'openai':
      result = await generateOpenAi(providerArgs);
      break;
    case 'anthropic':
      result = await generateAnthropic(providerArgs);
      break;
    case 'openrouter':
      result = await generateOpenRouter(providerArgs);
      break;
    case 'groq':
      result = await generateGroq(providerArgs);
      break;
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      });
  }

  return parseGeneration(result.text, result.usage);
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null
): GenerateResult {
  const handoff = raw.includes(HANDOFF_SENTINEL);

  // Pull out `[[ORDER]]{json}[[/ORDER]]`. A broken or unclosed block is
  // dropped from the text; `order` is then an empty object so the caller
  // asks the customer again instead of sending raw JSON.
  let order: unknown;
  let body = raw;
  const open = body.indexOf(ORDER_OPEN);
  if (open !== -1) {
    const close = body.indexOf(ORDER_CLOSE, open);
    const inner = body.slice(
      open + ORDER_OPEN.length,
      close === -1 ? undefined : close
    );
    try {
      order = JSON.parse(inner.trim());
    } catch {
      order = {};
    }
    body =
      body.slice(0, open) +
      (close === -1 ? '' : body.slice(close + ORDER_CLOSE.length));
  }

  const startOrder = !handoff && body.includes(START_ORDER_SENTINEL);
  const text = body
    .split(HANDOFF_SENTINEL)
    .join('')
    .split(START_ORDER_SENTINEL)
    .join('')
    .trim();
  return {
    text,
    handoff,
    ...(startOrder ? { startOrder } : {}),
    ...(order !== undefined ? { order } : {}),
    usage,
  };
}
