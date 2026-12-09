import { useEffect, useRef, useSyncExternalStore } from 'react';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { DataTransform, InventorySnapshot, TransformBundle } from '@dcat/core';
import { api } from './api.ts';
import type { WorkspaceContext } from './workspace.ts';

/** How long a loaded transform bundle stays fresh without another call. */
export const TRANSFORM_BUNDLE_STALE_TIME_MS = 60_000;

/** The id the bundle endpoint and its cache key both use for one transform. */
export function transformBundleId(transform: DataTransform): string {
  return transform.id ?? transform.apiName;
}

/**
 * One cache key per org, API version, and transform. The workspace id and
 * resolved API version are part of the key so no detail, run history, or
 * schedule can leak across orgs, Demo/Live modes, or compatibility settings.
 * The drawer query and the background prefetch queue must share this key.
 */
export function transformBundleQueryKey(
  contextId: string,
  apiVersion: string | null | undefined,
  id: string,
): readonly ['transforms', string, string, 'bundle', string] {
  return ['transforms', contextId, apiVersion ?? 'none', 'bundle', id];
}

export function transformBundleQueryOptions(input: {
  context: WorkspaceContext | null;
  id: string | null;
  apiVersion?: string | null;
}) {
  const { context, id, apiVersion } = input;
  return queryOptions({
    queryKey: transformBundleQueryKey(context?.contextId ?? 'none', apiVersion, id ?? 'none'),
    queryFn: ({ signal }) => api.transformBundle(context!.alias!, id!, { signal, apiVersion }),
    enabled: Boolean(context?.alias && id),
    staleTime: TRANSFORM_BUNDLE_STALE_TIME_MS,
  });
}

function isFreshBundle(queryClient: QueryClient, contextId: string, apiVersion: string | null, id: string): boolean {
  const state = queryClient.getQueryState(transformBundleQueryKey(contextId, apiVersion, id));
  return state?.status === 'success'
    && !state.isInvalidated
    && Date.now() - state.dataUpdatedAt < TRANSFORM_BUNDLE_STALE_TIME_MS;
}

/** Show the inventory row immediately while the live bundle is still loading. */
export function seedTransformBundle(seed: DataTransform): TransformBundle {
  const loading = 'Showing the inventory summary while live detail loads.';
  return {
    transform: seed,
    runs: [],
    schedule: null,
    sections: { detail: 'not-started', runHistory: 'not-started', schedule: 'not-started' },
    messages: { detail: loading, runHistory: loading, schedule: loading },
  };
}

/**
 * Lazy, read-only transform detail. The query key includes the workspace id and
 * resolved API version so no detail, run history, or schedule can leak across
 * orgs, Demo/Live modes, or compatibility settings.
 */
export function useTransformBundle(
  context: WorkspaceContext | null,
  id: string | null,
  seed?: DataTransform | null,
  apiVersion?: string | null,
) {
  const placeholder = seed ? seedTransformBundle(seed) : undefined;
  return useQuery({
    ...transformBundleQueryOptions({ context, id, apiVersion }),
    placeholderData: placeholder,
  });
}

/**
 * Background warming of transform detail bundles while inventory loads.
 *
 * Detail remains a lazy per-transform call (its own cache key, never part of
 * the inventory snapshot, and never persisted to disk), but every transform
 * the inventory has loaded so far is queued and fetched one at a time.
 * Opening a transform whose bundle is already warm is then instant, and one
 * whose bundle is still queued or in flight simply joins the same query.
 * Inventory settlement is deliberately untouched: a finished inventory does
 * not wait for warming, and a failed warm never fails the inventory.
 */
export interface TransformPrefetchProgress {
  contextId: string;
  total: number;
  completed: number;
  failed: number;
  active: boolean;
}

export interface TransformPrefetchQueue {
  readonly contextId: string;
  readonly apiVersion: string | null;
  enqueue(transforms: Iterable<DataTransform>): void;
  abort(): void;
}

type TransformOutcome = 'loaded' | 'failed';

