import type { Query } from '@tanstack/react-query';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import type { InventorySnapshot } from '@dcat/core';
import { del, get, set } from 'idb-keyval';
import { withFamilyDefaults } from './inventory.ts';
import type { WorkspaceMode } from './workspace.ts';
import { isWorkspaceContextId } from './workspace.ts';

/** Persisted snapshots expire after a week; the UI's stale threshold is much shorter. */
export const PERSISTED_CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
// v3: snapshots gained the segments family; old caches are schema-stale.
// Bump this in the same change that alters the InventorySnapshot shape or
// its defaults; main.tsx derives the restore buster from the same constant
// so the storage key and buster can never drift apart.
export const PERSISTED_CACHE_VERSION = 'v3';
export const PERSISTED_CACHE_KEY = `dcat.inventory-cache.${PERSISTED_CACHE_VERSION}`;

/** Options for the two data sets that are allowed to survive a reload. */
export const persistedQueryOptions = {
  staleTime: Number.POSITIVE_INFINITY,
  gcTime: PERSISTED_CACHE_MAX_AGE,
  refetchOnMount: false,
  refetchOnReconnect: false,
  refetchOnWindowFocus: false,
} as const;

/**
 * Both builds share one org-list policy. Before a hosted bridge pairs,
 * `org.list` is expected to fail; auto-retry would enqueue another relay
 * operation on a timer, and a late retry can land between `org.connect` and
 * the first inventory load. Local reads use the same no-retry rule so the
 * error surface (with its explicit Retry action) appears identically.
 */
export function orgsQueryOptions() {
  return { ...persistedQueryOptions, retry: false, retryOnMount: false };
}

type StringStorage = {
  getItem: (key: string) => Promise<string | null | undefined>;
  setItem: (key: string, value: string) => Promise<unknown>;
  removeItem: (key: string) => Promise<void>;
};

export const CACHE_CLEAR_EPOCH_KEY = 'dcat.cacheClearedAt';

function readCacheClearEpoch(): number {
  try {
    return Number(window.localStorage.getItem(CACHE_CLEAR_EPOCH_KEY) ?? 0) || 0;
  } catch {
    return 0;
  }
}

/** The newest clear epoch this tab knows about (its own clears included). */
let knownCacheClearEpoch = typeof window === 'undefined' ? 0 : readCacheClearEpoch();

/** IndexedDB holds larger inventory snapshots without localStorage's tight quota. */
export function createPersistedCacheStorage(): StringStorage {
  return {
    getItem: (key) => get<string>(key),
    setItem: (key, value) => {
      // Another tab cleared the cache after this tab booted: stop writing so
      // this tab's in-memory snapshot cannot resurrect cleared metadata on
      // the next reload. The clearing tab updates knownCacheClearEpoch, so
      // its own fresh writes still land.
      if (readCacheClearEpoch() > knownCacheClearEpoch) return Promise.resolve();
      return set(key, value);
    },
    removeItem: (key) => del(key),
  };
}

/**
 * Snapshots restored from IndexedDB are not re-validated; fill any family
 * array a snapshot predates before it reaches the app.
 */
type PersistedClientData = Awaited<ReturnType<NonNullable<Parameters<typeof createAsyncStoragePersister>[0]['deserialize']>>>;

function isValidPersistedSnapshot(data: unknown): data is InventorySnapshot {
  if (!data || typeof data !== 'object') return false;
  const record = data as { capabilities?: unknown; warnings?: unknown; org?: { alias?: unknown } };
  return Array.isArray(record.capabilities)
    && Array.isArray(record.warnings)
    && typeof record.org?.alias === 'string';
}

/** Mirrors the orgSummary environment enum in @dcat/core (domain.ts). */
const ORG_ENVIRONMENTS = new Set(['production', 'sandbox', 'scratch', 'dev-hub', 'other', 'unknown']);

