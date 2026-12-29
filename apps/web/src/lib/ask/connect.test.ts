// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectProvider } from './connect.ts';
import { keyStore } from './keyStore.ts';
import { assistantStatus, isLocalEndpoint } from './readiness.ts';
import { DEFAULT_ASK_SETTINGS } from './types.ts';
import type { AskSettings } from './types.ts';

const engine = vi.hoisted(() => ({ testConnection: vi.fn() }));
const hosted = vi.hoisted(() => ({ value: false }));
vi.mock('./engine.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('./engine.ts')>()), testConnection: engine.testConnection }));
vi.mock('../hosted.ts', () => ({ isHosted: () => hosted.value }));

const KEY = 'sk-test-0123456789abcdefghij';
const OTHER = 'sk-test-previous-0123456789ab';
const ok = { ok: true, message: 'Connected.', hint: null, usage: null };
const fail = { ok: false, message: 'The provider did not accept the API key.', hint: 'Check the key.', usage: null };

beforeEach(() => {
  engine.testConnection.mockReset();
  hosted.value = false;
});
afterEach(async () => {
  await keyStore.forget();
});

describe('connectProvider', () => {
  it('tests first, then saves the key, the choice, and the consent together', async () => {
    engine.testConnection.mockResolvedValue(ok);
    const update = vi.fn();
    const result = await connectProvider({ draft: DEFAULT_ASK_SETTINGS, apiKey: `  ${KEY}  `, remember: false }, update);

    expect(result.ok).toBe(true);
    // The test ran against the scope the key will be saved under, so it is the key that is proven.
    expect(engine.testConnection).toHaveBeenCalledWith(expect.objectContaining({ keyScope: 'anthropic|api.anthropic.com' }));
    expect(await keyStore.get()).toBe(KEY);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com', provider: 'anthropic', rememberKey: false }));
  });

  it('saves nothing when the connection fails, so a wrong key never lingers', async () => {
    engine.testConnection.mockResolvedValue(fail);
    const update = vi.fn();
    const result = await connectProvider({ draft: DEFAULT_ASK_SETTINGS, apiKey: KEY, remember: false }, update);
    expect(result).toMatchObject({ ok: false, message: 'The provider did not accept the API key.' });
    expect(keyStore.has()).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('puts the previous working key back when a replacement fails', async () => {
    await keyStore.set(OTHER, false);
    engine.testConnection.mockResolvedValue(fail);
    await connectProvider({ draft: DEFAULT_ASK_SETTINGS, apiKey: KEY, remember: false }, vi.fn());
    expect(await keyStore.get()).toBe(OTHER);
  });

  it('rejects a malformed key before touching the key store or the network', async () => {
    const update = vi.fn();
    const result = await connectProvider({ draft: DEFAULT_ASK_SETTINGS, apiKey: 'sk bad key', remember: false }, update);
    expect(result.ok).toBe(false);
    expect(engine.testConnection).not.toHaveBeenCalled();
    expect(keyStore.has()).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('connects a model on this computer without a key and without recording consent', async () => {
    engine.testConnection.mockResolvedValue(ok);
    const update = vi.fn();
    const draft: AskSettings = { ...DEFAULT_ASK_SETTINGS, provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'llama3' };
    const result = await connectProvider({ draft, apiKey: '', remember: true }, update);
    expect(result.ok).toBe(true);
    expect(keyStore.has()).toBe(false);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ consented: false, rememberKey: false, model: 'llama3' }));
  });

  it('says so when the key could not be remembered on this device, and still connects for the session', async () => {
    engine.testConnection.mockResolvedValue(ok);
    const update = vi.fn();
    // IndexedDB does not exist in this environment, so remembering genuinely fails.
    const result = await connectProvider({ draft: DEFAULT_ASK_SETTINGS, apiKey: KEY, remember: true }, update);
    expect(result.ok).toBe(true);
    expect(result.hint).toMatch(/session only/);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ rememberKey: false }));
    expect(await keyStore.get()).toBe(KEY);
  });
});

describe('assistantStatus', () => {
  const connected: AskSettings = { ...DEFAULT_ASK_SETTINGS, consented: true, keyScope: 'anthropic|api.anthropic.com' };

  it('is "setup" until a provider is connected, then "ready"', async () => {
    expect(assistantStatus(DEFAULT_ASK_SETTINGS)).toBe('setup');
    expect(assistantStatus(connected)).toBe('setup');
    await keyStore.set(KEY, false);
    expect(assistantStatus(connected)).toBe('ready');
    // A key without the user's agreement is not enough.
    expect(assistantStatus({ ...connected, consented: false })).toBe('setup');
  });

  it('never treats a key saved for another provider as ready', async () => {
    await keyStore.set(KEY, false);
    const openai: AskSettings = { ...connected, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'm' };
    expect(assistantStatus(openai)).toBe('setup');
    expect(assistantStatus({ ...openai, keyScope: 'openai-compatible|api.openai.com' })).toBe('ready');
  });

  it('is paused when hidden and hosted on the hosted site, whatever else is saved', async () => {
    await keyStore.set(KEY, false);
    expect(assistantStatus({ ...connected, enabled: false })).toBe('paused');
    hosted.value = true;
    expect(assistantStatus(connected)).toBe('hosted');
  });

  it('needs no key or consent for localhost, but does need a model name', () => {
    const local: AskSettings = { ...DEFAULT_ASK_SETTINGS, provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1', model: 'm' };
    expect(isLocalEndpoint(local)).toBe(true);
    expect(assistantStatus(local)).toBe('ready');
    expect(assistantStatus({ ...local, model: '' })).toBe('setup');
    expect(isLocalEndpoint({ ...local, baseUrl: 'http://evil.example.com/v1' })).toBe(false);
  });
});
