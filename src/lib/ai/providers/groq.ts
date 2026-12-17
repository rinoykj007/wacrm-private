import { AiError, type ProviderResult } from '../types';
import { MAX_OUTPUT_TOKENS } from '../defaults';
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared';

// Groq serves open models (Llama, GPT-OSS, ...) on very fast hardware and
// speaks the OpenAI Chat Completions format. The model is a Groq model id
// such as "llama-3.3-70b-versatile".
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

interface GroqResponse {
  choices?: { message?: { content?: string } }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string };
}

/** Longest we wait for a rate limit to clear before giving up. */
const MAX_RETRY_WAIT_MS = 15_000;

/**
 * How long Groq asks us to wait after a 429, in ms: the Retry-After
 * header, else "try again in 12.3s" from the message. Null if unknown.
 */
export async function groqRetryDelayMs(res: Response): Promise<number | null> {
  const header = Number(res.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return Math.ceil(header * 1000);
  const body = await res
    .clone()
    .text()
    .catch(() => '');
  const m = /try again in (?:(\d+)m)?\s*(\d+(?:\.\d+)?)s/i.exec(body);
  if (!m) return null;
  return Math.ceil((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000);
}

/**
 * Call Groq's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateGroq(
  args: ProviderArgs
): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args;

  const send = () =>
    fetch(GROQ_URL, {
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

  let res: Response;
  try {
    res = await send();
    // The free tier limits tokens per minute. If the wait is short, wait
    // it out once so the customer gets a reply instead of silence.
    if (res.status === 429) {
      const wait = await groqRetryDelayMs(res);
      if (wait !== null && wait <= MAX_RETRY_WAIT_MS) {
        await new Promise((resolve) => setTimeout(resolve, wait + 250));
        res = await send();
      }
    }
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) {
    throw await providerHttpError('Groq', res);
  }

  const data = (await res.json().catch(() => null)) as GroqResponse | null;
  const text = data?.choices?.[0]?.message?.content;
  if (!text || typeof text !== 'string' || !text.trim()) {
    const detail = data?.error?.message;
    throw new AiError(
      detail ? `Groq: ${detail}` : 'Groq returned an empty response.',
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