/** Entry-level org contract: an alias identifies the row; everything else is repaired or defaulted. */
function normalizePersistedOrgs(data: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(data)) return null;
  const orgs: Array<Record<string, unknown>> = [];
  for (const entry of data) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.alias !== 'string' || !record.alias) continue;
    orgs.push({
      ...record,
      environment: typeof record.environment === 'string' && ORG_ENVIRONMENTS.has(record.environment)
        ? record.environment
        : 'unknown',
      source: record.source === 'demo-fixture' ? 'demo-fixture' : 'salesforce-cli',
    });
  }
  return orgs;
}

const PERSISTED_ARRAY_FIELDS = [
  'dataSpaces', 'dlos', 'dmos', 'mappings', 'dataStreams', 'dataTransforms',
  'calculatedInsights', 'segments', 'activations', 'activationTargets',
  'identityResolutions', 'dataGraphs', 'dataActions', 'dataActionTargets', 'relationships',
] as const;

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Entry-level snapshot contract: explorers dereference fields/fieldMappings
 * arrays, warning codes, and progress families unconditionally, and there is
 * no error boundary to catch a crash loop. Missing arrays are repaired from
 * defaults; structurally broken entries drop the whole snapshot so it
 * refetches instead of white-screening every reload.
 */
function normalizePersistedSnapshot(data: InventorySnapshot): InventorySnapshot | null {
  const record = data as unknown as Record<string, unknown>;
  if (!Array.isArray(record.warnings)
    || record.warnings.some((warning) => !isRecordValue(warning)
      || typeof warning.code !== 'string'
      || typeof warning.message !== 'string')) {
    return null;
  }
  const progress = record.progress;
  if (progress !== undefined && progress !== null) {
    if (!isRecordValue(progress)) return null;
    if (progress.families !== undefined
      && (!Array.isArray(progress.families) || progress.families.some((family) => !isRecordValue(family)))) {
      return null;
    }
  }
  if (!Array.isArray(record.capabilities)
    || record.capabilities.some((capability) => !isRecordValue(capability)
      || typeof capability.family !== 'string'
      || typeof capability.message !== 'string')) {
    return null;
  }
  // Explorers dereference provenance (endpoint/confidence/retrieved) on every
  // row family unconditionally; a row without it crashes drawers and CSV
  // exports on every reload instead of refetching a clean snapshot.
  const hasProvenance = (row: Record<string, unknown>): boolean =>
    isRecordValue(row.provenance) && typeof row.provenance.sourceEndpoint === 'string';
  const apiNameFamilies: ReadonlySet<string> = new Set([
    'dataSpaces', 'dlos', 'dmos', 'dataStreams', 'dataTransforms',
  ]);
  for (const field of PERSISTED_ARRAY_FIELDS) {
    const rows = record[field];
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || rows.some((row) => !isRecordValue(row))) return null;
    if (rows.some((row) => !hasProvenance(row as Record<string, unknown>))) return null;
    if (apiNameFamilies.has(field)
      && rows.some((row) => typeof (row as Record<string, unknown>).apiName !== 'string')) return null;
    if (field === 'dataTransforms'
      && rows.some((row) => {
        const transform = row as Record<string, unknown>;
        // Null is schema-valid (the producer emits it when no lineage was
        // recovered); only non-list shapes violate the render contract.
        const stringList = (value: unknown) => value === undefined || value === null
          || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
        return !stringList(transform.inputs) || !stringList(transform.outputs);
      })) return null;
    if (field === 'relationships'
      && rows.some((row) => {
        const edge = row as Record<string, unknown>;
        return typeof edge.source !== 'string' || typeof edge.target !== 'string';
      })) return null;
    if (field === 'dlos' || field === 'dmos') {
      record[field] = rows.map((row) => {
        if ('fields' in row && !Array.isArray(row.fields)) return null;
        return { ...row, fields: Array.isArray(row.fields) ? row.fields.filter(isRecordValue) : [] };
      });
      if ((record[field] as unknown[]).includes(null)) return null;
    }
    if (field === 'mappings') {
      record[field] = rows.map((row) => {
        if ('fieldMappings' in row && !Array.isArray(row.fieldMappings)) return null;
        return {
          ...row,
          fieldMappings: Array.isArray(row.fieldMappings) ? row.fieldMappings.filter(isRecordValue) : [],
        };
      });
      if ((record[field] as unknown[]).includes(null)) return null;
    }
  }
  return data;
}

