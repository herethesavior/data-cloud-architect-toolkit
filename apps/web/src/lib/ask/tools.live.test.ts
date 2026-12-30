import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLineageGraph } from '@dcat/exporters';
import { demoInventory, demoTransformBundles } from '@dcat/test-fixtures';
import type { InventorySnapshot, LiveLookupResponse } from '@dcat/core';
import { LIVE_SOFT_BUDGET_MS } from './live.ts';
import type { LiveLookupFn, LiveRecord, LiveRequest } from './live.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';
import { runTool } from './tools.ts';
import type { ToolContext } from './tools.ts';

const DMO_NAME = 'OrderItem_DMO__dlm';
const dmo = demoInventory.dmos.find((entry) => entry.apiName === DMO_NAME)!;
const dmoMappings = demoInventory.mappings.filter((mapping) => mapping.targetObject === DMO_NAME);

function response(kind: LiveLookupResponse['kind'], name: string, extra: Partial<LiveLookupResponse> = {}): LiveLookupResponse {
  return { kind, name, source: 'live', status: 'ok', apiVersion: '65.0', retrievedAt: '2026-12-30T00:00:00.000Z', truncated: false, ...extra };
}

/** A DMO the snapshot has not loaded yet: DMOs and mappings are still arriving. */
const withoutDmo: InventorySnapshot = loadingSnapshot(['dmos', 'mappings'], {
  dmos: demoInventory.dmos.filter((entry) => entry.apiName !== DMO_NAME),
  mappings: [],
});

function contextFor(inventory: InventorySnapshot, liveLookup?: LiveLookupFn, overrides: Partial<ToolContext> = {}) {
  const liveRecords = new Map<string, LiveRecord>();
  const context: ToolContext = {
    inventory,
    graph: buildLineageGraph(inventory),
    loadExplanation: vi.fn(async () => null),
    ...(liveLookup ? { liveLookup } : {}),
    liveRecords,
    ...overrides,
  };
  return { context, liveRecords };
}

