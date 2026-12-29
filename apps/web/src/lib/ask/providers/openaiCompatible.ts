import type { AskEffort, ChatMessage, LlmProvider, LlmRequest, LlmStopReason, LlmTurn, ToolCall } from '../types.ts';
import { mapProviderError } from './errors.ts';

export interface OpenAiClientLike {
  chat: {
    completions: {
      create(params: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
    };
  };
}

export interface OpenAiCompatibleOptions {
  apiKey: string;
  model: string;
  /** Provider base URL including the version path, for example https://api.openai.com/v1. */
  baseUrl: string;
  client?: OpenAiClientLike;
}

/** OpenAI's newer models take `max_completion_tokens`; most compatible servers still expect `max_tokens`. */
export function tokenLimitParam(baseUrl: string): 'max_completion_tokens' | 'max_tokens' {
  try {
    const host = new URL(baseUrl).hostname;
    if (host === 'api.openai.com' || host.endsWith('.openai.azure.com')) return 'max_completion_tokens';
  } catch {
    // An unparseable URL is rejected earlier; default to the widely supported name.
  }
  return 'max_tokens';
}

type Message = Record<string, unknown>;

export function toOpenAiMessages(system: string, messages: readonly ChatMessage[]): Message[] {
  const converted: Message[] = [{ role: 'system', content: system }];
  for (const message of messages) {
    if (message.role === 'user') {
      converted.push({ role: 'user', content: message.content });
    } else if (message.role === 'assistant') {
      converted.push({
        role: 'assistant',
        content: message.content || null,
        ...(message.toolCalls.length > 0
          ? {
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.input) },
            })),
          }
          : {}),
      });
    } else {
      for (const result of message.results) converted.push({ role: 'tool', tool_call_id: result.callId, content: result.content });
    }
  }
  return converted;
}

function finish(value: unknown): LlmStopReason {
  switch (value) {
    case 'stop':
      return 'end';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    default:
      return 'other';
  }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function parseOpenAiResponse(response: unknown): LlmTurn {
  const body = (typeof response === 'object' && response !== null ? response : {}) as {
    choices?: Array<{ message?: { content?: unknown; tool_calls?: Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }> }; finish_reason?: unknown }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } };
  };
  const choice = body.choices?.[0];
  const message = choice?.message;
  const toolCalls: ToolCall[] = (message?.tool_calls ?? []).flatMap((call, index): ToolCall[] => {
    const name = call.function?.name;
    if (typeof name !== 'string') return [];
    const id = typeof call.id === 'string' && call.id ? call.id : `call_${index}`;
    const rawArguments = typeof call.function?.arguments === 'string' ? call.function.arguments : '{}';
    try {
      const parsed: unknown = rawArguments.trim() ? JSON.parse(rawArguments) : {};
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return [{ id, name, input: parsed as Record<string, unknown> }];
      }
      return [{ id, name, input: {}, malformed: true }];
    } catch {
      return [{ id, name, input: {}, malformed: true }];
    }
  });
  // OpenAI counts cached tokens inside prompt_tokens; report them separately so
  // inputTokens always means "paid at the full input rate", like the other adapters.
  const cached = count(body.usage?.prompt_tokens_details?.cached_tokens);
  const text = typeof message?.content === 'string' ? message.content : '';
  return {
    text,
    toolCalls,
    usage: {
      inputTokens: Math.max(0, count(body.usage?.prompt_tokens) - cached),
      outputTokens: count(body.usage?.completion_tokens),
      cachedInputTokens: cached,
      cacheWriteTokens: 0,
    },
    stopReason: toolCalls.length > 0 ? 'tool_use' : finish(choice?.finish_reason),
  };
}

/**
 * OpenAI's reasoning models (the o-series and GPT-5) take `reasoning_effort`; other models and
 * other servers reject it, so it is sent only to api.openai.com for those families.
 */
export function reasoningEffort(baseUrl: string, model: string, effort: AskEffort | undefined): { effort: AskEffort; headroom: number } | null {
  let host = '';
  try {
    host = new URL(baseUrl).host.toLowerCase();
  } catch {
    return null;
  }
  if (host !== 'api.openai.com' || !/^(o\d|gpt-5)/i.test(model.trim())) return null;
  const level = effort ?? 'low';
  return { effort: level, headroom: level === 'low' ? 1_000 : level === 'medium' ? 3_000 : 6_000 };
}

export async function createOpenAiCompatibleProvider(options: OpenAiCompatibleOptions): Promise<LlmProvider> {
  const client: OpenAiClientLike = options.client ?? await (async () => {
    const { default: OpenAI } = await import('openai');
    return new OpenAI({
      // Local servers often need no key; the SDK insists on a non-empty value.
      apiKey: options.apiKey || 'not-needed',
      baseURL: options.baseUrl,
      dangerouslyAllowBrowser: true,
      maxRetries: 2,
    }) as unknown as OpenAiClientLike;
  })();
  const limitParam = tokenLimitParam(options.baseUrl);

  return {
    id: 'openai-compatible',
    async complete(request: LlmRequest): Promise<LlmTurn> {
      const params: Record<string, unknown> = {
        model: options.model,
        messages: toOpenAiMessages(request.system, request.messages),
        [limitParam]: request.maxOutputTokens,
      };
      const reasoning = reasoningEffort(options.baseUrl, options.model, request.effort);
      if (reasoning) {
        params.reasoning_effort = reasoning.effort;
        // Reasoning tokens count against the output limit, so give them room or the answer is cut to nothing.
        params[limitParam] = request.maxOutputTokens + reasoning.headroom;
      }
      if (request.tools.length > 0) {
        params.tools = request.tools.map((tool) => ({
          type: 'function',
          function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
        }));
        if (request.toolChoice === 'none') params.tool_choice = 'none';
      }
      try {
        return parseOpenAiResponse(await client.chat.completions.create(params, { signal: request.signal }));
      } catch (error) {
        throw mapProviderError(error, options.apiKey, options.model);
      }
    },
  };
}
