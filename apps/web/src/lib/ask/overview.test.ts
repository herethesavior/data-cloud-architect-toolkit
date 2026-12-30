import { describe, expect, it } from 'vitest';
import { buildLineageGraph } from '@dcat/exporters';
import { demoInventory } from '@dcat/test-fixtures';
import type { InventorySnapshot } from '@dcat/core';
import { buildHealth, buildOverview, CANNOT_SEE, STALE_AFTER_DAYS } from './overview.ts';
import { askInventoryState } from './snapshotState.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';

const stateOf = (inventory: InventorySnapshot) => askInventoryState(inventory, { hasContext: true });
const health = (inventory: InventorySnapshot, focus: Parameters<typeof buildHealth>[3] = 'all') =>
  buildHealth(inventory, buildLineageGraph(inventory), stateOf(inventory), focus);

describe('buildOverview', () => {
  const overview = buildOverview(demoInventory);

  it('counts what is in the org and groups it by data space', () => {
    expect(overview.totals).toMatchObject({
      dataStreams: demoInventory.dataStreams.length,
      dataLakeObjects: demoInventory.dlos.length,
      dataModelObjects: demoInventory.dmos.length,
      transforms: demoInventory.dataTransforms.length,
    });
    expect(overview.dataSpaces.length).toBeGreaterThan(0);
    const inSpaces = overview.dataSpaces.reduce((sum, row) => sum + row.dlos, 0) + 0;
    expect(inSpaces).toBeLessThanOrEqual(demoInventory.dlos.length);
    expect(overview.moreDataSpaces).toBe(0);
  });

  it('says where the data comes from and how much of the model is mapped', () => {
    expect(overview.sources[0]).toMatchObject({ source: 'Salesforce CRM', streams: 4 });
    expect(overview.pipeline.dlosFedByAStream).toMatch(/^\d+ of \d+$/);
    expect(overview.pipeline.dmosWithMappings).toMatch(/^\d+ of \d+$/);
    expect(overview.pipeline.fieldsMapped).toMatch(/\d+ of \d+ fields on mapped DMOs \(\d+%\)/);
  });

  it('summarises transforms, audiences and how fresh the streams are', () => {
    expect(overview.transforms.total).toBe(demoInventory.dataTransforms.length);
    expect(Object.keys(overview.transforms.byType).length).toBeGreaterThan(0);
    expect(overview.audience.segments).toBe(demoInventory.segments.length);
    expect(overview.freshness.streamsWithRunStatus).toBe(demoInventory.dataStreams.length);
    expect(overview.freshness.oldestStreamRefresh! <= overview.freshness.newestStreamRefresh!).toBe(true);
  });

  it('stays small however big the org is', () => {
    const big: InventorySnapshot = {
      ...demoInventory,
      dataStreams: Array.from({ length: 300 }, (_, index) => ({ ...demoInventory.dataStreams[0]!, apiName: `S${index}`, sourceConnectorLabel: `Source ${index % 40}`, dataSpace: `space_${index % 30}` })),
    };
    const result = buildOverview(big);
    expect(result.sources.length).toBeLessThanOrEqual(8);
    expect(result.dataSpaces.length).toBeLessThanOrEqual(8);
    expect(result.moreDataSpaces).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThan(5_000);
  });

  it('is honest about what DCAT cannot see', () => {
    expect(CANNOT_SEE.join(' ')).toMatch(/Monitoring Center/);
    expect(CANNOT_SEE.join(' ')).toMatch(/Audit Trail/);
    expect(CANNOT_SEE.join(' ')).toMatch(/metadata only/);
  });
});

