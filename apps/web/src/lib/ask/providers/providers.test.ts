import { describe, expect, it, vi } from 'vitest';
import { AskError } from '../types.ts';
import type { ChatMessage, LlmRequest } from '../types.ts';
import { createAnthropicProvider, parseAnthropicResponse, supportsEffort, toAnthropicMessages } from './anthropic.ts';
import { mapProviderError } from './errors.ts';
import { createOpenAiCompatibleProvider, parseOpenAiResponse, tokenLimitParam, toOpenAiMessages } from './openaiCompatible.ts';
import { createProvider } from './index.ts';
import { DEFAULT_ASK_SETTINGS } from '../types.ts';

const KEY = 'sk-test-0123456789abcdefghij';

const tools = [{
  name: 'find_objects',
  description: 'Search.',
  inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } }, required: ['query'] },
}];

const request = (overrides: Partial<LlmRequest> = {}): LlmRequest => ({
  system: 'SYSTEM PROMPT',
  tools,
  messages: [{ role: 'user', content: 'Where does it come from?' }],
  maxOutputTokens: 1_200,
  ...overrides,
});

const fakeAnthropic = (response: unknown) => {
  const create = vi.fn(async () => response);
  return { client: { messages: { create } }, create };
};

describe('Anthropic adapter', () => {
  it('sends tools, a cached system prompt, a cache breakpoint on the newest message, and low effort', async () => {
    const { client, create } = fakeAnthropic({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
    const provider = await createAnthropicProvider({ apiKey: KEY, model: 'claude-haiku-5-5', client });
    await provider.complete(request());

    const params = (create.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(params.model).toBe('claude-haiku-5-5');
    expect(params.max_tokens).toBe(1_200);
    expect(params.system).toEqual([{ type: 'text', text: 'SYSTEM PROMPT', cache_control: { type: 'ephemeral' } }]);
    expect(params.tools).toEqual([{ name: 'find_objects', description: 'Search.', input_schema: tools[0]!.inputSchema }]);
    expect(params.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Where does it come from?', cache_control: { type: 'ephemeral' } }] }]);
    expect(params.output_config).toEqual({ effort: 'low' });
    // Never a forced tool choice, a thinking override, or sampling parameters.
    expect(params).not.toHaveProperty('tool_choice');
    expect(params).not.toHaveProperty('thinking');
    expect(params).not.toHaveProperty('temperature');
    expect(JSON.stringify(params)).not.toContain(KEY);
  });

  it('keeps the tool definitions on the final round and only forbids calling them', async () => {
    // Anthropic returns a 400 for tool_use or tool_result blocks in the history without tool definitions.
    const { client, create } = fakeAnthropic({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: {} });
    const provider = await createAnthropicProvider({ apiKey: KEY, model: 'claude-haiku-5-5', client });
    await provider.complete(request({
      toolChoice: 'none',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tu_1', name: 'find_objects', input: { query: 'x' } }] },
        { role: 'tool', results: [{ callId: 'tu_1', name: 'find_objects', content: '{}', isError: false }] },
        { role: 'user', content: 'Answer now.' },
      ],
    }));
    const params = (create.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(params.tools).toHaveLength(1);
    expect(params.tool_choice).toEqual({ type: 'none' });
    expect(JSON.stringify(params.messages)).toContain('tool_result');

    // An ordinary round carries no tool_choice, so it can never be a forced one.
    const ordinary = fakeAnthropic({ content: [], stop_reason: 'end_turn', usage: {} });
    await (await createAnthropicProvider({ apiKey: KEY, model: 'claude-haiku-5-5', client: ordinary.client })).complete(request());
    expect((ordinary.create.mock.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty('tool_choice');
  });

  it('omits tools when there are none (a plain connection test)', async () => {
    const { client, create } = fakeAnthropic({ content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn', usage: {} });
    const provider = await createAnthropicProvider({ apiKey: KEY, model: 'claude-haiku-5-5', client });
    await provider.complete(request({ tools: [] }));
    expect((create.mock.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty('tools');
  });

  it('sends effort only to models and routes known to accept it', async () => {
    expect(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-4-6', 'claude-opus-4-8', 'claude-fable-5-2'].map(supportsEffort))
      .toEqual([true, true, true, true, true, true]);
    expect(['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-3-5-sonnet', 'gpt-4o', 'llama3'].map(supportsEffort))
      .toEqual([false, false, false, false, false]);

    const old = fakeAnthropic({ content: [], stop_reason: 'end_turn', usage: {} });
    await (await createAnthropicProvider({ apiKey: KEY, model: 'claude-sonnet-4-5', client: old.client })).complete(request());
    expect((old.create.mock.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty('output_config');

    // A gateway may reject parameters it does not know, so the gateway path stays minimal.
    const gateway = fakeAnthropic({ content: [], stop_reason: 'end_turn', usage: {} });
    await (await createAnthropicProvider({ apiKey: KEY, model: 'claude-haiku-5-5', baseUrl: 'https://llm.example.com', client: gateway.client })).complete(request());
    expect((gateway.create.mock.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty('output_config');
  });

  it('replays tool use and results in the shape the Messages API requires', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'Looking', toolCalls: [{ id: 'tu_1', name: 'find_objects', input: { query: 'x' } }] },
      { role: 'tool', results: [{ callId: 'tu_1', name: 'find_objects', content: '{"ok":true}', isError: false }, { callId: 'tu_2', name: 'list_gaps', content: '{"error":"x"}', isError: true }] },
    ];
    const converted = toAnthropicMessages(messages);
    expect(converted[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Looking' }, { type: 'tool_use', id: 'tu_1', name: 'find_objects', input: { query: 'x' } }] });
    expect(converted[2]!.role).toBe('user');
    expect(converted[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'tu_1', content: '{"ok":true}' },
      { type: 'tool_result', tool_use_id: 'tu_2', content: '{"error":"x"}', is_error: true, cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('passes the provider-native assistant blocks back unchanged (thinking blocks must survive a tool loop)', () => {
    const raw = [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 'tu_1', name: 'find_objects', input: {} }];
    const converted = toAnthropicMessages([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tu_1', name: 'find_objects', input: {} }], raw },
      { role: 'tool', results: [{ callId: 'tu_1', name: 'find_objects', content: '{}', isError: false }] },
    ]);
    expect(converted[1]!.content).toEqual(raw);
  });

  it('reads text, tool calls, stop reason, and usage including cache reads and writes', () => {
    const turn = parseAnthropicResponse({
      content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }, { type: 'tool_use', id: 'tu_1', name: 'trace_field', input: { object: 'A', field: 'b' } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 300 },
    });
    expect(turn.text).toBe('Hello world');
    expect(turn.toolCalls).toEqual([{ id: 'tu_1', name: 'trace_field', input: { object: 'A', field: 'b' } }]);
    expect(turn.stopReason).toBe('tool_use');
    expect(turn.usage).toEqual({ inputTokens: 120, outputTokens: 40, cachedInputTokens: 2_000, cacheWriteTokens: 300 });
    expect(parseAnthropicResponse({ content: [], stop_reason: 'refusal' }).stopReason).toBe('refusal');
    expect(parseAnthropicResponse({ content: [], stop_reason: 'max_tokens' }).stopReason).toBe('max_tokens');
    expect(parseAnthropicResponse(null).text).toBe('');
  });

  it('turns SDK failures into readable errors with the key scrubbed out', async () => {
    const failing = { messages: { create: async () => { throw Object.assign(new Error(`401 invalid x-api-key ${KEY}`), { status: 401 }); } } };
    const provider = await createAnthropicProvider({ apiKey: KEY, model: 'claude-haiku-5-5', client: failing });
    const error = await provider.complete(request()).catch((caught: unknown) => caught) as AskError;
    expect(error).toBeInstanceOf(AskError);
    expect(error.code).toBe('auth');
    expect(JSON.stringify({ message: error.message, hint: error.hint })).not.toContain(KEY);
  });
});

describe('OpenAI-compatible adapter', () => {
  const fakeOpenAi = (response: unknown) => {
    const create = vi.fn(async () => response);
    return { client: { chat: { completions: { create } } }, create };
  };

  it('uses the right token-limit parameter for the provider', () => {
    expect(tokenLimitParam('https://api.openai.com/v1')).toBe('max_completion_tokens');
    expect(tokenLimitParam('https://my-resource.openai.azure.com/openai/v1')).toBe('max_completion_tokens');
    expect(tokenLimitParam('http://localhost:11434/v1')).toBe('max_tokens');
    expect(tokenLimitParam('https://gateway.example.com/v1')).toBe('max_tokens');
    expect(tokenLimitParam('not a url')).toBe('max_tokens');
  });

  it('sends the system prompt first, tools as functions, and the key nowhere in the body', async () => {
    const { client, create } = fakeOpenAi({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    const provider = await createOpenAiCompatibleProvider({ apiKey: KEY, model: 'gpt-x', baseUrl: 'http://localhost:11434/v1', client });
    await provider.complete(request());

    const params = (create.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(params.model).toBe('gpt-x');
    expect(params.max_tokens).toBe(1_200);
    expect(params).not.toHaveProperty('max_completion_tokens');
    expect(params.messages[0]).toEqual({ role: 'system', content: 'SYSTEM PROMPT' });
    expect(params.tools[0]).toEqual({ type: 'function', function: { name: 'find_objects', description: 'Search.', parameters: tools[0]!.inputSchema } });
    expect(JSON.stringify(params)).not.toContain(KEY);
  });

  it('passes the chosen depth to the models that take it, and to no others', async () => {
    const send = async (baseUrl: string, model: string, effort: 'low' | 'medium' | 'high') => {
      const { client, create } = fakeOpenAi({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      const provider = await createOpenAiCompatibleProvider({ apiKey: KEY, model, baseUrl, client });
      await provider.complete(request({ effort }));
      return (create.mock.calls[0] as unknown as [Record<string, any>])[0];
    };
    const reasoning = await send('https://api.openai.com/v1', 'gpt-5-mini', 'high');
    expect(reasoning.reasoning_effort).toBe('high');
    // Reasoning tokens count against the limit, so the answer is given room beyond them.
    expect(reasoning.max_completion_tokens).toBeGreaterThan(1_200);
    expect((await send('https://api.openai.com/v1', 'gpt-4.1-mini', 'high'))).not.toHaveProperty('reasoning_effort');
    expect((await send('http://localhost:11434/v1', 'gpt-5-mini', 'high'))).not.toHaveProperty('reasoning_effort');
    expect((await send('https://example.com/v1', 'o3-mini', 'high'))).not.toHaveProperty('reasoning_effort');
  });

  it('forbids tool calls on the final round without dropping the definitions', async () => {
    const { client, create } = fakeOpenAi({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] });
    const provider = await createOpenAiCompatibleProvider({ apiKey: KEY, model: 'gpt-x', baseUrl: 'https://api.openai.com/v1', client });
    await provider.complete(request({ toolChoice: 'none' }));
    const params = (create.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(params.tools).toHaveLength(1);
    expect(params.tool_choice).toBe('none');
    expect(params.max_completion_tokens).toBe(1_200);
  });

  it('maps tool calls and results into assistant tool_calls and tool messages', () => {
    const converted = toOpenAiMessages('SYS', [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'find_objects', input: { query: 'x' } }] },
      { role: 'tool', results: [{ callId: 'c1', name: 'find_objects', content: '{"ok":1}', isError: false }] },
    ]);
    expect(converted[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_objects', arguments: '{"query":"x"}' } }],
    });
    expect(converted[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"ok":1}' });
  });

  it('parses tool calls, flags malformed arguments, and separates cached tokens from paid input', () => {
    const turn = parseOpenAiResponse({
      choices: [{
        finish_reason: 'tool_calls',
        message: { content: null, tool_calls: [
          { id: 'a', function: { name: 'find_objects', arguments: '{"query":"order"}' } },
          { id: 'b', function: { name: 'list_gaps', arguments: '{not json' } },
          { function: { name: 'describe_object', arguments: '[1,2]' } },
          { id: 'd', function: { arguments: '{}' } },
        ] },
      }],
      usage: { prompt_tokens: 2_500, completion_tokens: 90, prompt_tokens_details: { cached_tokens: 2_000 } },
    });
    expect(turn.stopReason).toBe('tool_use');
    expect(turn.toolCalls).toEqual([
      { id: 'a', name: 'find_objects', input: { query: 'order' } },
      { id: 'b', name: 'list_gaps', input: {}, malformed: true },
      { id: 'call_2', name: 'describe_object', input: {}, malformed: true },
    ]);
    expect(turn.usage).toEqual({ inputTokens: 500, outputTokens: 90, cachedInputTokens: 2_000, cacheWriteTokens: 0 });
    expect(parseOpenAiResponse({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }).stopReason).toBe('max_tokens');
    expect(parseOpenAiResponse({ choices: [{ message: { content: 'x' }, finish_reason: 'content_filter' }] }).stopReason).toBe('refusal');
    expect(parseOpenAiResponse(undefined).text).toBe('');
  });
});

describe('provider errors', () => {
  const asError = (status: number | undefined, message = '', name = 'Error') =>
    mapProviderError(Object.assign(new Error(message), status === undefined ? {} : { status }, { name }), KEY, 'my-model');

  it.each([
    [401, 'auth'], [403, 'auth'], [404, 'model'], [429, 'rate-limit'], [413, 'context'], [500, 'provider'], [503, 'provider'],
  ])('maps status %s to %s', (status, code) => {
    expect(asError(status).code).toBe(code);
  });

  it('recognises an oversized prompt, a lost connection, and a cancellation', () => {
    expect(asError(400, 'prompt is too long: 250000 tokens').code).toBe('context');
    expect(asError(400, 'something else wrong').code).toBe('provider');
    const network = mapProviderError(new TypeError('Failed to fetch'), KEY, 'm');
    expect(network.code).toBe('network');
    expect(network.hint).toMatch(/CORS/);
    expect(asError(undefined, '', 'AbortError').code).toBe('aborted');
    expect(asError(undefined, '', 'APIUserAbortError').code).toBe('aborted');
  });

  it('names the model when it is not found and never leaks the key', () => {
    expect(asError(404).message).toContain('"my-model"');
    const leaky = asError(400, `bad request for ${KEY} with Bearer abcdefghijklmnop`);
    expect(`${leaky.message} ${leaky.hint}`).not.toContain(KEY);
    expect(`${leaky.message} ${leaky.hint}`).not.toContain('abcdefghijklmnop');
  });

  it('passes an AskError through untouched', () => {
    const original = new AskError('budget', 'x');
    expect(mapProviderError(original, KEY, 'm')).toBe(original);
  });
});

describe('createProvider', () => {
  const base = { ...DEFAULT_ASK_SETTINGS, enabled: true };

  it('requires a key for a hosted provider but not for a model on this computer', async () => {
    await expect(createProvider(base, null)).rejects.toMatchObject({ code: 'no-key' });
    await expect(createProvider({ ...base, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'm' }, null)).rejects.toMatchObject({ code: 'no-key' });
    const local = await createProvider({ ...base, provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'llama3' }, null);
    expect(local.id).toBe('openai-compatible');
  });

  it('never sends a key to a provider or address it was not saved for', async () => {
    const saved = { ...base, provider: 'openai-compatible' as const, baseUrl: 'https://api.openai.com/v1', model: 'm', keyScope: 'anthropic|api.anthropic.com' };
    await expect(createProvider(saved, KEY)).rejects.toMatchObject({ code: 'no-key', message: expect.stringMatching(/different provider or address/) });
    await expect(createProvider({ ...base, keyScope: 'openai-compatible|api.openai.com' }, KEY)).rejects.toMatchObject({ code: 'no-key' });
    // The same provider and address is fine, and so is a key saved before scopes existed.
    expect((await createProvider({ ...saved, keyScope: 'openai-compatible|api.openai.com' }, KEY)).id).toBe('openai-compatible');
    expect((await createProvider({ ...saved, keyScope: '' }, KEY)).id).toBe('openai-compatible');
    // A model on this computer needs no key, so a stray one is simply not sent.
    expect((await createProvider({ ...saved, baseUrl: 'http://localhost:11434/v1' }, KEY)).id).toBe('openai-compatible');
  });

  it('asks for a model name instead of guessing one', async () => {
    await expect(createProvider({ ...base, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: '' }, KEY)).rejects.toMatchObject({ code: 'model' });
    await expect(createProvider({ ...base, model: '   ' }, KEY)).rejects.toMatchObject({ code: 'model' });
  });

  it('rejects an unsafe or missing base URL before any request', async () => {
    await expect(createProvider({ ...base, provider: 'openai-compatible', baseUrl: '', model: 'm' }, KEY)).rejects.toMatchObject({ code: 'provider' });
    await expect(createProvider({ ...base, provider: 'openai-compatible', baseUrl: 'http://api.example.com/v1', model: 'm' }, KEY)).rejects.toMatchObject({ code: 'provider' });
    await expect(createProvider({ ...base, provider: 'anthropic', baseUrl: 'ftp://x', model: 'm' }, KEY)).rejects.toMatchObject({ code: 'provider' });
  });
});

describe('anthropic depth', () => {
  it('sends the chosen effort to models that accept it, and low when none is chosen', async () => {
    const send = async (effort: 'low' | 'medium' | 'high' | undefined) => {
      const { client, create } = fakeAnthropic({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
      const provider = await createAnthropicProvider({ apiKey: KEY, model: 'claude-sonnet-5-5', client });
      await provider.complete(request({ effort }));
      return (create.mock.calls[0] as unknown as [Record<string, any>])[0];
    };
    expect((await send('high')).output_config).toEqual({ effort: 'high' });
    expect((await send('medium')).output_config).toEqual({ effort: 'medium' });
    expect((await send(undefined)).output_config).toEqual({ effort: 'low' });
  });
});