export function createTransformPrefetchQueue(options: {
  queryClient: QueryClient;
  context: WorkspaceContext;
  apiVersion: string | null;
  onProgress?: (progress: TransformPrefetchProgress) => void;
}): TransformPrefetchQueue {
  const { queryClient, context, apiVersion, onProgress } = options;
  let pending: DataTransform[] = [];
  const pendingIds = new Set<string>();
  /** Every distinct transform offered to this queue; the progress denominator. */
  const seen = new Set<string>();
  const outcomes = new Map<string, TransformOutcome>();
  let running = false;
  let cancelled = false;
  let activeKey: readonly string[] | null = null;
  let activeId: string | null = null;

  const emit = (): void => {
    if (cancelled) return;
    let completed = 0;
    let failed = 0;
    for (const outcome of outcomes.values()) {
      if (outcome === 'loaded') completed += 1;
      else failed += 1;
    }
    onProgress?.({
      contextId: context.contextId,
      total: seen.size,
      completed,
      failed,
      active: running,
    });
  };

  const drain = async (): Promise<void> => {
    if (running || cancelled) return;
    running = true;
    emit();
    try {
      while (!cancelled) {
        const transform = pending.shift();
        if (!transform) break;
        const id = transformBundleId(transform);
        pendingIds.delete(id);
        if (isFreshBundle(queryClient, context.contextId, apiVersion, id)) {
          outcomes.set(id, 'loaded');
          emit();
          continue;
        }
        activeKey = transformBundleQueryKey(context.contextId, apiVersion, id);
        activeId = id;
        // Prefetch shares the drawer query, so React Query deduplicates an
        // in-flight request instead of issuing a second call for one bundle.
        await queryClient.prefetchQuery(transformBundleQueryOptions({ context, id, apiVersion }));
        activeKey = null;
        activeId = null;
        if (cancelled) break;
        const state = queryClient.getQueryState(transformBundleQueryKey(context.contextId, apiVersion, id));
        if (seen.has(id)) outcomes.set(id, state?.status === 'success' ? 'loaded' : 'failed');
        emit();
      }
    } finally {
      running = false;
      activeKey = null;
      activeId = null;
      emit();
    }
  };

  return {
    contextId: context.contextId,
    apiVersion,
    enqueue(transforms: Iterable<DataTransform>): void {
      if (cancelled) return;
      const offered = [...transforms];
      // A refresh can remove a transform; the denominator must describe the
      // current inventory, not every transform ever seen by this queue. The
      // in-flight item is exempt so its outcome still lands when it settles.
      const present = new Set(offered.map((transform) => transformBundleId(transform)));
      let pruned = false;
      for (const id of [...seen]) {
        if (!present.has(id) && id !== activeId) {
          seen.delete(id);
          outcomes.delete(id);
          pruned = true;
        }
      }
      if (pending.some((transform) => !present.has(transformBundleId(transform)))) {
        pending = pending.filter((transform) => present.has(transformBundleId(transform)));
        pendingIds.clear();
        for (const transform of pending) pendingIds.add(transformBundleId(transform));
        pruned = true;
      }
      let added = false;
      for (const transform of offered) {
        const id = transformBundleId(transform);
        if (pendingIds.has(id)) continue;
        if (seen.has(id)) {
          // Already warmed, in flight, or failed once. Only an explicit
          // invalidation (an inventory refresh) earns a fresh background
          // attempt; a failed warm is retried by opening the transform.
          const state = queryClient.getQueryState(transformBundleQueryKey(context.contextId, apiVersion, id));
          if (!state?.isInvalidated) continue;
          outcomes.delete(id);
        } else {
          seen.add(id);
        }
        pending.push(transform);
        pendingIds.add(id);
        added = true;
      }
      if (added || pruned) emit();
      void drain();
    },
    abort(): void {
      if (cancelled) return;
      cancelled = true;
      pending.length = 0;
      pendingIds.clear();
      // Cancelling the one in-flight query aborts its fetch signal, which is
      // how the underlying bridge request is released.
      if (activeKey) void queryClient.cancelQueries({ queryKey: activeKey });
    },
  };
}

let prefetchProgress: TransformPrefetchProgress | null = null;
const prefetchListeners = new Set<() => void>();

function setTransformPrefetchProgress(next: TransformPrefetchProgress | null): void {
  if (prefetchProgress === next) return;
  prefetchProgress = next;
  for (const listener of [...prefetchListeners]) listener();
}

function subscribeToTransformPrefetchProgress(listener: () => void): () => void {
  prefetchListeners.add(listener);
  return () => {
    prefetchListeners.delete(listener);
  };
}

function transformPrefetchSnapshot(): TransformPrefetchProgress | null {
  return prefetchProgress;
}

/** Warming progress for one workspace, or null when nothing is warming. */
export function useTransformPrefetchProgress(
  contextId: string | null,
): TransformPrefetchProgress | null {
  const current = useSyncExternalStore(
    subscribeToTransformPrefetchProgress,
    transformPrefetchSnapshot,
    transformPrefetchSnapshot,
  );
  return current && current.contextId === contextId ? current : null;
}

/**
 * Queue every transform the inventory has loaded so far, one bundle at a
 * time, for as long as this workspace stays selected. Partial snapshots land
 * throughout inventory loading, so warming starts with the first transform
 * page and keeps pace behind the remaining families. Demo mode has fixture
 * bundles locally and never queues a call.
 */
export function useTransformDetailPrefetch(
  context: WorkspaceContext | null,
  inventory: InventorySnapshot | null | undefined,
): void {
  const queryClient = useQueryClient();
  const queueRef = useRef<TransformPrefetchQueue | null>(null);

  useEffect(() => {
    const eligible = Boolean(context && context.mode === 'live' && context.alias && inventory);
    if (!eligible) {
      queueRef.current?.abort();
      queueRef.current = null;
      setTransformPrefetchProgress(null);
      return;
    }
    const activeContext = context!;
    const apiVersion = inventory!.apiVersion ?? null;
    let queue = queueRef.current;
    if (!queue || queue.contextId !== activeContext.contextId || queue.apiVersion !== apiVersion) {
      queue?.abort();
      queue = createTransformPrefetchQueue({
        queryClient,
        context: activeContext,
        apiVersion,
        // An aborted queue never emits again, so an identity check on the
        // published progress is enough to keep replacements authoritative.
        onProgress: (progress) => {
          if (queueRef.current?.contextId === progress.contextId) {
            setTransformPrefetchProgress(progress.total > 0 ? progress : null);
          }
        },
      });
      queueRef.current = queue;
    }
    queue.enqueue(inventory!.dataTransforms);
  }, [context, inventory, queryClient]);

  useEffect(() => () => {
    queueRef.current?.abort();
    queueRef.current = null;
    setTransformPrefetchProgress(null);
  }, []);
}
