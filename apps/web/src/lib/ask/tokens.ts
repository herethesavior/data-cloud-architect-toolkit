import type { ChatMessage, ToolSpec } from './types.ts';

/**
 * Provider-agnostic token estimate. Real tokenizers differ per vendor and are
 * not available in the browser without a request, so this errs high (about 3.5
 * characters per token) and is only used for budgeting; billing numbers always
 * come from the provider's own usage report.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export function estimateMessages(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (message.role === 'user') total += estimateTokens(message.content) + 4;
    else if (message.role === 'assistant') {
      total += estimateTokens(message.content) + 4;
      for (const call of message.toolCalls) total += estimateTokens(call.name + JSON.stringify(call.input)) + 8;
    } else {
      for (const result of message.results) total += estimateTokens(result.content) + 8;
    }
  }
  return total;
}

export function estimateRequest(system: string, tools: readonly ToolSpec[], messages: readonly ChatMessage[]): number {
  return estimateTokens(system) + estimateTokens(JSON.stringify(tools)) + estimateMessages(messages);
}

export const OMITTED_TOOL_RESULT = '[Earlier tool result omitted to save tokens. Call the tool again if you need it.]';

/**
 * Shrink the oldest tool results first, keeping the most recent round intact.
 * Returns a new array; the caller's messages are never mutated. This changes
 * the cached prefix, so it is used only when a request would exceed its budget.
 */
export function compressToolResults(messages: readonly ChatMessage[], keepRecent = 1): ChatMessage[] {
  const toolIndexes = messages.flatMap((message, index) => (message.role === 'tool' ? [index] : []));
  const compressible = new Set(toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecent)));
  return messages.map((message, index) => {
    if (message.role !== 'tool' || !compressible.has(index)) return message;
    return {
      ...message,
      // Loaded skills are guidance for the whole answer, not data to look up again: they are never dropped.
      results: message.results.map((result) => (result.isError || result.name === 'use_skill' ? result : { ...result, content: OMITTED_TOOL_RESULT })),
    };
  });
}
