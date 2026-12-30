import type { ChatMessage, LlmProvider, LlmRequest, LlmTurn } from './types.ts';

/**
 * The most recent request, in plain text, so a user can see exactly what left
 * their browser. Kept in memory only, replaced on every request, and never
 * contains the API key (the key travels in a header the SDK adds after this).
 */
export interface LoggedRequest {
  at: string;
  provider: string;
  model: string;
  characters: number;
  text: string;
}

const MAX_LOG_CHARS = 60_000;
let last: LoggedRequest | null = null;
const listeners = new Set<() => void>();

function describeMessage(message: ChatMessage): string {
  if (message.role === 'user') return `[you → model]\n${message.content}`;
  if (message.role === 'assistant') {
    const calls = message.toolCalls.map((call) => `  ${call.name}(${JSON.stringify(call.input)})`).join('\n');
    return `[model → DCAT]${message.content ? `\n${message.content}` : ''}${calls ? `\n${calls}` : ''}`;
  }
  return message.results.map((result) => `[DCAT → model: ${result.name}${result.isError ? ' (failed)' : ''}]\n${result.content}`).join('\n');
}

export function describeRequest(request: LlmRequest): string {
  const names = request.tools.map((tool) => tool.name).join(', ') || 'none';
  const tools = request.toolChoice === 'none' && request.tools.length > 0 ? `${names} (not allowed in this final step)` : names;
  // Skills that are on: their names and descriptions travel with every question so the assistant knows they exist.
  const catalog = request.tools.find((tool) => tool.name === 'use_skill')?.description.split('\n\nSkills:\n')[1];
  const body = [
    `Fixed instructions: ${request.system.length.toLocaleString()} characters (the same for every question)`,
    `Lookups the model may use: ${tools}`,
    ...(catalog ? ['Skills that are on (their names and descriptions are sent with every question; the full text is sent only when one is used):', catalog] : []),
    '',
    ...request.messages.map(describeMessage),
  ].join('\n');
  return body.length > MAX_LOG_CHARS ? `${body.slice(0, MAX_LOG_CHARS)}\n… (shortened for display)` : body;
}

export function getLastRequest(): LoggedRequest | null {
  return last;
}

export function clearRequestLog(): void {
  last = null;
  for (const listener of listeners) listener();
}

export function subscribeRequestLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Wrap a provider so every request it sends is recorded for the user to inspect. */
export function withRequestLog(provider: LlmProvider, model: string): LlmProvider {
  return {
    id: provider.id,
    async complete(request: LlmRequest): Promise<LlmTurn> {
      const text = describeRequest(request);
      last = { at: new Date().toISOString(), provider: provider.id, model, characters: text.length, text };
      for (const listener of listeners) listener();
      return provider.complete(request);
    },
  };
}
