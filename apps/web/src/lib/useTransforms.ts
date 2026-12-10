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
 * not wait for warming, and a failed warm never fails the inventory. On the
 * hosted relay, warming calls interleave with inventory polls on the single
 * relay slot (one bundle between polls); bridge-side discovery itself runs
 * independently of those polls, so polling cadence may lag without delaying
 * discovery.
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
  /** Ids in the most recently offered inventory, for settle-time pruning. */
  let lastOffered: Set<string> | null = null;
  const outcomes = new Map<string, TransformOutcome>();
  /** Invalidated while its warm was in flight: refetch once after it settles. */
  const refetchAfterSettle = new Set<string>();
  let running = false;
  let cancelled = false;
  let activeKey: readonly string[] | null = null;
  let activeId: string | null = null;
  let lastEmitted: TransformPrefetchProgress | null = null;

  const emit = (): void => {
    if (cancelled) return;
    let completed = 0;
    let failed = 0;
    for (const outcome of outcomes.values()) {
      if (outcome === 'loaded') completed += 1;
      else failed += 1;
    }
    const next: TransformPrefetchProgress = {
      contextId: context.contextId,
      total: seen.size,
      completed,
      failed,
      active: running,
    };
    if (lastEmitted
      && lastEmitted.total === next.total
      && lastEmitted.completed === next.completed
      && lastEmitted.failed === next.failed
      && lastEmitted.active === next.active) return;
    lastEmitted = next;
    onProgress?.(next);
  };

  // A workspace switch clears this context's queries from the cache before
  // the hook's cleanup effect runs. Self-cancel on that removal so the drain
  // continuation (a microtask after the cancelled fetch settles) cannot start
  // one more call for the org the user just left.
  const unsubscribeFromCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'removed') return;
    const key = event.query.queryKey;
    if (key[0] !== 'transforms' || key[1] !== context.contextId) return;
    cancelled = true;
    pending.length = 0;
    pendingIds.clear();
    refetchAfterSettle.clear();
    unsubscribeFromCache();
  });

  const drain = async (): Promise<void> => {
    if (running || cancelled || pending.length === 0) return;
    running = true;
    emit();
    try {
      while (!cancelled) {
        const transform = pending.shift();
        if (!transform) break;
        const id = transformBundleId(transform);
        pendingIds.delete(id);
        if (!refetchAfterSettle.has(id) && isFreshBundle(queryClient, context.contextId, apiVersion, id)) {
          if (seen.has(id)) outcomes.set(id, 'loaded');
          emit();
          continue;
        }
        activeKey = transformBundleQueryKey(context.contextId, apiVersion, id);
        activeId = id;
        // An inventory refresh can invalidate this bundle while its warm is
        // in flight, but the fetch's success then clears that invalidation.
        // Re-check after every settle and force one genuinely fresh call per
        // such invalidation instead of serving the straddled bundle as fresh.
        let forceFresh = refetchAfterSettle.delete(id);
        for (;;) {
          try {
            if (forceFresh) {
              await queryClient.fetchQuery({
                ...transformBundleQueryOptions({ context, id, apiVersion }),
                retry: false,
                staleTime: 0,
              });
            } else {
              // Prefetch shares the drawer query, so React Query deduplicates
              // an in-flight request instead of issuing a second call.
              // Background warming never auto-retries: the drawer owns retry
              // UX, and a retried poison bundle would block the serial queue
              // for minutes.
              await queryClient.prefetchQuery({
                ...transformBundleQueryOptions({ context, id, apiVersion }),
                retry: false,
              });
            }
          } catch {
            // prefetchQuery never rejects and fetchQuery is the only throwing
            // path; the query state below records the outcome either way.
          }
          if (cancelled || !refetchAfterSettle.delete(id)) break;
          forceFresh = true;
        }
        activeKey = null;
        activeId = null;
        if (cancelled) break;
        const state = queryClient.getQueryState(transformBundleQueryKey(context.contextId, apiVersion, id));
        if (seen.has(id)) outcomes.set(id, state?.status === 'success' ? 'loaded' : 'failed');
        // A refresh may have removed the in-flight transform (exempt from
        // enqueue-time pruning); drop it from the denominator now it settled.
        if (lastOffered && !lastOffered.has(id)) {
          seen.delete(id);
          outcomes.delete(id);
          refetchAfterSettle.delete(id);
        }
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
      lastOffered = present;
      let changed = false;
      for (const id of [...seen]) {
        if (!present.has(id) && id !== activeId) {
          seen.delete(id);
          outcomes.delete(id);
          changed = true;
        }
      }
      if (pending.some((transform) => !present.has(transformBundleId(transform)))) {
        pending = pending.filter((transform) => present.has(transformBundleId(transform)));
        pendingIds.clear();
        for (const transform of pending) pendingIds.add(transformBundleId(transform));
        changed = true;
      }
      for (const transform of offered) {
        const id = transformBundleId(transform);
        if (pendingIds.has(id)) continue;
        if (id === activeId) {
          // In flight right now. An invalidation landing mid-flight must earn
          // one fresh call after settle (see drain), not a duplicate entry.
          const state = queryClient.getQueryState(transformBundleQueryKey(context.contextId, apiVersion, id));
          if (state?.isInvalidated) refetchAfterSettle.add(id);
          continue;
        }
        if (seen.has(id)) {
          const state = queryClient.getQueryState(transformBundleQueryKey(context.contextId, apiVersion, id));
          // A drawer-open retry may have succeeded since a warm failed; the
          // badge must not keep reporting that stale failure.
          if (outcomes.get(id) === 'failed' && state?.status === 'success' && !state.isInvalidated) {
            outcomes.set(id, 'loaded');
            changed = true;
            continue;
          }
          // Only a successfully warmed bundle earns a background re-warm, and
          // only after an explicit invalidation. A failed query also reports
          // isInvalidated in React Query, so raw invalidated alone must never
          // requeue: failed warms stay terminal here and the drawer retries.
          if (outcomes.get(id) !== 'loaded' || !state?.isInvalidated) continue;
          outcomes.delete(id);
        } else {
          seen.add(id);
        }
        pending.push(transform);
        pendingIds.add(id);
        changed = true;
      }
      if (changed) emit();
      void drain();
    },
    abort(): void {
      if (cancelled) return;
      cancelled = true;
      unsubscribeFromCache();
      pending.length = 0;
      pendingIds.clear();
      refetchAfterSettle.clear();
      // Cancelling the one in-flight query aborts its fetch signal, which is
      // how the underlying bridge request is released — unless a drawer is
      // observing the same query, in which case its fetch belongs to the user.
      if (activeKey) {
        const active = queryClient.getQueryCache().find({ queryKey: activeKey, exact: true });
        if (!active || active.getObserversCount() === 0) {
          void queryClient.cancelQueries({ queryKey: activeKey });
        }
      }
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
