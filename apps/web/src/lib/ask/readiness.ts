import { isHosted } from '../hosted.ts';
import { keyStore } from './keyStore.ts';
import { keyMatchesProvider, validateBaseUrl } from './settings.ts';
import type { AskSettings } from './types.ts';

/** A model server on this computer: nothing leaves it, so it needs no key and no consent. */
export function isLocalEndpoint(settings: Pick<AskSettings, 'provider' | 'baseUrl'>): boolean {
  if (settings.provider !== 'openai-compatible') return false;
  const checked = validateBaseUrl(settings.baseUrl);
  if (!checked.ok) return false;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(checked.url).hostname);
  } catch {
    return false;
  }
}

export type AssistantStatus =
  /** The hosted site cannot call a provider. */
  | 'hosted'
  /** The user hid the assistant. */
  | 'paused'
  /** Nothing is connected yet, or the saved key belongs to another provider. */
  | 'setup'
  | 'ready';

/**
 * Where the assistant stands, in one place, so Home, Settings, and the request path agree.
 * Reads the key store, so call it during render after anything that may have changed the key.
 */
export function assistantStatus(settings: AskSettings): AssistantStatus {
  if (isHosted()) return 'hosted';
  if (!settings.enabled) return 'paused';
  if (!settings.model.trim()) return 'setup';
  if (isLocalEndpoint(settings)) return 'ready';
  if (settings.provider === 'openai-compatible' && !validateBaseUrl(settings.baseUrl).ok) return 'setup';
  if (!settings.consented || !keyStore.has() || !keyMatchesProvider(settings)) return 'setup';
  return 'ready';
}
