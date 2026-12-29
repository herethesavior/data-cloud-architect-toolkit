import { useSyncExternalStore } from 'react';
import { addUsage, EMPTY_USAGE } from './types.ts';
import type { LlmProvider, LlmRequest, LlmTurn, LlmUsage } from './types.ts';

/**
 * Tokens used this browser session, as reported by the provider. In memory
 * only: closing the tab starts a fresh count, and nothing here is persisted.
 */
export interface SessionUsage extends LlmUsage {
  questions: number;
}

let state: SessionUsage = { ...EMPTY_USAGE, questions: 0 };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function recordUsage(usage: LlmUsage): void {
  state = { ...addUsage(state, usage), questions: state.questions + 1 };
  emit();
}

export function resetSessionUsage(): void {
  state = { ...EMPTY_USAGE, questions: 0 };
  emit();
}

export function getSessionUsage(): SessionUsage {
  return state;
}

/** Everything the provider processed: uncached and cached input plus output. */
export function totalTokens(usage: LlmUsage): number {
  return usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens;
}

/**
 * Record each request's usage the moment it completes. Counting only at the end
 * would lose tokens already billed when a later round fails or the user presses
 * Stop, and the session budget would then under-count.
 */
export function withUsageRecording(provider: LlmProvider): LlmProvider {
  return {
    id: provider.id,
    async complete(request: LlmRequest): Promise<LlmTurn> {
      const turn = await provider.complete(request);
      recordUsage(turn.usage);
      return turn;
    },
  };
}

export function useSessionUsage(): SessionUsage {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSessionUsage,
    getSessionUsage,
  );
}

export function formatTokens(count: number): string {
  if (count >= 10_000) return `${Math.round(count / 1_000)}k`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

/** "≈3.2k tokens (2.4k from cache)" for the answer footer. */
export function describeUsage(usage: LlmUsage): string {
  const total = totalTokens(usage);
  const cached = usage.cachedInputTokens;
  return `≈${formatTokens(total)} tokens${cached > 0 ? ` (${formatTokens(cached)} from cache)` : ''}`;
}
