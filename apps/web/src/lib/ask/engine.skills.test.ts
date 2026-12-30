// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { createWorkspaceContext } from '../workspace.ts';
import type { LlmProvider, LlmTurn } from './types.ts';

const mocks = vi.hoisted(() => ({
  active: vi.fn(),
  complete: vi.fn(),
}));
vi.mock('./skills/store.ts', () => ({ skillStore: { active: mocks.active } }));
vi.mock('./providers/index.ts', () => ({ createProvider: async (): Promise<LlmProvider> => ({ id: 'anthropic', complete: mocks.complete }) }));

import { askQuestion } from './engine.ts';
import { keyStore } from './keyStore.ts';
import { resetAskSettingsCache, saveAskSettings } from './settings.ts';
import { DEFAULT_ASK_SETTINGS } from './types.ts';
import { resetSessionUsage } from './usage.ts';

const context = createWorkspaceContext('demo', demoOrgs[0]!)!;
const answer: LlmTurn = { text: 'Plain answer.', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 }, stopReason: 'end' };

beforeEach(async () => {
  mocks.active.mockReset();
  mocks.complete.mockReset();
  mocks.complete.mockResolvedValue(answer);
  resetAskSettingsCache();
  resetSessionUsage();
  const settings = { ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com' };
  (globalThis as { localStorage?: Storage }).localStorage ??= (() => {
    const data = new Map<string, string>();
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); }, clear: () => data.clear(), key: () => null, length: 0 } as Storage;
  })();
  saveAskSettings(settings);
  await keyStore.set('sk-test-0123456789abcdefghij', false);
});
afterEach(async () => {
  await keyStore.forget();
});

describe('a question when the skills layer fails', () => {
  it('is still answered, without skills', async () => {
    mocks.active.mockRejectedValue(new Error('crypto.subtle is not available'));
    const result = await askQuestion({
      question: 'Say hello',
      inventory: demoInventory,
      context,
      queryClient: new QueryClient(),
      settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com' },
      prior: [],
    });
    expect(result.answer).toBe('Plain answer.');
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    // No skills, so no use_skill tool.
    expect((mocks.complete.mock.calls[0]![0] as { tools: { name: string }[] }).tools.some((tool) => tool.name === 'use_skill')).toBe(false);
  });
});
