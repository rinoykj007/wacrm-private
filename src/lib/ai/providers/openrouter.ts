import { AiError, type ProviderResult } from '../types';
import { MAX_OUTPUT_TOKENS } from '../defaults';
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared';

// OpenRouter speaks the OpenAI Chat Completions format, so one key reaches
// many models. The model is an OpenRouter slug such as
// "anthropic/claude-haiku-4.5".
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

interface OpenRouterResponse {
  choices?: { message?: { content?: string } }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string };
}

/**
 * Call OpenRouter's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateOpenRouter(
  args: ProviderArgs
): Promise<ProviderResult> {
  try {
    return await callOpenRouter(args);
  } catch (err) {
    // Routers such as "openrouter/free" sometimes land on a model that
    // answers with nothing. A second call usually picks another one.
    if (err instanceof AiError && err.code === 'empty_response') {
      return callOpenRouter(args);
    }
    throw err;
  }
}

async function callOpenRouter(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args;

  let res: Response;
  try {
    res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...mergeConsecutive(messages),
        ],
        max_tokens: MAX_OUTPUT_TOKENS,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) {
    throw await providerHttpError('OpenRouter', res);
  }

  const data = (await res
    .json()
    .catch(() => null)) as OpenRouterResponse | null;
  const text = data?.choices?.[0]?.message?.content;
  if (!text || typeof text !== 'string' || !text.trim()) {
    // OpenRouter can answer 200 with an `error` body when the upstream
    // model fails; surface it instead of a bare "empty response".
    const detail = data?.error?.message;
    throw new AiError(
      detail
        ? `OpenRouter: ${detail}`
        : 'OpenRouter returned an empty response.',
      { code: 'empty_response' }
    );
  }
  const usage = normalizeUsage({
    prompt: data?.usage?.prompt_tokens,
    completion: data?.usage?.completion_tokens,
    total: data?.usage?.total_tokens,
  });
  return { text, usage };
}
