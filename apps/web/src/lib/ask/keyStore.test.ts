// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkApiKey, createKeyStore, scrubSecrets, STORED_KEY_NAME } from './keyStore.ts';
import type { KeyStoreBackend } from './keyStore.ts';

function memoryBackend() {
  const state = { wrap: undefined as CryptoKey | undefined, stored: null as string | null };
  const backend: KeyStoreBackend = {
    getWrapKey: async () => state.wrap,
    setWrapKey: async (key) => { state.wrap = key; },
    deleteWrapKey: async () => { state.wrap = undefined; },
    readStored: () => state.stored,
    writeStored: (value) => { state.stored = value; },
    clearStored: () => { state.stored = null; },
  };
  return { backend, state };
}

const KEY = 'sk-test-0123456789abcdefghij';

describe('key store', () => {
  it('keeps a session-only key in memory and writes nothing', async () => {
    const { backend, state } = memoryBackend();
    const store = createKeyStore(backend);
    await store.set(KEY, false);
    expect(await store.get()).toBe(KEY);
    expect(store.has()).toBe(true);
    expect(store.hasRemembered()).toBe(false);
    expect(state.stored).toBeNull();
    expect(state.wrap).toBeUndefined();
  });

  it('remembers a key as ciphertext under a non-extractable wrapping key', async () => {
    const { backend, state } = memoryBackend();
    await createKeyStore(backend).set(KEY, true);

    expect(state.stored).not.toBeNull();
    expect(state.stored).not.toContain(KEY);
    expect(state.stored).not.toContain('sk-test');
    expect(state.wrap?.extractable).toBe(false);
    expect(state.wrap?.algorithm).toMatchObject({ name: 'AES-GCM' });

    // A fresh store (a later session) can read it back.
    const later = createKeyStore(backend);
    expect(later.hasRemembered()).toBe(true);
    expect(await later.get()).toBe(KEY);
  });

  it('uses a fresh IV each time so equal keys never produce equal ciphertext', async () => {
    const first = memoryBackend();
    const second = memoryBackend();
    await createKeyStore(first.backend).set(KEY, true);
    await createKeyStore(second.backend).set(KEY, true);
    expect(first.state.stored).not.toBe(second.state.stored);
  });

  it('treats a missing wrapping key or corrupt data as no key, and cleans up', async () => {
    const lost = memoryBackend();
    await createKeyStore(lost.backend).set(KEY, true);
    lost.state.wrap = undefined; // site data for IndexedDB cleared
    const store = createKeyStore(lost.backend);
    expect(await store.get()).toBeNull();
    expect(lost.state.stored).toBeNull();

    const corrupt = memoryBackend();
    corrupt.state.stored = '{not json';
    expect(await createKeyStore(corrupt.backend).get()).toBeNull();
    expect(corrupt.state.stored).toBeNull();
  });

  it('refuses ciphertext that was tampered with', async () => {
    const { backend, state } = memoryBackend();
    await createKeyStore(backend).set(KEY, true);
    const parsed = JSON.parse(state.stored!) as { iv: string; data: string };
    const flipped = parsed.data.startsWith('A') ? `B${parsed.data.slice(1)}` : `A${parsed.data.slice(1)}`;
    state.stored = JSON.stringify({ ...parsed, data: flipped });
    expect(await createKeyStore(backend).get()).toBeNull();
  });

  it('switching to session-only removes a previously remembered copy', async () => {
    const { backend, state } = memoryBackend();
    const store = createKeyStore(backend);
    await store.set(KEY, true);
    await store.set(KEY, false);
    expect(state.stored).toBeNull();
    expect(state.wrap).toBeUndefined();
    expect(await store.get()).toBe(KEY);
  });

  it('forget wipes memory, ciphertext, and the wrapping key', async () => {
    const { backend, state } = memoryBackend();
    const store = createKeyStore(backend);
    await store.set(KEY, true);
    await store.forget();
    expect(store.has()).toBe(false);
    expect(await store.get()).toBeNull();
    expect(state.stored).toBeNull();
    expect(state.wrap).toBeUndefined();
  });

  it('never stores under the settings key', () => {
    expect(STORED_KEY_NAME).not.toBe('dcat.ask.settings.v1');
  });
});

describe('default browser backend without IndexedDB', () => {
  it('still works for a session-only key, and says so loudly when asked to remember', async () => {
    const store = createKeyStore();
    await store.set(KEY, false);
    expect(await store.get()).toBe(KEY);
    await store.forget();
    expect(await store.get()).toBeNull();
    await expect(store.set(KEY, true)).rejects.toBeDefined();
  });
});

describe('checkApiKey', () => {
  it('accepts a normal key and trims surrounding space', () => {
    expect(checkApiKey(`  ${KEY}\n`)).toEqual({ ok: true, key: KEY });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['sk-abc def', 'whitespace'],
    ['sk-abc\ndef', 'control'],
    ['sk-abc\u0000', 'control'],
    ['x'.repeat(601), 'too-long'],
  ])('rejects %j as %s', (input, problem) => {
    const result = checkApiKey(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe(problem);
  });
});

describe('scrubSecrets', () => {
  it('removes the exact key and anything key-shaped from text', () => {
    const text = `401 for key ${KEY} using Bearer abcdefghijklmnop and sk-ant-api03-ABCDEFGH and AIzaSyA1234567890abcdefghijkl`;
    const scrubbed = scrubSecrets(text, KEY);
    expect(scrubbed).not.toContain(KEY);
    expect(scrubbed).not.toContain('abcdefghijklmnop');
    expect(scrubbed).not.toContain('sk-ant-api03');
    expect(scrubbed).not.toContain('AIzaSy');
    expect(scrubbed).toContain('[REDACTED]');
  });

  it('leaves ordinary text alone', () => {
    expect(scrubSecrets('The model was not found.')).toBe('The model was not found.');
  });
});
