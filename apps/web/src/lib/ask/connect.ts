import { testConnection } from './engine.ts';
import type { ConnectionTest } from './engine.ts';
import { checkApiKey, keyStore } from './keyStore.ts';
import { isLocalEndpoint } from './readiness.ts';
import { providerScope } from './settings.ts';
import type { AskSettings } from './types.ts';

export interface ConnectRequest {
  /** The provider, address, and model the user chose. Nothing is saved until the test passes. */
  draft: AskSettings;
  /** Empty for a model running on this computer. */
  apiKey: string;
  remember: boolean;
}

/**
 * Connect a provider: prove the key, model, and address work with one tiny request, and
 * only then save them. A wrong key therefore never lingers half-saved, and saving the key
 * is the moment the user agrees to send questions to that provider (the form says so
 * beside the button).
 */
export async function connectProvider(
  request: ConnectRequest,
  update: (patch: Partial<AskSettings>) => void,
): Promise<ConnectionTest> {
  const { draft, remember } = request;
  const local = isLocalEndpoint(draft);
  const scope = local ? draft.keyScope : providerScope(draft);
  const candidate: AskSettings = { ...draft, keyScope: scope, enabled: true };

  let previous: string | null = null;
  const wasRemembered = keyStore.hasRemembered();
  let key = '';
  if (!local) {
    const checked = checkApiKey(request.apiKey);
    if (!checked.ok) return { ok: false, message: checked.message, hint: null, usage: null };
    key = checked.key;
    previous = await keyStore.get();
    // Session only for now: a remembered copy is written after the connection works.
    await keyStore.set(key, false);
  }

  const result = await testConnection(candidate);

  if (!result.ok) {
    if (!local) {
      if (previous) await keyStore.set(previous, wasRemembered).catch(() => undefined);
      else await keyStore.forget();
    }
    return result;
  }

  let remembered = remember && !local;
  if (remembered) {
    try {
      await keyStore.set(key, true);
    } catch {
      remembered = false;
    }
  }
  update({
    enabled: true,
    consented: local ? candidate.consented : true,
    provider: candidate.provider,
    baseUrl: candidate.baseUrl,
    model: candidate.model,
    keyScope: scope,
    rememberKey: remembered,
  });
  return remembered === remember || local
    ? result
    : { ...result, hint: 'The key could not be saved on this device, so it is held for this session only.' };
}
