import { DEFAULT_ASK_SETTINGS } from './types.ts';
import type { AskSettings, ProviderId } from './types.ts';

/**
 * Assistant settings live in this browser's localStorage. They never contain a
 * key: the key has its own store (keyStore.ts) with its own lifetime.
 */
export const ASK_SETTINGS_KEY = 'dcat.ask.settings.v1';

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function provider(value: unknown): ProviderId {
  return value === 'openai-compatible' ? 'openai-compatible' : 'anthropic';
}

/** Defensive parse: unknown or malformed stored values fall back to safe defaults. */
export function normalizeAskSettings(raw: unknown): AskSettings {
  const source = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const defaults = DEFAULT_ASK_SETTINGS;
  const text = (value: unknown, fallback: string, max: number) =>
    typeof value === 'string' ? value.trim().slice(0, max) : fallback;
  const chosen = provider(source.provider);
  const model = text(source.model, chosen === 'anthropic' ? defaults.model : '', 120);
  return {
    enabled: source.enabled === true,
    provider: chosen,
    baseUrl: text(source.baseUrl, defaults.baseUrl, 300),
    // Claude has a sensible default; for any other provider the user must name the model,
    // and a blank is kept blank rather than silently replaced with a model that provider lacks.
    model: model || (chosen === 'anthropic' ? defaults.model : ''),
    maxInputTokens: clampInt(source.maxInputTokens, 4_000, 200_000, defaults.maxInputTokens),
    maxOutputTokens: clampInt(source.maxOutputTokens, 200, 8_000, defaults.maxOutputTokens),
    maxToolRounds: clampInt(source.maxToolRounds, 1, 8, defaults.maxToolRounds),
    sessionTokenBudget: clampInt(source.sessionTokenBudget, 0, 5_000_000, defaults.sessionTokenBudget),
    rememberKey: source.rememberKey === true,
    keyScope: text(source.keyScope, '', 200),
  };
}

export function loadAskSettings(storage: Pick<Storage, 'getItem'> = localStorage): AskSettings {
  try {
    const stored = storage.getItem(ASK_SETTINGS_KEY);
    return normalizeAskSettings(stored ? JSON.parse(stored) : null);
  } catch {
    return { ...DEFAULT_ASK_SETTINGS };
  }
}

const listeners = new Set<() => void>();
let memory: AskSettings | null = null;

/** Fires after settings change in this tab, so every panel showing them stays in step. */
export function subscribeAskSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The current settings, read once and then kept in step with every save. */
export function currentAskSettings(): AskSettings {
  memory ??= loadAskSettings();
  return memory;
}

export function saveAskSettings(settings: AskSettings, storage: Pick<Storage, 'setItem'> = localStorage): void {
  const normalized = normalizeAskSettings(settings);
  memory = normalized;
  try {
    storage.setItem(ASK_SETTINGS_KEY, JSON.stringify(normalized));
  } catch {
    // Storage can be unavailable or full; settings then last for this session only.
  }
  for (const listener of listeners) listener();
}

/** Test seam: forget the cached copy so the next read comes from storage. */
export function resetAskSettingsCache(): void {
  memory = null;
}

/** The provider and address a key belongs to, for example `openai-compatible|api.openai.com`. */
export function providerScope(settings: Pick<AskSettings, 'provider' | 'baseUrl'>): string {
  let host = '';
  try {
    host = settings.baseUrl.trim() ? new URL(settings.baseUrl.trim()).host.toLowerCase() : '';
  } catch {
    host = settings.baseUrl.trim().toLowerCase();
  }
  return `${settings.provider}|${host || (settings.provider === 'anthropic' ? 'api.anthropic.com' : '')}`;
}

/** False when the saved key was entered for a different provider or address than the one now selected. */
export function keyMatchesProvider(settings: Pick<AskSettings, 'provider' | 'baseUrl' | 'keyScope'>): boolean {
  // A key saved before scopes existed has none; it is treated as belonging to the current setup.
  return !settings.keyScope || settings.keyScope === providerScope(settings);
}

/**
 * Where the provider will be called, validated before any request. A base URL
 * must be HTTPS, except for loopback addresses used by local model servers.
 */
export function validateBaseUrl(value: string): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, reason: 'Enter the base URL of your provider, for example https://api.openai.com/v1.' };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'That is not a valid URL.' };
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    return { ok: false, reason: 'Use an https:// URL. Plain http:// is allowed only for a model running on this computer (localhost).' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'Do not put credentials in the URL. Enter the key in the API key field.' };
  }
  return { ok: true, url: trimmed.replace(/\/+$/, '') };
}