export function deserializePersistedClient(serialized: string): PersistedClientData {
  let parsed: { clientState?: { queries?: Array<{ queryKey?: unknown; state?: { data?: unknown } }> } };
  try {
    parsed = JSON.parse(serialized);
  } catch {
    // Corrupt storage must restore to an empty client (then refetch), never
    // throw during boot or discard silently on every reload.
    return { clientState: { queries: [] } } as unknown as PersistedClientData;
  }
  const queries = parsed.clientState?.queries;
  if (Array.isArray(queries)) {
    // Persisted entries are trusted only as far as their render contract:
    // a wrong-shape snapshot hydrating as success crashes explorers on
    // every reload (no error boundary) and is never overwritten, because
    // rendering dies before any new persistable write. Drop malformed
    // queries so they refetch instead.
    parsed.clientState!.queries = queries.filter((query) => {
      const data = query.state?.data;
      if (isOrgQueryKey((query.queryKey ?? []) as readonly unknown[])) {
        const orgs = normalizePersistedOrgs(data);
        if (!orgs) return false;
        query.state!.data = orgs;
        return true;
      }
      if (isInventoryQueryKey((query.queryKey ?? []) as readonly unknown[])) {
        if (!isValidPersistedSnapshot(data)) return false;
        const capabilities = (data.capabilities as unknown[]).filter(
          (entry) => entry !== null && typeof entry === 'object',
        );
        const normalized = normalizePersistedSnapshot({ ...data, capabilities } as InventorySnapshot);
        if (!normalized) return false;
        query.state!.data = withFamilyDefaults(normalized);
        return true;
      }
      return false;
    });
  }
  return parsed as PersistedClientData;
}

/** Shared with the app root so Settings can remove the same IndexedDB entry. */
export const dcatPersister = createAsyncStoragePersister({
  key: PERSISTED_CACHE_KEY,
  storage: createPersistedCacheStorage(),
  // Keep the window where a fresh reload could miss the latest snapshot small.
  throttleTime: 100,
  deserialize: deserializePersistedClient,
});

export async function clearPersistedCache(): Promise<void> {
  knownCacheClearEpoch = Date.now();
  try {
    window.localStorage.setItem(CACHE_CLEAR_EPOCH_KEY, String(knownCacheClearEpoch));
  } catch { /* Storage may be unavailable; the IndexedDB removal below still runs. */ }
  try {
    await dcatPersister.removeClient();
  } catch {
    // IndexedDB may be unavailable; there is nothing persisted to remove.
  }
}

function isOrgQueryKey(key: readonly unknown[]): key is readonly ['orgs', WorkspaceMode] {
  return key.length === 2 && key[0] === 'orgs' && (key[1] === 'demo' || key[1] === 'live');
}

function isInventoryQueryKey(key: readonly unknown[]): key is readonly ['inventory', string] {
  return key.length === 2 && key[0] === 'inventory' && isWorkspaceContextId(key[1]);
}

/**
 * Persistence is an explicit allowlist. Session tokens, pairing codes, health
 * checks, transform details, and disabled-query placeholders never reach disk.
 */
export function shouldPersistQuery(query: Query): boolean {
  if (query.state.status !== 'success') return false;
  if (isOrgQueryKey(query.queryKey)) return true;
  if (!isInventoryQueryKey(query.queryKey)) return false;
  // A running snapshot is work in progress, not a result. Reloading it would
  // show a spinner for a discovery nobody is running anymore. Terminal partial
  // snapshots stay cached so a reload can render rows while revalidating.
  const snapshot = query.state.data as InventorySnapshot | undefined;
  return !snapshot?.progress || snapshot.progress.state !== 'running';
}
