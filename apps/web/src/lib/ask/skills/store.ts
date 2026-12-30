import { clear, createStore, del, entries, set } from 'idb-keyval';
import type { UseStore } from 'idb-keyval';
import { builtinSkills } from './builtin.ts';
import { skillDigest } from './importSkill.ts';
import { NAME_PATTERN } from './validate.ts';
import { SKILL_LIMITS } from './types.ts';
import type { SkillEntry, SkillRecord, StoredSkill } from './types.ts';

/**
 * Where skills live: this browser only, in their own IndexedDB database, never sent anywhere until a
 * skill is used in a question (and then only to the provider the person chose).
 *
 * - Imported skills are saved one per key, so two tabs adding different skills cannot overwrite each other.
 * - A skill is USABLE only while it is turned on AND the content the person approved is the content that
 *   is stored (`approvedSha === record.sha256`). Changing a skill's text, by any route, drops it back to
 *   "needs review". That is the pin Anthropic recommends: every update is a new review.
 * - Built-in skills are bundled with the app and trusted; only whether they are on is stored.
 */

const SKILL_PREFIX = 'skill:';
const BUILTIN_PREFIX = 'builtin:';

export interface SkillsBackend {
  /** Every saved key and value. */
  readAll(): Promise<[string, unknown][]>;
  write(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  clearAll(): Promise<void>;
}

let browserStore: UseStore | null = null;
function browserBackend(): SkillsBackend {
  const store = () => (browserStore ??= createStore('dcat-ask-skills', 'skills'));
  return {
    readAll: async () => (await entries(store())).map(([key, value]) => [String(key), value] as [string, unknown]),
    write: (key, value) => set(key, value, store()),
    remove: (key) => del(key, store()),
    clearAll: () => clear(store()),
  };
}

export type SkillResult = { ok: true } | { ok: false; reason: string };

interface State {
  builtins: SkillRecord[];
  imported: Map<string, StoredSkill>;
  builtinEnabled: Map<string, boolean>;
  loaded: boolean;
  /** Set when saving to this device failed: skills still work for this session. */
  saveFailed: boolean;
}

const fresh = (): State => ({ builtins: [], imported: new Map(), builtinEnabled: new Map(), loaded: false, saveFailed: false });

export interface SkillStore {
  load(force?: boolean): Promise<void>;
  entries(): SkillEntry[];
  saveFailed(): boolean;
  subscribe(listener: () => void): () => void;
  /** Everything usable right now, in a stable order. Waits for the first load. */
  active(): Promise<SkillRecord[]>;
  add(record: SkillRecord, options: { enable: boolean; approve: boolean }): Promise<SkillResult>;
  setEnabled(name: string, enabled: boolean): Promise<SkillResult>;
  approve(name: string): Promise<SkillResult>;
  remove(name: string): Promise<void>;
  clear(): Promise<void>;
}

function isStored(value: unknown): value is StoredSkill {
  if (typeof value !== 'object' || value === null) return false;
  const stored = value as Partial<StoredSkill>;
  const record = stored.record as Partial<SkillRecord> | undefined;
  return typeof stored.enabled === 'boolean' && typeof stored.approvedSha === 'string' && !!record
    && typeof record.name === 'string' && record.name.length <= SKILL_LIMITS.nameMax && NAME_PATTERN.test(record.name)
    && typeof record.description === 'string' && record.description.length <= SKILL_LIMITS.descriptionMax
    && typeof record.body === 'string' && record.body.length <= SKILL_LIMITS.bodyMax && typeof record.sha256 === 'string'
    && Array.isArray(record.files) && record.files.length <= SKILL_LIMITS.filesMax
    && record.files.every((file) => !!file && typeof file.path === 'string' && typeof file.text === 'string' && file.text.length <= SKILL_LIMITS.fileMax);
}

export function createSkillStore(backend: SkillsBackend = browserBackend()): SkillStore {
  let state = fresh();
  let snapshot: SkillEntry[] = [];
  let loading: Promise<void> | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  const rebuild = () => {
    const builtins: SkillEntry[] = state.builtins.map((record) => {
      const enabled = state.builtinEnabled.get(record.name) === true;
      return { record, enabled, approved: true, active: enabled };
    });
    const imported: SkillEntry[] = [...state.imported.values()].map(({ record, enabled, approvedSha }) => {
      const approved = approvedSha === record.sha256;
      return { record, enabled, approved, active: enabled && approved };
    });
    snapshot = [...builtins, ...imported].sort((a, b) => a.record.name.localeCompare(b.record.name));
    listeners.forEach((listener) => listener());
  };

  // Saving is queued so a quick sequence of changes lands in order. A failure is remembered, not thrown:
  // the skill stays usable for this session and the screen says it was not saved.
  const persist = (task: () => Promise<void>): Promise<void> => {
    const next = writes.then(task).then(
      () => { state.saveFailed = false; },
      () => { state.saveFailed = true; },
    );
    writes = next;
    return next.then(rebuild);
  };

  const countActive = () => snapshot.filter((entry) => entry.active).length;

  const store: SkillStore = {
    load(force = false) {
      if (loading && !force) return loading;
      loading = (async () => {
        const next = fresh();
        next.builtins = await builtinSkills();
        try {
          for (const [key, value] of await backend.readAll()) {
            if (key.startsWith(SKILL_PREFIX) && isStored(value)) {
              // Never trust what was saved: it is always an imported skill, and its checksum is worked out again
              // from its content. Text changed behind DCAT's back no longer matches what was approved.
              const record: SkillRecord = { ...value.record, source: 'imported', sha256: await skillDigest(value.record) };
              next.imported.set(record.name, { ...value, record });
            } else if (key.startsWith(BUILTIN_PREFIX) && typeof value === 'boolean') {
              next.builtinEnabled.set(key.slice(BUILTIN_PREFIX.length), value);
            }
          }
        } catch {
          // Storage is unavailable (some private modes): start with nothing saved. Nothing is said yet;
          // the first attempt to save a skill fails the same way and tells the person then.
        }
        // However many are saved as on, no more than the limit are used.
        const builtinNames = new Set(next.builtins.map((record) => record.name));
        const onNames = [
          ...next.builtins.filter((record) => next.builtinEnabled.get(record.name) === true).map((record) => record.name),
          ...[...next.imported.values()].filter((entry) => entry.enabled && entry.approvedSha === entry.record.sha256).map((entry) => entry.record.name),
        ].sort();
        for (const name of onNames.slice(SKILL_LIMITS.activeMax)) {
          if (builtinNames.has(name)) next.builtinEnabled.set(name, false);
          else next.imported.set(name, { ...next.imported.get(name)!, enabled: false });
        }
        next.loaded = true;
        state = next;
        rebuild();
      })();
      return loading;
    },
    entries: () => snapshot,
    saveFailed: () => state.saveFailed,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async active() {
      await store.load();
      return snapshot.filter((entry) => entry.active).map((entry) => entry.record);
    },

    async add(record, { enable, approve }) {
      await store.load();
      if (record.source !== 'imported') return { ok: false, reason: 'Only skills you add can be saved here.' };
      if (state.builtins.some((entry) => entry.name === record.name)) {
        return { ok: false, reason: `"${record.name}" is the name of a skill built into DCAT. Rename yours in its header and add it again.` };
      }
      if (!state.imported.has(record.name) && state.imported.size >= SKILL_LIMITS.importedMax) {
        return { ok: false, reason: `You can keep up to ${SKILL_LIMITS.importedMax} skills of your own. Remove one first.` };
      }
      const wasActive = snapshot.find((entry) => entry.record.name === record.name)?.active === true;
      if (enable && approve && !wasActive && countActive() >= SKILL_LIMITS.activeMax) {
        return { ok: false, reason: `Up to ${SKILL_LIMITS.activeMax} skills can be on at once, because the assistant chooses worse among many. Turn one off first, or add this one turned off.` };
      }
      const stored: StoredSkill = { record, enabled: enable && approve, approvedSha: approve ? record.sha256 : '' };
      state.imported.set(record.name, stored);
      await persist(() => backend.write(SKILL_PREFIX + record.name, stored));
      return { ok: true };
    },

    async setEnabled(name, enabled) {
      await store.load();
      const builtin = state.builtins.find((entry) => entry.name === name);
      const current = snapshot.find((entry) => entry.record.name === name);
      if (!current) return { ok: false, reason: 'That skill is no longer here.' };
      if (enabled && !current.active && countActive() >= SKILL_LIMITS.activeMax) {
        return { ok: false, reason: `Up to ${SKILL_LIMITS.activeMax} skills can be on at once. Turn one off first.` };
      }
      if (builtin) {
        state.builtinEnabled.set(name, enabled);
        await persist(() => backend.write(BUILTIN_PREFIX + name, enabled));
        return { ok: true };
      }
      const stored = state.imported.get(name);
      if (!stored) return { ok: false, reason: 'That skill is no longer here.' };
      if (enabled && stored.approvedSha !== stored.record.sha256) return { ok: false, reason: 'Review this skill before turning it on.' };
      const next = { ...stored, enabled };
      state.imported.set(name, next);
      await persist(() => backend.write(SKILL_PREFIX + name, next));
      return { ok: true };
    },

    async approve(name) {
      await store.load();
      const stored = state.imported.get(name);
      if (!stored) return { ok: false, reason: 'That skill is no longer here.' };
      const next = { ...stored, approvedSha: stored.record.sha256 };
      state.imported.set(name, next);
      await persist(() => backend.write(SKILL_PREFIX + name, next));
      return { ok: true };
    },

    async remove(name) {
      await store.load();
      if (!state.imported.delete(name)) return;
      await persist(() => backend.remove(SKILL_PREFIX + name));
    },

    async clear() {
      state = { ...fresh(), builtins: state.builtins, loaded: true };
      loading = null;
      await persist(() => backend.clearAll());
      // "Erase" also forgets which built-ins were on.
      rebuild();
    },
  };
  return store;
}

/** The app's own store. Tests make theirs with an in-memory backend. */
export const skillStore: SkillStore = createSkillStore();
