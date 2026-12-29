// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { clearDcatLocalPreferences } from '../localData.ts';
import { eraseAssistantData } from './erase.ts';
import { keyStore } from './keyStore.ts';
import { getLastRequest, withRequestLog } from './requestLog.ts';
import { ASK_SETTINGS_KEY, currentAskSettings, saveAskSettings } from './settings.ts';
import { DEFAULT_ASK_SETTINGS } from './types.ts';
import { getSessionUsage, recordUsage } from './usage.ts';

describe('erasing assistant data', () => {
  it('removes the key, settings, request record, and usage count', async () => {
    saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, model: 'my-model' });
    await keyStore.set('sk-test-0123456789abcdefghij', false);
    recordUsage({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 });
    await withRequestLog(
      { id: 'anthropic', complete: async () => ({ text: '', toolCalls: [], usage: getSessionUsage(), stopReason: 'end' as const }) },
      'm',
    ).complete({ system: 's', tools: [], messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 10 });
    expect(getLastRequest()).not.toBeNull();

    // The app's erase removes every `dcat.` preference first, then runs this.
    clearDcatLocalPreferences();
    expect(localStorage.getItem(ASK_SETTINGS_KEY)).toBeNull();
    await eraseAssistantData();

    expect(keyStore.has()).toBe(false);
    expect(await keyStore.get()).toBeNull();
    expect(currentAskSettings()).toEqual(DEFAULT_ASK_SETTINGS);
    expect(getLastRequest()).toBeNull();
    expect(getSessionUsage().questions).toBe(0);
  });
});
