// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import type { TransformBundle } from '@dcat/core';
import { api } from './api.ts';
import { createWorkspaceContext } from './workspace.ts';
import {
  createTransformPrefetchQueue,
  seedTransformBundle,
  transformBundleId,
  transformBundleQueryKey,
  useTransformBundle,
  useTransformDetailPrefetch,
  useTransformPrefetchProgress,
} from './useTransforms.ts';
import type { TransformPrefetchProgress } from './useTransforms.ts';

vi.mock('./api.ts', () => ({ api: { transformBundle: vi.fn() } }));

const context = createWorkspaceContext('live', demoOrgs[0]!)!;
const transform = demoInventory.dataTransforms[0]!;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function wrapper({ children }: PropsWithChildren) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe('useTransformBundle', () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.clearAllMocks();
  });

  it('shows the inventory transform immediately while live detail is pending', () => {
    vi.mocked(api.transformBundle).mockReturnValue(new Promise(() => undefined));

    const { result } = renderHook(
      () => useTransformBundle(context, transform.apiName, transform, '67.0'),
      { wrapper },
    );

    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.transform).toBe(transform);
    expect(api.transformBundle).toHaveBeenCalledWith(
      context.alias,
      transform.apiName,
      expect.objectContaining({ apiVersion: '67.0' }),
    );
  });

  it('stays pending without an inventory seed', () => {
    vi.mocked(api.transformBundle).mockReturnValue(new Promise(() => undefined));

    const { result } = renderHook(
      () => useTransformBundle(context, transform.apiName, null, '67.0'),
      { wrapper },
    );

    expect(result.current.isPending).toBe(true);
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it('reports an error instead of presenting the placeholder as loaded detail', async () => {
    vi.mocked(api.transformBundle).mockRejectedValue(new Error('connector offline'));

    const { result } = renderHook(
      () => useTransformBundle(context, transform.apiName, transform, '67.0'),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({ message: 'connector offline' });
  });

  it('uses a fresh key when the resolved API version changes', () => {
    vi.mocked(api.transformBundle).mockReturnValue(new Promise(() => undefined));
    const props = {
      context,
      id: transform.apiName,
      seed: transform,
      apiVersion: '67.0',
    };

    const { rerender } = renderHook(
      (value: typeof props) => useTransformBundle(value.context, value.id, value.seed, value.apiVersion),
      { wrapper, initialProps: props },
    );
    rerender({ ...props, apiVersion: '68.0' });

    const keys = queryClient.getQueryCache().findAll({ queryKey: ['transforms'] })
      .map((query) => query.queryKey);
    expect(keys.some((key) => key.includes('67.0'))).toBe(true);
    expect(keys.some((key) => key.includes('68.0'))).toBe(true);
    expect(api.transformBundle).toHaveBeenLastCalledWith(
      context.alias,
      transform.apiName,
      expect.objectContaining({ apiVersion: '68.0' }),
    );
  });
});

const queuedTransforms = demoInventory.dataTransforms.slice(0, 3);

describe('createTransformPrefetchQueue', () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.clearAllMocks();
  });

  it('loads bundles one at a time in inventory order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    vi.mocked(api.transformBundle).mockImplementation((_alias, id) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const found = demoInventory.dataTransforms.find((entry) => transformBundleId(entry) === id)!;
      return new Promise<TransformBundle>((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve(seedTransformBundle(found));
        });
      });
    });
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue(queuedTransforms);
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.transformBundle).mock.calls[0]?.[1]).toBe(transformBundleId(queuedTransforms[0]!));

    resolvers[0]!();
    await waitFor(() => expect(api.transformBundle).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.transformBundle).mock.calls[1]?.[1]).toBe(transformBundleId(queuedTransforms[1]!));

    resolvers[1]!();
    await waitFor(() => expect(api.transformBundle).toHaveBeenCalledTimes(3));
    resolvers[2]!();

    await waitFor(() => expect(progress.at(-1)).toMatchObject({
      contextId: context.contextId,
      total: 3,
      completed: 3,
      failed: 0,
      active: false,
    }));
    expect(maxInFlight).toBe(1);
    queue.abort();
  });

  it('counts an already warm bundle without calling the API again', async () => {
    const [warm, cold] = queuedTransforms;
    queryClient.setQueryData(
      transformBundleQueryKey(context.contextId, '67.0', transformBundleId(warm!)),
      seedTransformBundle(warm!),
    );
    vi.mocked(api.transformBundle).mockResolvedValue(seedTransformBundle(cold!));
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([warm!, cold!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 2, completed: 2, active: false }));
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.transformBundle).mock.calls[0]?.[1]).toBe(transformBundleId(cold!));
    queue.abort();
  });

  it('records a failed warm and keeps loading the rest of the queue', async () => {
    const [failed, loaded] = queuedTransforms;
    vi.mocked(api.transformBundle)
      .mockRejectedValueOnce(new Error('bridge busy'))
      .mockResolvedValue(seedTransformBundle(loaded!));
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([failed!, loaded!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({
      total: 2,
      completed: 1,
      failed: 1,
      active: false,
    }));
    queue.abort();
  });

  it('never requeues a failed warm on later inventory snapshots', async () => {
    // Regression: React Query marks errored queries isInvalidated, so raw
    // invalidated must never requeue a failed warm.
    const [failed, loaded] = queuedTransforms;
    vi.mocked(api.transformBundle)
      .mockRejectedValueOnce(new Error('relay down'))
      .mockResolvedValue(seedTransformBundle(loaded!));
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([failed!, loaded!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 2, completed: 1, failed: 1, active: false }));
    const progressEvents = progress.length;
    queue.enqueue([failed!, loaded!]);
    queue.enqueue([failed!, loaded!]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(api.transformBundle).toHaveBeenCalledTimes(2);
    expect(progress).toHaveLength(progressEvents);
    expect(progress.at(-1)).toMatchObject({ total: 2, completed: 1, failed: 1 });
    queue.abort();
  });

  it('does not inherit the production retry:1 default for background warms', async () => {
    const prodClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
    vi.mocked(api.transformBundle).mockRejectedValue(new Error('bridge busy'));
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient: prodClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([queuedTransforms[0]!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 1, failed: 1, active: false }));
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    queue.abort();
    prodClient.clear();
  });

  it('refetches a bundle invalidated while its warm was in flight', async () => {
    const [only] = queuedTransforms;
    const key = transformBundleQueryKey(context.contextId, '67.0', transformBundleId(only!));
    let resolveFirst: ((bundle: TransformBundle) => void) | undefined;
    let calls = 0;
    vi.mocked(api.transformBundle).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return new Promise<TransformBundle>((resolve) => { resolveFirst = resolve; });
      return Promise.resolve(seedTransformBundle(only!));
    });
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([only!]);
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    await queryClient.invalidateQueries({ queryKey: key });
    queue.enqueue([only!]);
    resolveFirst!(seedTransformBundle(only!));

    await waitFor(() => expect(api.transformBundle).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 1, completed: 1, failed: 0, active: false }));
    queue.abort();
  });

  it('prunes an in-flight transform removed by a refresh at settle time', async () => {
    const [removed, kept] = queuedTransforms;
    let resolveFirst: ((bundle: TransformBundle) => void) | undefined;
    let calls = 0;
    vi.mocked(api.transformBundle).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return new Promise<TransformBundle>((resolve) => { resolveFirst = resolve; });
      return Promise.resolve(seedTransformBundle(kept!));
    });
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([removed!, kept!]);
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    queue.enqueue([kept!]);
    resolveFirst!(seedTransformBundle(removed!));

    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 1, completed: 1, failed: 0, active: false }));
    expect(api.transformBundle).toHaveBeenCalledTimes(2);
    queue.abort();
  });

  it('self-cancels when the workspace cache drops this context queries', async () => {
    const [first, second] = queuedTransforms;
    let resolveFirst: ((bundle: TransformBundle) => void) | undefined;
    let calls = 0;
    vi.mocked(api.transformBundle).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return new Promise<TransformBundle>((resolve) => { resolveFirst = resolve; });
      return Promise.resolve(seedTransformBundle(second!));
    });
    const queue = createTransformPrefetchQueue({ queryClient, context, apiVersion: '67.0' });

    queue.enqueue([first!, second!]);
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    queryClient.removeQueries({
      queryKey: transformBundleQueryKey(context.contextId, '67.0', transformBundleId(first!)),
    });
    resolveFirst!(seedTransformBundle(first!));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    queue.abort();
  });

  it('serves a warmed bundle to the drawer without another call', async () => {
    const [only] = queuedTransforms;
    vi.mocked(api.transformBundle).mockResolvedValue(seedTransformBundle(only!));
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([only!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ completed: 1, active: false }));
    expect(api.transformBundle).toHaveBeenCalledTimes(1);

    const { result } = renderHook(
      () => useTransformBundle(context, transformBundleId(only!), only!, '67.0'),
      { wrapper },
    );
    expect(result.current.isSuccess).toBe(true);
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.data?.transform).toBe(only!);
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    queue.abort();
  });

  it('stops after abort instead of issuing the queued calls', async () => {
    const resolvers: Array<(bundle: TransformBundle) => void> = [];
    vi.mocked(api.transformBundle).mockImplementation(() => new Promise<TransformBundle>((resolve) => {
      resolvers.push(resolve);
    }));
    const queue = createTransformPrefetchQueue({ queryClient, context, apiVersion: '67.0' });

    queue.enqueue(queuedTransforms);
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
    queue.abort();
    resolvers[0]!(seedTransformBundle(queuedTransforms[0]!));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
  });

  it('requeues a warmed bundle only after explicit invalidation', async () => {
    const [only] = queuedTransforms;
    vi.mocked(api.transformBundle).mockResolvedValue(seedTransformBundle(only!));
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([only!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 1, completed: 1 }));
    queue.enqueue([only!]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(api.transformBundle).toHaveBeenCalledTimes(1);

    await queryClient.invalidateQueries({
      queryKey: transformBundleQueryKey(context.contextId, '67.0', transformBundleId(only!)),
    });
    queue.enqueue([only!]);
    await waitFor(() => expect(api.transformBundle).toHaveBeenCalledTimes(2));
    queue.abort();
  });

  it('drops removed transforms from the progress denominator', async () => {
    const [kept, removed] = queuedTransforms;
    vi.mocked(api.transformBundle).mockImplementation((_alias, id) => {
      const found = demoInventory.dataTransforms.find((entry) => transformBundleId(entry) === id)!;
      return Promise.resolve(seedTransformBundle(found));
    });
    const progress: TransformPrefetchProgress[] = [];
    const queue = createTransformPrefetchQueue({
      queryClient,
      context,
      apiVersion: '67.0',
      onProgress: (next) => progress.push(next),
    });

    queue.enqueue([kept!, removed!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 2, completed: 2 }));

    queue.enqueue([kept!]);
    await waitFor(() => expect(progress.at(-1)).toMatchObject({ total: 1, completed: 1, failed: 0 }));
    expect(api.transformBundle).toHaveBeenCalledTimes(2);
    queue.abort();
  });
});

