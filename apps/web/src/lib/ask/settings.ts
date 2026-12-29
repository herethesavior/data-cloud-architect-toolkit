import { DEFAULT_ASK_SETTINGS } from './types.ts';
import { ASK_EFFORTS } from './types.ts';
import type { AskEffort, AskSettings, ProviderId } from './types.ts';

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

/** What each depth level asks for. The user's budgets in Settings stay hard ceilings above these. */
export const EFFORT_PROFILES: Record<AskEffort, { label: string; hint: string; toolRounds: number; outputTokens: number }> = {
  low: { label: 'Quick', hint: 'Fastest and cheapest. A few lookups, a short answer.', toolRounds: 5, outputTokens: 1_500 },
  medium: { label: 'Balanced', hint: 'Checks more before answering. Recommended.', toolRounds: 7, outputTokens: 2_500 },
  high: { label: 'Thorough', hint: 'Most careful, for complex questions. Uses more tokens.', toolRounds: 8, outputTokens: 4_000 },
};

/** The limits one question runs with: the chosen depth, never above the ceilings in Settings. */
export function effectiveLimits(settings: Pick<AskSettings, 'effort' | 'maxToolRounds' | 'maxOutputTokens'>): { toolRounds: number; outputTokens: number } {
  const profile = EFFORT_PROFILES[settings.effort] ?? EFFORT_PROFILES.low;
  return {
    toolRounds: Math.max(1, Math.min(profile.toolRounds, settings.maxToolRounds)),
    outputTokens: Math.max(200, Math.min(profile.outputTokens, settings.maxOutputTokens)),
  };
}

/** Defensive parse: unknown or malformed stored values fall back to safe defaults. */
export function normalizeAskSettings(raw: unknown): AskSettings {
  const source = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const defaults = DEFAULT_ASK_SETTINGS;
  const text = (value: unknown, fallback: string, max: number) =>
    typeof value === 'string' ? value.trim().slice(0, max) : fallback;
  const chosen = provider(source.provider);
  const recent = Array.isArray(source.recentModels)
    ? [...new Set(source.recentModels.filter((value): value is string => typeof value === 'string').map((value) => value.trim().slice(0, 120)).filter(Boolean))].slice(0, 5)
    : [];
  const model = text(source.model, chosen === 'anthropic' ? defaults.model : '', 120);
  return {
    // Shown by default; only an explicit false hides it.
    enabled: source.enabled !== false,
    consented: source.consented === true,
    provider: chosen,
    baseUrl: text(source.baseUrl, defaults.baseUrl, 300),
    // Claude has a sensible default; for any other provider the user must name the model,
    // and a blank is kept blank rather than silently replaced with a model that provider lacks.
    model: model || (chosen === 'anthropic' ? defaults.model : ''),
    recentModels: recent,
    effort: ASK_EFFORTS.includes(source.effort as AskEffort) ? (source.effort as AskEffort) : defaults.effort,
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

/** Forget the cached copy so the next read comes from storage, and tell what is showing it. */
export function resetAskSettingsCache(): void {
  memory = null;
  // Anything showing the old values (for example Settings after "erase all local data") re-reads them.
  for (const listener of listeners) listener();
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
