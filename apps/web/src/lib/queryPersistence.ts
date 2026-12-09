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

/** IndexedDB holds larger inventory snapshots without localStorage's tight quota. */
export function createPersistedCacheStorage(): StringStorage {
  return {
    getItem: (key) => get<string>(key),
    setItem: (key, value) => set(key, value),
    removeItem: (key) => del(key),
  };
}

/**
 * Snapshots restored from IndexedDB are not re-validated; fill any family
 * array a snapshot predates before it reaches the app.
 */
type PersistedClientData = Awaited<ReturnType<NonNullable<Parameters<typeof createAsyncStoragePersister>[0]['deserialize']>>>;

function deserializePersistedClient(serialized: string): PersistedClientData {
  const parsed = JSON.parse(serialized) as {
    clientState?: { queries?: Array<{ state?: { data?: unknown } }> };
  };
  const queries = parsed.clientState?.queries;
  if (Array.isArray(queries)) {
    for (const query of queries) {
      const data = query.state?.data;
      if (data && typeof data === 'object' && Array.isArray((data as { capabilities?: unknown }).capabilities)) {
        query.state!.data = withFamilyDefaults(data as InventorySnapshot);
      }
    }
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
