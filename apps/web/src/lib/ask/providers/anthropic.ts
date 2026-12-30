import type { ChatMessage, LlmProvider, LlmRequest, LlmStopReason, LlmTurn, LlmUsage, ToolCall } from '../types.ts';
import { mapProviderError } from './errors.ts';

/** The one method this adapter needs, so tests (and gateways) can supply their own client. */
export interface AnthropicClientLike {
  messages: {
    create(params: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
  };
}

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  /** Gateway or proxy that speaks the Anthropic Messages API. Empty means api.anthropic.com. */
  baseUrl?: string;
  client?: AnthropicClientLike;
}

/**
 * `output_config.effort` exists on current Claude models and is rejected by
 * older ones, so it is sent only where it is known to be accepted.
 */
export function supportsEffort(model: string): boolean {
  return /^claude-(opus-4-(?:[5-9]|\d{2,})|opus-[5-9]|sonnet-4-(?:[6-9]|\d{2,})|sonnet-[5-9]|haiku-[5-9]|fable|mythos)/.test(model);
}

type Block = Record<string, unknown>;

function withBreakpoint(content: string | Block[]): Block[] {
  const blocks: Block[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content.map((block) => ({ ...block }));
  const last = blocks[blocks.length - 1];
  if (last) last.cache_control = { type: 'ephemeral' };
  return blocks;
}

export function toAnthropicMessages(messages: readonly ChatMessage[]): Array<{ role: 'user' | 'assistant'; content: string | Block[] }> {
  const converted = messages.map((message): { role: 'user' | 'assistant'; content: string | Block[] } => {
    if (message.role === 'user') return { role: 'user', content: message.content };
    if (message.role === 'assistant') {
      if (Array.isArray(message.raw)) return { role: 'assistant', content: message.raw as Block[] };
      const blocks: Block[] = [];
      if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
      return { role: 'assistant', content: blocks.length > 0 ? blocks : [{ type: 'text', text: '(no content)' }] };
    }
    return {
      role: 'user',
      content: message.results.map((result) => ({
        type: 'tool_result',
        tool_use_id: result.callId,
        content: result.content,
        ...(result.isError ? { is_error: true } : {}),
      })),
    };
  });
  // One cache breakpoint on the newest message extends the cached prefix a
  // little each round of a tool loop; the system prompt carries the other.
  const last = converted[converted.length - 1];
  if (last) last.content = withBreakpoint(last.content);
  return converted;
}

function stopReason(value: unknown): LlmStopReason {
  switch (value) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function parseAnthropicResponse(response: unknown): LlmTurn {
  const body = (typeof response === 'object' && response !== null ? response : {}) as {
    content?: Block[];
    stop_reason?: unknown;
    usage?: Record<string, unknown>;
  };
  const blocks = Array.isArray(body.content) ? body.content : [];
  const text = blocks.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('');
  const toolCalls: ToolCall[] = blocks.flatMap((block) => {
    if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') return [];
    const input = typeof block.input === 'object' && block.input !== null && !Array.isArray(block.input) ? (block.input as Record<string, unknown>) : {};
    return [{ id: block.id, name: block.name, input }];
  });
  const usage: LlmUsage = {
    inputTokens: count(body.usage?.input_tokens),
    outputTokens: count(body.usage?.output_tokens),
    cachedInputTokens: count(body.usage?.cache_read_input_tokens),
    cacheWriteTokens: count(body.usage?.cache_creation_input_tokens),
  };
  return { text, toolCalls, usage, stopReason: stopReason(body.stop_reason), raw: blocks };
}

export async function createAnthropicProvider(options: AnthropicProviderOptions): Promise<LlmProvider> {
  const client: AnthropicClientLike = options.client ?? await (async () => {
    // Loaded on first use so the SDK costs nothing unless the assistant is enabled.
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    return new Anthropic({
      apiKey: options.apiKey,
      baseURL: options.baseUrl || undefined,
      // The key is the user's own, entered in this browser, and sent only to the
      // provider they chose. The SDK needs this flag to allow that in a page.
      dangerouslyAllowBrowser: true,
      maxRetries: 2,
    }) as unknown as AnthropicClientLike;
  })();

  return {
    id: 'anthropic',
    async complete(request: LlmRequest): Promise<LlmTurn> {
      const params: Record<string, unknown> = {
        model: options.model,
        max_tokens: request.maxOutputTokens,
        system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
        messages: toAnthropicMessages(request.messages),
      };
      if (request.tools.length > 0) {
        params.tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }));
        // Not a forced tool choice (current models reject those); 'none' only forbids calling tools.
        if (request.toolChoice === 'none') params.tool_choice = { type: 'none' };
      }
      // Effort trades thinking depth for tokens. The depth the person chose on Home sets it ('low' is only
      // the fallback when none was passed), and it is sent only where the model accepts it.
      if (!options.baseUrl && supportsEffort(options.model)) params.output_config = { effort: request.effort ?? 'low' };
      try {
        return parseAnthropicResponse(await client.messages.create(params, { signal: request.signal }));
      } catch (error) {
        throw mapProviderError(error, options.apiKey, options.model);
      }
    },
  };
}