describe('useTransformDetailPrefetch', () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.clearAllMocks();
  });

  it('warms every loaded transform and publishes progress', async () => {
    vi.mocked(api.transformBundle).mockImplementation((_alias, id) => {
      const found = demoInventory.dataTransforms.find((entry) => transformBundleId(entry) === id)!;
      return Promise.resolve(seedTransformBundle(found));
    });
    const inventory = {
      ...structuredClone(demoInventory),
      apiVersion: '67.0',
      dataTransforms: structuredClone(demoInventory.dataTransforms.slice(0, 2)),
    };

    const { result } = renderHook(
      () => {
        useTransformDetailPrefetch(context, inventory);
        return useTransformPrefetchProgress(context.contextId);
      },
      { wrapper },
    );

    await waitFor(() => expect(result.current).toMatchObject({
      contextId: context.contextId,
      total: 2,
      completed: 2,
      failed: 0,
      active: false,
    }));
    expect(api.transformBundle).toHaveBeenCalledTimes(2);
  });

  it('aborts warming when the workspace switches away mid-flight', async () => {
    const demoContext = createWorkspaceContext('demo', demoOrgs[0]!)!;
    let resolveFirst: ((bundle: TransformBundle) => void) | undefined;
    let calls = 0;
    vi.mocked(api.transformBundle).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return new Promise<TransformBundle>((resolve) => { resolveFirst = resolve; });
      return Promise.resolve(seedTransformBundle(transform));
    });
    const inventory = {
      ...structuredClone(demoInventory),
      apiVersion: '67.0',
      dataTransforms: structuredClone(demoInventory.dataTransforms.slice(0, 2)),
    };
    type HookProps = { ctx: typeof context; inv: typeof inventory };
    const { result, rerender } = renderHook(
      (props: HookProps) => {
        useTransformDetailPrefetch(props.ctx, props.inv);
        return useTransformPrefetchProgress(props.ctx.contextId);
      },
      { wrapper, initialProps: { ctx: context, inv: inventory } as HookProps },
    );

    await waitFor(() => expect(api.transformBundle).toHaveBeenCalledTimes(1));
    rerender({ ctx: demoContext, inv: inventory });
    expect(result.current).toBeNull();
    resolveFirst!(seedTransformBundle(transform));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(api.transformBundle).toHaveBeenCalledTimes(1);
  });

  it('never queues a call in demo mode', async () => {
    const demoContext = createWorkspaceContext('demo', demoOrgs[0]!)!;
    vi.mocked(api.transformBundle).mockResolvedValue(seedTransformBundle(transform));
    const inventory = { ...structuredClone(demoInventory), apiVersion: '67.0' };

    const { result } = renderHook(
      () => {
        useTransformDetailPrefetch(demoContext, inventory);
        return useTransformPrefetchProgress(demoContext.contextId);
      },
      { wrapper },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(result.current).toBeNull();
    expect(api.transformBundle).not.toHaveBeenCalled();
  });
});
