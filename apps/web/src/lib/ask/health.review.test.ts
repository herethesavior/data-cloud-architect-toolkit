// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { buildLineageGraph } from '@dcat/exporters';
import { demoInventory } from '@dcat/test-fixtures';
import type { DataStream, DataTransform, InventorySnapshot } from '@dcat/core';
import { buildHealth, buildOverview } from './overview.ts';
import { askInventoryState } from './snapshotState.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';
import { runTool } from './tools.ts';
import type { LiveLookupFn } from './live.ts';
import type { ToolContext } from './tools.ts';

// Problems a strict review found in what the health check calls broken, stale or unused.

const stream = (overrides: Partial<DataStream>): DataStream => ({ ...demoInventory.dataStreams[0]!, apiName: 'Probe_Stream', label: 'Probe Stream', status: null, lastRunStatus: null, lastRefreshAt: null, sourceConnectionStatus: null, ...overrides } as DataStream);
const transform = (overrides: Partial<DataTransform>): DataTransform => ({ ...demoInventory.dataTransforms[0]!, apiName: 'Probe_Transform', label: 'Probe Transform', lastRunAt: null, lastRunStatus: null, schedule: null, type: 'batch', status: null, ...overrides } as DataTransform);

function health(inventory: InventorySnapshot, focus: 'all' | 'problems' | 'stale' | 'unused' = 'all') {
  return buildHealth(inventory, buildLineageGraph(inventory), askInventoryState(inventory, { hasContext: true }), focus);
}
const only = (streams: DataStream[], extra: Partial<InventorySnapshot> = {}): InventorySnapshot => ({ ...demoInventory, dataStreams: streams, dataTransforms: [], ...extra });
const issuesOf = (report: ReturnType<typeof health>) => report.problems.map((item) => `${item.apiName}: ${item.issue}`);

describe('a stream that is not active or not connected', () => {
  it('is reported, and "Inactive" and "Disconnected" are not mistaken for "active" and "connected"', () => {
    const report = health(only([stream({ status: 'INACTIVE', lastRunStatus: 'NONE', sourceConnectionStatus: 'Disconnected' })]), 'problems');
    expect(issuesOf(report)).toEqual(['Probe_Stream: status inactive; connection disconnected']);
  });

  it('flags a connection that is "Not connected", and leaves an active, connected stream alone', () => {
    expect(issuesOf(health(only([stream({ status: 'ACTIVE', sourceConnectionStatus: 'NOT_CONNECTED', lastRunStatus: 'SUCCESS' })]), 'problems'))).toEqual(['Probe_Stream: connection not_connected']);
    expect(issuesOf(health(only([stream({ status: 'ACTIVE', sourceConnectionStatus: 'Connected', lastRunStatus: 'SUCCESS' })]), 'problems'))).toEqual([]);
  });

  it('is not also called "active but never run"', () => {
    const report = health(only([stream({ status: 'INACTIVE', lastRunStatus: 'NONE' })]), 'problems');
    expect(issuesOf(report).join(' ')).not.toMatch(/never run/);
    expect(issuesOf(health(only([stream({ status: 'ACTIVE', lastRunStatus: 'NONE' })]), 'problems'))).toEqual(['Probe_Stream: active but has never run']);
  });

  it('is not judged stale as if it were active', () => {
    const old = '2026-01-01T00:00:00.000Z';
    const inventory = only([stream({ status: 'INACTIVE', lastRefreshAt: old })], { generatedAt: '2026-12-01T00:00:00.000Z' });
    expect(health(inventory, 'stale').stale).toEqual([]);
    expect(health(only([stream({ status: 'ACTIVE', lastRefreshAt: old })], { generatedAt: '2026-12-01T00:00:00.000Z' }), 'stale').stale).toHaveLength(1);
  });
});

describe('the last run of a stream', () => {
  it('is a problem only when it failed, not while it is still going', () => {
    for (const running of ['IN_PROGRESS', 'RUNNING', 'Queued']) {
      expect(issuesOf(health(only([stream({ status: 'ACTIVE', lastRunStatus: running })]), 'problems')), running).toEqual([]);
    }
    for (const bad of ['FAILED', 'Error', 'CANCELLED']) {
      expect(issuesOf(health(only([stream({ status: 'ACTIVE', lastRunStatus: bad })]), 'problems'))[0], bad).toMatch(/last run/);
    }
  });

  it('is not read as the stream\'s own status when a list response had no status and the snapshot copied the run outcome', () => {
    // status === lastRunStatus is the copy; it says nothing about whether the stream is active.
    const copied = stream({ status: 'SUCCESS', lastRunStatus: 'SUCCESS', lastRefreshAt: '2026-01-01T00:00:00.000Z' });
    const inventory = only([copied], { generatedAt: '2026-12-01T00:00:00.000Z' });
    expect(issuesOf(health(inventory, 'problems'))).toEqual([]);
    expect(health(inventory, 'stale').stale).toHaveLength(1);
  });
});

