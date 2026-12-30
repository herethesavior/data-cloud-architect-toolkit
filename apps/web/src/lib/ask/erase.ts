import { keyStore } from './keyStore.ts';
import { clearRequestLog } from './requestLog.ts';
import { resetAskSettingsCache } from './settings.ts';
import { skillStore } from './skills/store.ts';
import { resetSessionUsage } from './usage.ts';

/**
 * Everything the assistant keeps in this browser. Run as part of "Erase all
 * local data": the key (memory, ciphertext, and its wrapping key), the cached
 * settings, the record of the last request, this session's token count, and
 * the skills (the ones added and which built-ins were on).
 * Stored settings themselves are removed with every other `dcat.` preference.
 */
export async function eraseAssistantData(): Promise<void> {
  await keyStore.forget();
  resetAskSettingsCache();
  clearRequestLog();
  resetSessionUsage();
  await skillStore.clear();
}