describe('buildHealth: problems', () => {
  it('finds a stream whose last run failed, and a stream that is paused', () => {
    const report = health(demoInventory, 'problems');
    expect(report.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'stream', apiName: 'Cases_Stream', issue: 'last run failed' }),
      expect.objectContaining({ kind: 'stream', apiName: 'Web_Events_Stream', issue: 'status paused' }),
    ]));
    // A healthy stream is not listed.
    expect(report.problems.some((item) => item.apiName === 'Accounts_Stream')).toBe(false);
    expect(report.rules.join(' ')).toMatch(/inferred|not proof/);
  });

  it('flags an active stream that has never run, and a failed transform', () => {
    const snapshot: InventorySnapshot = {
      ...demoInventory,
      dataStreams: [{ ...demoInventory.dataStreams[0]!, apiName: 'Idle_Stream', status: 'ACTIVE', lastRunStatus: 'NONE', lastRefreshAt: null }],
      dataTransforms: [{ ...demoInventory.dataTransforms[0]!, apiName: 'Broken_Transform', lastRunStatus: 'Failed', status: 'Active' }],
    };
    const report = health(snapshot, 'problems');
    expect(report.problems.map((item) => `${item.apiName}: ${item.issue}`)).toEqual(expect.arrayContaining([
      'Idle_Stream: active but has never run',
      'Broken_Transform: last run failed',
    ]));
  });

  it('says so when this snapshot has no stream run results, instead of reporting a clean bill of health', () => {
    const old: InventorySnapshot = {
      ...demoInventory,
      dataStreams: demoInventory.dataStreams.map(({ lastRunStatus: _run, lastRefreshAt: _at, ...rest }) => rest),
    };
    const report = health(old, 'problems');
    expect(report.notChecked.join(' ')).toMatch(/predates them/);
  });
});

describe('buildHealth: stale', () => {
  it(`calls a scheduled stream stale after ${STALE_AFTER_DAYS} days without a run, and not before`, () => {
    const snapshot: InventorySnapshot = {
      ...demoInventory,
      generatedAt: '2026-11-17T20:00:00.000Z',
      dataStreams: [
        { ...demoInventory.dataStreams[0]!, apiName: 'Old_Stream', status: 'ACTIVE', lastRunStatus: 'SUCCESS', lastRefreshAt: '2026-11-01T00:00:00.000Z' },
        { ...demoInventory.dataStreams[0]!, apiName: 'Fresh_Stream', status: 'ACTIVE', lastRunStatus: 'SUCCESS', lastRefreshAt: '2026-11-16T00:00:00.000Z' },
      ],
    };
    const report = health(snapshot, 'stale');
    expect(report.stale.map((item) => item.apiName)).toEqual(['Old_Stream']);
    expect(report.stale[0]!.issue).toMatch(/last refreshed 16 days before this snapshot/);
  });
});

describe('buildHealth: unused (inferred)', () => {
  it('finds a lake object nothing loads or reads, and says it is only inferred', () => {
    const snapshot: InventorySnapshot = {
      ...demoInventory,
      dlos: [...demoInventory.dlos, { ...demoInventory.dlos[0]!, apiName: 'Orphan__dll', label: 'Orphan' }],
    };
    const report = health(snapshot, 'unused');
    expect(report.unused).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'dlo', apiName: 'Orphan__dll', issue: 'no stream or transform loads it and nothing reads it' }),
    ]));
    expect(report.rules.join(' ')).toMatch(/not proof/);
  });

  it('flags every audience as never activated when nothing is activated', () => {
    const report = health({ ...demoInventory, activations: [] }, 'unused');
    const segments = report.unused.filter((item) => item.kind === 'segment');
    expect(segments.length).toBe(Math.min(demoInventory.segments.length, 8));
    expect(segments[0]!.issue).toBe('not sent to any activation target');
  });

  it('does not judge a type that is still loading: it says what it did not check', () => {
    const snapshot = loadingSnapshot(['mappings', 'data-transforms']);
    const report = health(snapshot, 'unused');
    expect(report.notChecked.join(' ')).toMatch(/Lake objects nothing loads or reads: still loading/);
    expect(report.unused.some((item) => item.kind === 'dlo')).toBe(false);
  });

  it('keeps each list short and reports the full count', () => {
    const many: InventorySnapshot = {
      ...demoInventory,
      dlos: [...demoInventory.dlos, ...Array.from({ length: 40 }, (_, index) => ({ ...demoInventory.dlos[0]!, apiName: `Orphan${index}__dll` }))],
    };
    const report = health(many, 'unused');
    expect(report.unused).toHaveLength(8);
    expect(report.totalUnused).toBeGreaterThanOrEqual(40);
  });
});
