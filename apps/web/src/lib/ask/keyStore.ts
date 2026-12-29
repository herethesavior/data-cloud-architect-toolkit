import { del, get, set } from 'idb-keyval';

/**
 * Where the user's own LLM API key lives.
 *
 * Default: memory only. The key is gone when the tab closes and is never
 * written anywhere. Optional "remember on this device": the key is encrypted
 * with AES-GCM under a NON-EXTRACTABLE key that is kept in IndexedDB, and only
 * the ciphertext goes to localStorage. That keeps a plain disk or storage dump
 * from revealing the key; it does not defend against script running in this
 * origin, which is why remembering is opt-in and clearly labelled.
 *
 * The key is never sent to DCAT's server or relay, never included in exports or
 * the metadata cache, and never logged.
 */

export const STORED_KEY_NAME = 'dcat.ask.key.v1';
export const WRAP_KEY_NAME = 'dcat.ask.wrapkey.v1';

export interface KeyStoreBackend {
  getWrapKey(): Promise<CryptoKey | undefined>;
  setWrapKey(key: CryptoKey): Promise<void>;
  deleteWrapKey(): Promise<void>;
  readStored(): string | null;
  writeStored(value: string): void;
  clearStored(): void;
}

function browserBackend(): KeyStoreBackend {
  return {
    // IndexedDB can be missing or blocked (some private modes). A session-only
    // key never needs it, so reads and deletes degrade quietly; only saving a
    // remembered key must fail loudly so the user is told it was not saved.
    getWrapKey: async () => {
      try {
        return await get<CryptoKey>(WRAP_KEY_NAME);
      } catch {
        return undefined;
      }
    },
    setWrapKey: (key) => set(WRAP_KEY_NAME, key),
    deleteWrapKey: async () => {
      try {
        await del(WRAP_KEY_NAME);
      } catch {
        // Nothing stored, or storage unavailable: there is nothing to delete.
      }
    },
    readStored: () => {
      try {
        return localStorage.getItem(STORED_KEY_NAME);
      } catch {
        return null;
      }
    },
    writeStored: (value) => localStorage.setItem(STORED_KEY_NAME, value),
    clearStored: () => {
      try {
        localStorage.removeItem(STORED_KEY_NAME);
      } catch {
        // Nothing to clear when storage is unavailable.
      }
    },
  };
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export type KeyProblem = 'empty' | 'whitespace' | 'too-long' | 'control';

/** A key is pasted into a header, so anything that could break the header is rejected up front. */
export function checkApiKey(raw: string): { ok: true; key: string } | { ok: false; problem: KeyProblem; message: string } {
  const key = raw.trim();
  if (!key) return { ok: false, problem: 'empty', message: 'Paste your API key.' };
  if (key.length > 600) return { ok: false, problem: 'too-long', message: 'That is too long to be an API key.' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) return { ok: false, problem: 'control', message: 'The key contains line breaks or control characters. Paste it again.' };
  if (/\s/.test(key)) return { ok: false, problem: 'whitespace', message: 'The key contains spaces. Paste only the key itself.' };
  return { ok: true, key };
}

const SECRET_SHAPES: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
];

/** Remove anything key-shaped, and the exact key itself, from text that may be shown or logged. */
export function scrubSecrets(text: string, key?: string | null): string {
  let result = text;
  if (key && key.length >= 6) result = result.split(key).join('[REDACTED]');
  for (const shape of SECRET_SHAPES) result = result.replace(shape, '[REDACTED]');
  return result;
}

export interface KeyStore {
  /** The key if one is available this session or remembered on this device. */
  get(): Promise<string | null>;
  /** True when a key is in memory or remembered, without decrypting anything. */
  has(): boolean;
  hasRemembered(): boolean;
  set(key: string, remember: boolean): Promise<void>;
  /** Removes the key from memory and from this device. */
  forget(): Promise<void>;
}

export function createKeyStore(backend: KeyStoreBackend = browserBackend(), cryptoApi: Crypto = globalThis.crypto): KeyStore {
  let memory: string | null = null;

  const wrapKey = async (create: boolean): Promise<CryptoKey | null> => {
    const existing = await backend.getWrapKey();
    if (existing) return existing;
    if (!create) return null;
    const created = await cryptoApi.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await backend.setWrapKey(created);
    return created;
  };

  return {
    async get() {
      if (memory) return memory;
      const stored = backend.readStored();
      if (!stored) return null;
      try {
        const parsed = JSON.parse(stored) as { v?: number; iv?: string; data?: string };
        if (parsed.v !== 1 || !parsed.iv || !parsed.data) throw new Error('unrecognised');
        const key = await wrapKey(false);
        if (!key) throw new Error('no wrap key');
        const plain = await cryptoApi.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(parsed.iv) }, key, fromBase64(parsed.data));
        memory = new TextDecoder().decode(plain);
        return memory;
      } catch {
        // Corrupt, or the wrapping key is gone (site data cleared): treat as no key.
        backend.clearStored();
        return null;
      }
    },

    has: () => memory !== null || backend.readStored() !== null,
    hasRemembered: () => backend.readStored() !== null,

    async set(key, remember) {
      memory = key;
      if (!remember) {
        // Choosing session-only must not leave an older remembered copy behind.
        backend.clearStored();
        await backend.deleteWrapKey();
        return;
      }
      const wrap = await wrapKey(true);
      if (!wrap) throw new Error('Could not create a wrapping key.');
      const iv = cryptoApi.getRandomValues(new Uint8Array(12));
      const cipher = await cryptoApi.subtle.encrypt({ name: 'AES-GCM', iv }, wrap, new TextEncoder().encode(key));
      backend.writeStored(JSON.stringify({ v: 1, iv: toBase64(iv), data: toBase64(new Uint8Array(cipher)) }));
    },

    async forget() {
      memory = null;
      backend.clearStored();
      await backend.deleteWrapKey();
    },
  };
}

/** The app-wide store. Importing this has no side effects until it is used. */
export const keyStore: KeyStore = createKeyStore();