describe('a transform that has never run', () => {
  it('is found when Salesforce reports NONE, in the health check and in the overview', () => {
    const inventory: InventorySnapshot = { ...demoInventory, dataStreams: [], dataTransforms: [transform({ lastRunStatus: 'NONE' }), transform({ apiName: 'Other', lastRunStatus: null })] };
    expect(issuesOf(health(inventory, 'problems'))).toEqual(['Probe_Transform: no run recorded', 'Other: no run recorded']);
    const overview = buildOverview(inventory) as { transforms: { neverRun: number } };
    expect(overview.transforms.neverRun).toBe(2);
  });

  it('is not counted once it has a real result', () => {
    const inventory: InventorySnapshot = { ...demoInventory, dataStreams: [], dataTransforms: [transform({ lastRunStatus: 'SUCCESS', lastRunAt: '2026-11-01T00:00:00.000Z' })] };
    expect(issuesOf(health(inventory, 'problems'))).toEqual([]);
  });
});

describe('what could not be checked', () => {
  it('says a type "could not be read", not "still loading", when it is not on its way', () => {
    const blocked: InventorySnapshot = {
      ...demoInventory,
      capabilities: [
        ...demoInventory.capabilities.filter((capability) => capability.family !== 'data-streams'),
        { family: 'data-streams', status: 'forbidden', endpoint: '/ssot/data-streams', apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 },
      ],
    };
    const note = health(blocked, 'unused').notChecked.join(' ');
    expect(note).toMatch(/data streams could not be read/);
    expect(note).not.toMatch(/still loading data-streams/);
  });

  it('still says "still loading" for a type that really is on its way, in words', () => {
    const note = health(loadingSnapshot(['data-streams']), 'unused').notChecked.join(' ');
    expect(note).toMatch(/still loading data streams/);
  });
});

describe('lookup details', () => {
  const baseTools = (extra: Partial<ToolContext> = {}): ToolContext => ({
    inventory: demoInventory, graph: buildLineageGraph(demoInventory), loadExplanation: async () => null, ...extra,
  });

  it('treats a null or empty limit as "not given", not as one', async () => {
    const withNull = JSON.parse((await runTool('find_objects', { query: 'order', limit: null }, baseTools())).content) as { matches: unknown[] };
    const withEmpty = JSON.parse((await runTool('find_objects', { query: 'order', limit: '' }, baseTools())).content) as { matches: unknown[] };
    const normal = JSON.parse((await runTool('find_objects', { query: 'order' }, baseTools())).content) as { matches: unknown[] };
    expect(withNull.matches.length).toBe(normal.matches.length);
    expect(withEmpty.matches.length).toBe(normal.matches.length);
    expect(normal.matches.length).toBeGreaterThan(1);
    const two = JSON.parse((await runTool('find_objects', { query: 'order', limit: '2' }, baseTools())).content) as { matches: unknown[] };
    expect(two.matches).toHaveLength(2);
  });

  it('does not spend live reads on a calculated insight when asked to describe it as an object', async () => {
    const lookup = vi.fn<LiveLookupFn>();
    const loading = loadingSnapshot(['calculated-insights', 'dmos', 'dlos']);
    await runTool('describe_object', { apiName: 'Account_Engagement_Score__cio' }, baseTools({ inventory: loading, graph: buildLineageGraph(loading), liveLookup: lookup }));
    expect(lookup).not.toHaveBeenCalled();
  });

  it('builds the lineage graph only for the lookups that use it', async () => {
    let built = 0;
    const latest = () => ({
      inventory: demoInventory,
      get graph() {
        built += 1;
        return buildLineageGraph(demoInventory);
      },
    });
    const context = baseTools({ latest });
    await runTool('find_objects', { query: 'order' }, context);
    await runTool('describe_object', { apiName: 'Account_DMO__dlm' }, context);
    await runTool('org_overview', {}, context);
    expect(built).toBe(0);
    await runTool('list_gaps', {}, context);
    expect(built).toBeGreaterThan(0);
  });
});