async function call(name: string, input: Record<string, unknown>, context: ToolContext, signal?: AbortSignal) {
  const outcome = await runTool(name, input, context, signal);
  return { ...outcome, data: JSON.parse(outcome.content) as Record<string, any> };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('describe_object while the inventory is still loading', () => {
  it('reads an exact API name the snapshot lacks from the org, with its mappings, side by side', async () => {
    const started: LiveRequest[] = [];
    const lookup: LiveLookupFn = vi.fn(async (request) => {
      started.push(request);
      // Neither read may finish before both have started: they run together, not one after the other.
      await Promise.resolve();
      expect(started.map((entry) => entry.kind).sort()).toEqual(['dmo', 'mappings-for-dmo']);
      return request.kind === 'dmo'
        ? response('dmo', DMO_NAME, { item: dmo })
        : response('mappings-for-dmo', DMO_NAME, { items: dmoMappings });
    });
    const { context, liveRecords } = contextFor(withoutDmo, lookup);

    const result = await call('describe_object', { apiName: DMO_NAME }, context);

    expect(result.isError).toBe(false);
    expect(result.live).toBe(true);
    expect(result.data.source).toBe('read live from the org just now');
    expect(result.data.ref).toBe(`dmo:${DMO_NAME}`);
    expect(result.data.fieldCount).toBe(dmo.fields.length);
    expect(result.data.mappings.length).toBeGreaterThan(0);
    expect(result.data.notLoadedYet).toMatch(/Still loading/);
    expect(result.evidence).toContain(`dmo:${DMO_NAME}`);
    expect(liveRecords.get(`dmo:${DMO_NAME}`.toLowerCase())).toMatchObject({ kind: 'dmo', apiName: DMO_NAME });
    expect(result.summary).toMatch(/from the org/);
  });

  it('says so when a live read was cut to stay small', async () => {
    const lookup: LiveLookupFn = async (request) => request.kind === 'dmo'
      ? response('dmo', DMO_NAME, { item: dmo, truncated: true })
      : response('mappings-for-dmo', DMO_NAME, { items: dmoMappings });
    const { context } = contextFor(withoutDmo, lookup);
    const result = await call('describe_object', { apiName: DMO_NAME }, context);
    expect(result.data.readWasCut).toMatch(/cut to stay small/);
    const whole = await call('describe_object', { apiName: DMO_NAME }, contextFor(withoutDmo, async (request) => response(request.kind, DMO_NAME, request.kind === 'dmo' ? { item: dmo } : { items: [] })).context);
    expect(whole.data.readWasCut).toBeUndefined();
  });

  it('never goes live once the family is fully loaded: a missing name is simply not there', async () => {
    const lookup = vi.fn<LiveLookupFn>();
    const { context } = contextFor(demoInventory, lookup);
    const result = await call('describe_object', { apiName: 'Nope__dlm' }, context);
    expect(result.isError).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('never goes live for a family this user cannot read', async () => {
    const forbidden = loadingSnapshot(['dmos'], {
      dmos: [],
      capabilities: [
        ...demoInventory.capabilities.filter((capability) => capability.family !== 'dmos'),
        { family: 'dmos', status: 'forbidden', endpoint: '/ssot/data-model-objects', apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 },
      ],
    });
    const lookup = vi.fn<LiveLookupFn>();
    const { context } = contextFor(forbidden, lookup);
    const result = await call('describe_object', { apiName: DMO_NAME, kind: 'dmo' }, context);
    expect(result.isError).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not read a label from the org (only an exact API name can be), and says what is loading', async () => {
    const lookup = vi.fn<LiveLookupFn>();
    const { context } = contextFor(withoutDmo, lookup);
    const result = await call('describe_object', { apiName: 'Order Item DMO' }, context);
    expect(result.isError).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    expect(result.data.error).toMatch(/Still loading/);
    expect(result.data.error).toMatch(/exact API name/);
  });

  it('uses a record that arrived while the question was being answered, without a live read', async () => {
    const lookup = vi.fn<LiveLookupFn>();
    const { context } = contextFor(withoutDmo, lookup, { latest: () => ({ inventory: demoInventory, graph: buildLineageGraph(demoInventory) }) });
    const result = await call('describe_object', { apiName: DMO_NAME }, context);
    expect(result.isError).toBe(false);
    expect(result.live).toBeUndefined();
    expect(result.data.source).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('reads only the mappings when the DMO is in the snapshot but its mappings are not', async () => {
    const snapshot = loadingSnapshot(['mappings'], { mappings: [] });
    const lookup = vi.fn<LiveLookupFn>(async (request) => response(request.kind, DMO_NAME, { items: dmoMappings }));
    const { context } = contextFor(snapshot, lookup);
    const result = await call('describe_object', { apiName: DMO_NAME }, context);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith({ kind: 'mappings-for-dmo', name: DMO_NAME }, expect.anything());
    expect(result.data.source).toBe('snapshot, with mappings read live');
    expect(result.data.mappings.length).toBeGreaterThan(0);
    expect(result.live).toBe(true);
  });

  it('says plainly when the org has no such object, or will not let this user read it', async () => {
    const absent = contextFor(withoutDmo, async (request) => response(request.kind, DMO_NAME, { status: 'not-found' }));
    const missing = await call('describe_object', { apiName: DMO_NAME }, absent.context);
    expect(missing.isError).toBe(true);
    // Not "does not exist": the lookup cannot see every data space, so it says what it did not find.
    expect(missing.data.error).toMatch(/did not return an object with that name/);
    expect(missing.data.error).toMatch(/may sit in a data space this lookup does not search/);

    const denied = contextFor(withoutDmo, async (request) => response(request.kind, DMO_NAME, { status: 'forbidden', message: 'No access' }));
    const blocked = await call('describe_object', { apiName: DMO_NAME }, denied.context);
    expect(blocked.data.error).toMatch(/does not let this user read it/);
  });

  it('gives up waiting after the soft budget and says the read is still going', async () => {
    vi.useFakeTimers();
    const never = new Promise<LiveLookupResponse>(() => undefined);
    const { context } = contextFor(withoutDmo, () => never);
    const pending = call('describe_object', { apiName: DMO_NAME }, context);
    await vi.advanceTimersByTimeAsync(LIVE_SOFT_BUDGET_MS + 10);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.data.error).toMatch(/has not come back yet/);
  });

  it('lets a stop through instead of reporting it as a failed lookup', async () => {
    const controller = new AbortController();
    const lookup: LiveLookupFn = async () => {
      controller.abort();
      throw new Error('aborted');
    };
    const { context } = contextFor(withoutDmo, lookup);
    await expect(runTool('describe_object', { apiName: DMO_NAME }, context, controller.signal)).rejects.toThrow();
  });

  it('tries both object kinds in parallel when the name gives no hint, and keeps the one that exists', async () => {
    const kinds: string[] = [];
    const lookup: LiveLookupFn = async (request) => {
      kinds.push(request.kind);
      return request.kind === 'dlo'
        ? response('dlo', 'Mystery', { item: demoInventory.dlos[0]! })
        : response(request.kind, 'Mystery', { status: 'not-found' });
    };
    const snapshot = loadingSnapshot(['dlos', 'dmos'], { dlos: [], dmos: [] });
    const { context } = contextFor(snapshot, lookup);
    const result = await call('describe_object', { apiName: 'Mystery' }, context);
    expect(kinds.sort()).toEqual(['dlo', 'dmo']);
    expect(result.isError).toBe(false);
    expect(result.data.ref).toBe(`dlo:${demoInventory.dlos[0]!.apiName}`);
  });
});

describe('get_definition while the inventory is still loading', () => {
  const insight = demoInventory.calculatedInsights[0]!;

  it('reads an exact insight name from the org', async () => {
    const snapshot = loadingSnapshot(['calculated-insights'], { calculatedInsights: [] });
    const lookup = vi.fn<LiveLookupFn>(async () => response('insight', insight.apiName, { item: insight }));
    const { context, liveRecords } = contextFor(snapshot, lookup);
    const result = await call('get_definition', { kind: 'insight', name: insight.apiName }, context);
    expect(result.isError).toBe(false);
    expect(result.live).toBe(true);
    expect(result.data.source).toBe('read live from the org just now');
    expect(result.evidence).toContain(`insight:${insight.apiName}`);
    expect(liveRecords.size).toBe(1);
  });

  it('does not read from the org when the snapshot already has the answer', async () => {
    const lookup = vi.fn<LiveLookupFn>();
    const { context } = contextFor(demoInventory, lookup);
    const result = await call('get_definition', { kind: 'insight', name: insight.apiName }, context);
    expect(result.isError).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('explain_transform while the inventory is still loading', () => {
  const transform = demoInventory.dataTransforms.find((entry) => entry.apiName === 'Enrich_Order_Items__dtm')!;
  const explanation = demoTransformBundles[transform.id ?? transform.apiName]!.explanation!;
  const snapshot = loadingSnapshot(['data-transforms'], { dataTransforms: [] });

  it('explains a transform by exact id before the snapshot lists it', async () => {
    const loadExplanation = vi.fn(async () => explanation);
    const { context, liveRecords } = contextFor(snapshot, vi.fn<LiveLookupFn>(), { loadExplanation });
    const result = await call('explain_transform', { name: transform.apiName }, context);
    expect(result.isError).toBe(false);
    expect(result.live).toBe(true);
    expect(loadExplanation).toHaveBeenCalledWith({ apiName: transform.apiName }, expect.anything());
    expect(result.data.source).toBe('read live from the org just now');
    expect(result.data.steps.length).toBeGreaterThan(0);
    expect(liveRecords.size).toBe(1);
  });

  it('reports a transform the org does not have as not found, with nothing to cite', async () => {
    const { context, liveRecords } = contextFor(snapshot, vi.fn<LiveLookupFn>(), { loadExplanation: async () => null });
    const result = await call('explain_transform', { name: 'No_Such_Transform' }, context);
    expect(result.isError).toBe(true);
    expect(result.evidence).toEqual([]);
    expect(liveRecords.size).toBe(0);
  });

  it('does not read a transform from the org once transforms are loaded', async () => {
    const loadExplanation = vi.fn(async () => explanation);
    const { context } = contextFor(demoInventory, vi.fn<LiveLookupFn>(), { loadExplanation });
    const result = await call('explain_transform', { name: 'No_Such_Transform' }, context);
    expect(result.isError).toBe(true);
    expect(loadExplanation).not.toHaveBeenCalled();
  });
});

describe('the other tools while the inventory is still loading', () => {
  it('find_objects says a miss may just be loading, and points at exact names', async () => {
    const { context } = contextFor(withoutDmo, vi.fn<LiveLookupFn>());
    const result = await call('find_objects', { query: 'zzzz nothing' }, context);
    expect(result.data.matches).toEqual([]);
    expect(result.data.note).toMatch(/Nothing in this snapshot matches yet\. Still loading/);
    expect(result.data.note).toMatch(/exact API name/);
  });

  it('find_objects marks a list of one kind as possibly incomplete while that kind loads', async () => {
    const { context } = contextFor(withoutDmo);
    const dmos = await call('find_objects', { type: 'dmo' }, context);
    expect(dmos.data.listMayBeIncomplete).toBe(true);
    const dlos = await call('find_objects', { type: 'dlo' }, context);
    expect(dlos.data.listMayBeIncomplete).toBeUndefined();
  });

  it('a complete snapshot adds no loading notes at all', async () => {
    const { context } = contextFor(demoInventory);
    const result = await call('find_objects', { query: 'order item' }, context);
    expect(result.data.stillLoading).toBeUndefined();
    expect(result.data.listMayBeIncomplete).toBeUndefined();
    const impact = await call('analyze_impact', { object: DMO_NAME }, context);
    expect(impact.data.stillLoading).toBeUndefined();
  });

  it('trace_field, analyze_impact and list_gaps say the picture is incomplete while loading', async () => {
    const { context } = contextFor(loadingSnapshot(['mappings']));
    const impact = await call('analyze_impact', { object: DMO_NAME }, context);
    expect(impact.data.stillLoading).toMatch(/Still loading: Mappings/);
    expect(impact.data.snapshotComplete).toBe(false);
    const gaps = await call('list_gaps', {}, context);
    expect(gaps.data.loading).toMatchObject({ phase: 'loading' });
    expect(gaps.data.loading.stillLoading).toContain('Mappings');
  });
});
