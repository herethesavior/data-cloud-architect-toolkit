import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { LiveLookupResponse } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../api.ts';
import { createWorkspaceContext } from '../workspace.ts';
import { createLiveLookup, fetchUntilStopped, liveQueryKey, startLivePrefetch } from './engine.ts';
import { LIVE_LOOKUPS_PER_QUESTION } from './live.ts';
import type { LiveLookupFn } from './live.ts';
import { askInventoryState } from './snapshotState.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';

const context = createWorkspaceContext('live', { ...demoOrgs[0]!, alias: 'prod-org', orgId: '00DXX0000001PROD' })!;

const ok = (kind: LiveLookupResponse['kind'], name: string): LiveLookupResponse => ({
  kind, name, source: 'live', status: 'ok', apiVersion: '65.0', retrievedAt: '2026-12-30T00:00:00.000Z', truncated: false,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createLiveLookup', () => {
  function setup() {
    const queryClient = new QueryClient();
    const gates: Array<() => void> = [];
    const spy = vi.spyOn(api, 'liveMetadata').mockImplementation(async (_alias, kind, name) => {
      await new Promise<void>((resolve) => gates.push(resolve));
      return ok(kind, name);
    });
    const lookup = createLiveLookup({ queryClient, context, apiVersion: () => '65.0' });
    return { queryClient, lookup, spy, gates };
  }

  it('reads through the query cache, so the same read is made once, not once per ask', async () => {
    const { lookup, spy, gates } = setup();
    const signal = new AbortController().signal;
    const first = lookup({ kind: 'dmo', name: 'Individual__dlm' }, signal);
    const second = lookup({ kind: 'dmo', name: 'individual__DLM' }, signal);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates.forEach((open) => open());
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(1);
    // A later ask finds it cached.
    await lookup({ kind: 'dmo', name: 'Individual__dlm' }, signal);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toEqual(['prod-org', 'dmo', 'Individual__dlm', expect.objectContaining({ apiVersion: '65.0' })]);
  });

  it('counts the same read asked twice in one step once, against the allowance and the slots', async () => {
    const { lookup, spy, gates } = setup();
    const signal = new AbortController().signal;
    const twice = [lookup({ kind: 'dmo', name: 'Same__dlm' }, signal), lookup({ kind: 'dmo', name: 'same__DLM' }, signal)];
    // The two others still have both slots: neither was held up by the repeat.
    const others = ['A__dlm', 'B__dlm'].map((name) => lookup({ kind: 'dmo', name }, signal));
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates.forEach((open) => open());
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    gates.forEach((open) => open());
    await Promise.all([...twice, ...others]);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('runs at most two reads at once and makes the rest wait their turn', async () => {
    const { lookup, spy, gates } = setup();
    const signal = new AbortController().signal;
    const reads = ['A__dlm', 'B__dlm', 'C__dlm'].map((name) => lookup({ kind: 'dmo', name }, signal));
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(spy).toHaveBeenCalledTimes(2);
    gates[0]!();
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    gates.forEach((open) => open());
    await expect(Promise.all(reads)).resolves.toHaveLength(3);
  });

  it('allows a question only a few new reads, so a runaway model cannot queue a CLI process per step', async () => {
    const { lookup, spy, gates } = setup();
    const signal = new AbortController().signal;
    const names = Array.from({ length: LIVE_LOOKUPS_PER_QUESTION }, (_, index) => `Obj${index}__dlm`);
    const reads = names.map((name) => lookup({ kind: 'dmo', name }, signal));
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates.forEach((open) => open());
    await vi.waitFor(() => expect(gates).toHaveLength(LIVE_LOOKUPS_PER_QUESTION));
    gates.forEach((open) => open());
    await Promise.all(reads);
    await expect(lookup({ kind: 'dmo', name: 'OneTooMany__dlm' }, signal)).rejects.toThrow(/used its live lookups/);
    expect(spy).toHaveBeenCalledTimes(LIVE_LOOKUPS_PER_QUESTION);
  });

  it('stops waiting when the question is stopped, and cancels a read only this question started', async () => {
    const { lookup, queryClient, gates } = setup();
    const controller = new AbortController();
    const read = lookup({ kind: 'dmo', name: 'Slow__dlm' }, controller.signal);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    controller.abort();
    await expect(read).rejects.toThrow('aborted');
    await vi.waitFor(() => expect(queryClient.getQueryState(liveQueryKey(context.contextId, { kind: 'dmo', name: 'Slow__dlm' }))?.fetchStatus).toBe('idle'));
  });

  it('refuses outside a connected live org', async () => {
    const demo = createWorkspaceContext('demo', demoOrgs[0]!)!;
    const lookup = createLiveLookup({ queryClient: new QueryClient(), context: demo, apiVersion: () => null });
    await expect(lookup({ kind: 'dmo', name: 'Individual__dlm' }, new AbortController().signal)).rejects.toThrow(/connected org/);
  });
});

describe('fetchUntilStopped', () => {
  it('lets a stopped question detach without cancelling a read another view is still waiting on', async () => {
    const queryClient = new QueryClient();
    let release: (value: string) => void = () => undefined;
    const options = {
      queryKey: ['live', 'x'] as const,
      queryFn: () => new Promise<string>((resolve) => { release = resolve; }),
    };
    const other = queryClient.fetchQuery(options);
    const controller = new AbortController();
    const mine = fetchUntilStopped(queryClient, options, controller.signal);
    controller.abort();
    await expect(mine).rejects.toThrow('aborted');
    // Not started here, so not cancelled here.
    expect(queryClient.getQueryState(options.queryKey)?.fetchStatus).toBe('fetching');
    release('done');
    await expect(other).resolves.toBe('done');
  });
});

describe('startLivePrefetch', () => {
  const loading = askInventoryState(loadingSnapshot(['dmos', 'mappings']), { hasContext: true });
  const lookupFn = () => vi.fn<LiveLookupFn>(async (request) => ok(request.kind, request.name));

  it('starts the reads a question will need before the model has even been asked', () => {
    const lookup = lookupFn();
    const snapshot = loadingSnapshot(['dmos', 'mappings'], { dmos: [] });
    startLivePrefetch('Describe Individual__dlm please', snapshot, askInventoryState(snapshot, { hasContext: true }), lookup, new AbortController().signal);
    expect(lookup.mock.calls.map(([request]) => request)).toEqual([
      { kind: 'dmo', name: 'Individual__dlm' },
      { kind: 'mappings-for-dmo', name: 'Individual__dlm' },
    ]);
  });

  it('never reads what the snapshot has, what is fully loaded, or more than two things', () => {
    const lookup = lookupFn();
    startLivePrefetch('Describe OrderItem_DMO__dlm', demoInventory, askInventoryState(demoInventory, { hasContext: true }), lookup, new AbortController().signal);
    startLivePrefetch('Describe Brand_New__dlm', demoInventory, askInventoryState(demoInventory, { hasContext: true }), lookup, new AbortController().signal);
    expect(lookup).not.toHaveBeenCalled();

    const many = lookupFn();
    startLivePrefetch('A__dlm B__dlm C__dll D__cio', loadingSnapshot(['dmos', 'mappings', 'dlos', 'calculated-insights']), loading, many, new AbortController().signal);
    expect(many.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('ignores a name without a known suffix, and does nothing when live reads are not available', () => {
    const lookup = lookupFn();
    startLivePrefetch('Describe Individual please', loadingSnapshot(['dmos']), loading, lookup, new AbortController().signal);
    expect(lookup).not.toHaveBeenCalled();
    expect(() => startLivePrefetch('Individual__dlm', loadingSnapshot(['dmos']), loading, undefined, undefined)).not.toThrow();
  });

  it('swallows a failed read: the tool will try again if the model asks', async () => {
    const lookup = vi.fn<LiveLookupFn>(async () => { throw new Error('busy'); });
    const snapshot = loadingSnapshot(['dmos'], { dmos: [] });
    expect(() => startLivePrefetch('Individual__dlm', snapshot, askInventoryState(snapshot, { hasContext: true }), lookup, new AbortController().signal)).not.toThrow();
    await Promise.resolve();
  });
});
