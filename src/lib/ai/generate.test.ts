import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateReply, parseGeneration } from './generate';
import { AiError, type AiConfig } from './types';

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response;
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe('parseGeneration', () => {
  it('flags the order sentinel and strips it from the text', () => {
    expect(parseGeneration('Sure, one sec! [[START_ORDER]]')).toEqual({
      text: 'Sure, one sec!',
      handoff: false,
      startOrder: true,
      usage: null,
    });
  });

  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      handoff: false,
      usage: null,
    });
  });

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({
      text: '',
      handoff: true,
      usage: null,
    });
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      handoff: true,
      usage: null,
    });
  });

  it('passes usage straight through', () => {
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
    expect(parseGeneration('Hi', usage)).toEqual({
      text: 'Hi',
      handoff: false,
      usage,
    });
  });
});

describe('generateReply — OpenRouter', () => {
  it('calls the OpenRouter endpoint with the slug and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Of course!' } }],
        usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await generateReply({
      config: config({
        provider: 'openrouter',
        model: 'anthropic/claude-haiku-4.5',
        apiKey: 'sk-or-test',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    });

    expect(res).toEqual({
      text: 'Of course!',
      handoff: false,
      usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
    });
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(opts.headers.Authorization).toBe('Bearer sk-or-test');
    expect(JSON.parse(opts.body).model).toBe('anthropic/claude-haiku-4.5');
  });

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          errResponse(401, { error: { message: 'No auth credentials found' } })
        )
    );
    await expect(
      generateReply({
        config: config({ provider: 'openrouter' }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 });
  });

  it('surfaces an upstream error returned with a 200 and no choices', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          okResponse({ error: { message: 'Provider returned error' } })
        )
    );
    await expect(
      generateReply({
        config: config({ provider: 'openrouter' }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    ).rejects.toThrow('Provider returned error');
  });

  it('retries once when the router answers with nothing', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: '' } }] })
      )
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'Hello there!' } }] })
      );
    vi.stubGlobal('fetch', fetchMock);
    const out = await generateReply({
      config: config({ provider: 'openrouter' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    expect(out.text).toBe('Hello there!');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('generateReply — Groq', () => {
  it('calls the Groq chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Hi! Welcome to Bell Pepper.' } }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const res = await generateReply({
      config: config({
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
        apiKey: 'gsk_test',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    expect(res.text).toBe('Hi! Welcome to Bell Pepper.');
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(opts.headers.Authorization).toBe('Bearer gsk_test');
    expect(JSON.parse(opts.body).model).toBe('llama-3.3-70b-versatile');
  });

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          errResponse(401, { error: { message: 'Invalid API Key' } })
        )
    );
    await expect(
      generateReply({
        config: config({ provider: 'groq' }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 });
  });
});

describe('generateReply — Groq rate limit retry', () => {
  // Real Response objects: the retry reads headers and clones the body.
  const rateLimit = (wait: string) =>
    new Response(
      JSON.stringify({
        error: {
          message: `Rate limit reached for model x. Please try again in ${wait}.`,
        },
      }),
      { status: 429 }
    );
  const good = () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: 'Back again!' } }] }),
      { status: 200 }
    );
  const run = () =>
    generateReply({
      config: config({ provider: 'groq', apiKey: 'gsk_test' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    });

  afterEach(() => vi.useRealTimers());

  it('waits a short rate limit out and retries once', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rateLimit('2.5s'))
      .mockResolvedValueOnce(good());
    vi.stubGlobal('fetch', fetchMock);
    const promise = run();
    await vi.advanceTimersByTimeAsync(3000);
    expect((await promise).text).toBe('Back again!');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not wait for a long rate limit', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => rateLimit('32.2s'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(run()).rejects.toMatchObject({ code: 'rate_limited' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries only once', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async () => rateLimit('1s'));
    vi.stubGlobal('fetch', fetchMock);
    const promise = run();
    const settled = expect(promise).rejects.toMatchObject({
      code: 'rate_limited',
    });
    await vi.advanceTimersByTimeAsync(5000);
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('generateReply — OpenAI', () => {
  it('calls the chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure — happy to help!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    });

    expect(res).toEqual({
      text: 'Sure — happy to help!',
      handoff: false,
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
    });
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain('api.openai.com');
    expect(opts.headers.Authorization).toBe('Bearer sk-test');
  });

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          errResponse(401, { error: { message: 'Incorrect API key' } })
        )
    );

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 });
  });

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          okResponse({ choices: [{ message: { content: '' } }] })
        )
    );
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    ).rejects.toBeInstanceOf(AiError);
  });
});

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        content: [{ type: 'text', text: 'Hi there!' }],
        usage: { input_tokens: 30, output_tokens: 6 },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    });

    // Anthropic reports input/output only — total is summed by normalizeUsage.
    expect(res).toEqual({
      text: 'Hi there!',
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
    });
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain('api.anthropic.com');
    expect(opts.headers['x-api-key']).toBe('sk-ant-x');
    expect(opts.headers['anthropic-version']).toBeTruthy();
  });

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] })
        )
    );
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    });
    expect(res.handoff).toBe(true);
    expect(res.text).toBe('');
  });

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: 'ok' }] })
      );
    vi.stubGlobal('fetch', fetchMock);

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.messages[0].role).toBe('user');
    expect(body.messages).toHaveLength(1);
  });
});

describe('parseGeneration — AI orders', () => {
  const json =
    '{"order_type":"collection","customer_name":"Sam","items":[{"name":"Veg Burger","quantity":1,"options":[]}]}';

  it('pulls the order JSON out and keeps the text', () => {
    const r = parseGeneration(`Lovely! [[ORDER]]${json}[[/ORDER]]`);
    expect(r.text).toBe('Lovely!');
    expect(r.order).toEqual(JSON.parse(json));
    expect(r.handoff).toBe(false);
  });

  it('never leaks broken JSON to the customer', () => {
    const r = parseGeneration('Done [[ORDER]]{"order_type": oops[[/ORDER]]');
    expect(r.text).toBe('Done');
    expect(r.order).toEqual({});
  });

  it('handles a block that was cut off before the closing marker', () => {
    const r = parseGeneration('Done [[ORDER]]{"order_type":"coll');
    expect(r.text).toBe('Done');
    expect(r.order).toEqual({});
  });

  it('has no order field for a normal reply', () => {
    expect(parseGeneration('Hi there')).not.toHaveProperty('order');
  });
});
