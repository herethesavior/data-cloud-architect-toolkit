import { describe, expect, it } from 'vitest';
import { chunkRelayResult } from '@dcat/core';
import {
  RESOURCE_FAMILIES,
  type DiscoveryProgress,
  type FamilyProgress,
  type InventorySnapshot,
  type ResourceFamily,
  type RetrievalWarning,
} from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';
import { withFamilyDefaults } from './inventory.ts';
import { mergeInventorySnapshot } from './inventoryMerge.ts';

type FamilyOverrides = Partial<Record<ResourceFamily, Partial<FamilyProgress>>>;
type RowOverrides = Partial<Pick<
  InventorySnapshot,
  'dataSpaces' | 'dlos' | 'dmos' | 'mappings' | 'dataStreams' | 'dataTransforms' | 'relationships'
>>;

const FAMILY_FIELDS = {
  'data-spaces': 'dataSpaces',
  dlos: 'dlos',
  dmos: 'dmos',
  mappings: 'mappings',
  'data-streams': 'dataStreams',
  'data-transforms': 'dataTransforms',
  'calculated-insights': 'calculatedInsights',
  segments: 'segments',
  activations: 'activations',
  'activation-targets': 'activationTargets',
  'identity-resolutions': 'identityResolutions',
  'data-graphs': 'dataGraphs',
  'data-actions': 'dataActions',
  'data-action-targets': 'dataActionTargets',
} as const satisfies Record<ResourceFamily, keyof InventorySnapshot>;

function progress(state: DiscoveryProgress['state'], overrides: FamilyOverrides = {}): DiscoveryProgress {
  const families = RESOURCE_FAMILIES.map((family) => ({
    family,
    status: 'not-started' as FamilyProgress['status'],
    loaded: 0,
    total: null,
    pagesFetched: 0,
    hasMore: false,
    error: null,
    ...overrides[family],
  }));
  return {
    sessionId: 'session-1',
    generation: 'generation-1',
    state,
    loaded: families.reduce((sum, family) => sum + family.loaded, 0),
    total: null,
    families,
    message: null,
  };
}

function snapshot(
  rows: RowOverrides = {},
  discovery = progress('running'),
  warnings: RetrievalWarning[] = [],
): InventorySnapshot {
  return {
    ...structuredClone(demoInventory),
    dataSpaces: [],
    dlos: [],
    dmos: [],
    mappings: [],
    dataStreams: [],
    dataTransforms: [],
    relationships: [],
    ...rows,
    progress: discovery,
    warnings,
  } as InventorySnapshot;
}

function manyDlos(count: number): InventorySnapshot['dlos'] {
  const row = demoInventory.dlos[0]!;
  return Array.from({ length: count }, (_, index) => ({
    ...structuredClone(row),
    apiName: `DLO_${index}`,
  })) as InventorySnapshot['dlos'];
}

describe('mergeInventorySnapshot', () => {
  it('dedupes name-only rows whose provenance differs between snapshots', () => {
    // Name-only activation rows arrive per overlapping scope with different
    // provenance; neither the name tier nor the fingerprint may split them.
    const activation = {
      id: null,
      name: 'Act One',
      developerName: null,
      status: null,
      provenance: { sourceEndpoint: '/ssot/activations', retrievedAt: '2026-11-18T00:00:00.000Z' },
    };
    const previous = snapshot({ activations: [structuredClone(activation)] } as never);
    const incoming = snapshot({
      activations: [{
        ...structuredClone(activation),
        provenance: { sourceEndpoint: '/ssot/activations?dataspace=sales_space', retrievedAt: '2026-11-18T00:05:00.000Z' },
      }],
    } as never);

    const merged = mergeInventorySnapshot(previous, incoming);

    expect(merged.activations).toHaveLength(1);
  });

  it('reconciles case-variant API names into one updated row', () => {
    const previous = snapshot({ dlos: [{ ...demoInventory.dlos[0]!, apiName: 'Account__dll' }] });
    const incoming = snapshot({ dlos: [{ ...demoInventory.dlos[0]!, apiName: 'account__dll' }] });

    const merged = mergeInventorySnapshot(previous, incoming);

    expect(merged.dlos).toHaveLength(1);
    expect(merged.dlos[0]!.apiName).toBe('account__dll');
  });


  it('unions warnings across chunks of one chunked sequence without keeping stale generations', () => {
    // Partitioned chunks each carry only their slice of the source warnings;
    // merging the sequence must reconstruct the full set, while a later
    // generation replaces it instead of resurrecting stale warnings.
    const warning = (index: number): RetrievalWarning => ({
      family: 'dlos',
      code: 'EXPECTED_COUNT_MISMATCH',
      message: `warning ${index}`,
      severity: 'warning',
    });
    const source = snapshot({ dlos: manyDlos(12) }, progress('complete', {
      dlos: { status: 'complete', loaded: 12, pagesFetched: 3 },
    }), [warning(1), warning(2), warning(3)]);
    const chunks = chunkRelayResult({ snapshot: source }, 4_096);
    expect(chunks).not.toBeNull();

    let merged: InventorySnapshot | undefined;
    for (const chunk of chunks!) merged = mergeInventorySnapshot(merged, chunk.snapshot);
    const sourceWarnings = merged!.warnings.filter((entry) => entry.code === 'EXPECTED_COUNT_MISMATCH');
    expect(sourceWarnings.map((entry) => entry.message).sort()).toEqual(['warning 1', 'warning 2', 'warning 3']);

    const nextGeneration = snapshot({}, progress('complete'), [warning(9)]);
    const replaced = mergeInventorySnapshot(merged, nextGeneration);
    expect(replaced.warnings.filter((entry) => entry.code === 'EXPECTED_COUNT_MISMATCH').map((entry) => entry.message))
      .toEqual(['warning 9']);
  });

  it('reconstructs every row from all relay chunks', () => {
    const rows = manyDlos(23);
    const source = snapshot(
      { dlos: rows },
      progress('complete', { dlos: { status: 'complete', loaded: rows.length, pagesFetched: 3 } }),
    );
    const chunks = chunkRelayResult({ snapshot: source }, 5 * 1024 * 1024);
    expect(chunks).not.toBeNull();

    let merged: InventorySnapshot | undefined;
    for (const chunk of chunks!) merged = mergeInventorySnapshot(merged, chunk.snapshot);

    expect(merged?.dlos.map((row) => row.apiName)).toEqual(rows.map((row) => row.apiName));
    expect(merged?.progress?.state).toBe('complete');
    expect(merged?.warnings.some((warning) => warning.code === 'RESPONSE_CHUNKED')).toBe(true);
  });

  it('returns the incoming snapshot when nothing was cached', () => {
    const incoming = snapshot();
    expect(mergeInventorySnapshot(undefined, incoming)).toBe(incoming);
  });

  it('honors an explicit opt-out over retained rows instead of resurrecting them', () => {
    const previous = snapshot();
    const incoming = structuredClone(previous);
    incoming.segments = [];
    incoming.capabilities = incoming.capabilities.map((capability) =>
      capability.family === 'segments'
        ? { ...capability, status: 'not-started' as const, itemCount: 0, message: 'Turned off in Settings' }
        : capability);
    incoming.progress = undefined;

    const merged = mergeInventorySnapshot(previous, incoming as InventorySnapshot);
    expect(merged.segments).toEqual([]);
    const capability = merged.capabilities.find((entry) => entry.family === 'segments');
    expect(capability).toMatchObject({ status: 'not-started', message: 'Turned off in Settings' });
  });

  it('fills missing family arrays on pre-segments snapshots without copying complete ones', () => {
    const legacy = { ...snapshot() } as Record<string, unknown>;
    delete legacy.segments;
    delete legacy.calculatedInsights;

    const filled = withFamilyDefaults(legacy as unknown as InventorySnapshot);
    expect(filled.segments).toEqual([]);
    expect(filled.calculatedInsights).toEqual([]);
    expect(filled).not.toBe(legacy);

    const complete = snapshot();
    expect(withFamilyDefaults(complete)).toBe(complete);
    expect(mergeInventorySnapshot(undefined, legacy as unknown as InventorySnapshot).segments).toEqual([]);
  });

  it('keeps all loaded rows while a refresh reports only the first one', () => {
    const previous = snapshot({}, progress('running', {
      dlos: { status: 'partial', loaded: 8, pagesFetched: 1, hasMore: true },
    }));
    previous.dlos = manyDlos(8);
    const incomingRow = { ...structuredClone(previous.dlos[0]!), label: 'Renamed' };
    const incoming = snapshot(
      { dlos: [incomingRow] },
      progress('running', { dlos: { status: 'partial', loaded: 1, pagesFetched: 1, hasMore: true } }),
    );

    const merged = mergeInventorySnapshot(previous, incoming);

    expect(merged.dlos).toHaveLength(8);
    expect(merged.dlos[0]).toBe(incomingRow);
    expect(merged.dlos[1]).toBe(previous.dlos[1]);
    expect(merged.dataSpaces).toBe(previous.dataSpaces);
    expect(merged.relationships).toBe(previous.relationships);
    expect(merged.progress).toBe(incoming.progress);
  });

  it('replaces only the row that actually changed', () => {
    const previous = snapshot({}, progress('running', {
      dlos: { status: 'partial', loaded: 10, pagesFetched: 2, hasMore: true },
    }));
    previous.dlos = manyDlos(10);
    const incomingRows = structuredClone(previous.dlos);
    incomingRows[4] = { ...incomingRows[4]!, label: 'Updated' };
    const incoming = snapshot(
      { dlos: incomingRows },
      progress('running', { dlos: { status: 'partial', loaded: 10, pagesFetched: 2, hasMore: true } }),
    );

    const merged = mergeInventorySnapshot(previous, incoming);

    expect(merged.dlos).toHaveLength(10);
    expect(merged.dlos[4]).toBe(incomingRows[4]);
    for (const index of [0, 1, 2, 3, 5, 6, 7, 8, 9]) {
      expect(merged.dlos[index]).toBe(previous.dlos[index]);
    }
  });

  it('keeps the previous array when a re-parsed page contains no changes', () => {
    const previous = snapshot({}, progress('running', {
      dlos: { status: 'partial', loaded: 3, pagesFetched: 1, hasMore: true },
    }));
    previous.dlos = manyDlos(3);
    const incoming = snapshot(
      { dlos: structuredClone(previous.dlos) },
      progress('running', { dlos: { status: 'partial', loaded: 3, pagesFetched: 1, hasMore: true } }),
    );

    expect(mergeInventorySnapshot(previous, incoming).dlos).toBe(previous.dlos);
  });

  it('keeps a thousand rows visible while merging a new page', () => {
    const previous = snapshot({}, progress('running', {
      dlos: { status: 'partial', loaded: 1000, pagesFetched: 100, hasMore: true },
    }));
    previous.dlos = manyDlos(1000);
    const incomingRows = structuredClone(previous.dlos);
    incomingRows[999] = { ...incomingRows[999]!, label: 'Updated' };
    incomingRows.push({ ...structuredClone(demoInventory.dlos[1]!), apiName: 'DLO_NEW' });
    const incoming = snapshot(
      { dlos: incomingRows },
      progress('running', { dlos: { status: 'partial', loaded: 1001, pagesFetched: 101, hasMore: true } }),
    );

    const merged = mergeInventorySnapshot(previous, incoming);

    expect(merged.dlos).toHaveLength(1001);
    expect(merged.dlos[999]!.label).toBe('Updated');
    expect(merged.dlos[1000]!.apiName).toBe('DLO_NEW');
  });

  it('is idempotent when the same page is published again', () => {
    const previous = snapshot({}, progress('running'));
    previous.dlos = manyDlos(10);
    const incoming = snapshot(
      { dlos: [...structuredClone(previous.dlos), { ...structuredClone(demoInventory.dlos[0]!), apiName: 'NEW' }] },
      progress('running', { dlos: { status: 'partial', loaded: 11, pagesFetched: 2, hasMore: true } }),
    );

    const once = mergeInventorySnapshot(previous, incoming);
    const twice = mergeInventorySnapshot(once, incoming);

    expect(twice.dlos).toHaveLength(11);
  });

  it('removes missing rows only after a clean complete pass', () => {
    const previous = snapshot({}, progress('complete', {
      dlos: { status: 'complete', loaded: 10, pagesFetched: 2 },
    }));
    previous.dlos = manyDlos(10);
    const incoming = snapshot(
      { dlos: manyDlos(9) },
      progress('complete', { dlos: { status: 'complete', loaded: 9, pagesFetched: 2 } }),
    );

    expect(mergeInventorySnapshot(previous, incoming).dlos).toHaveLength(9);
  });

  it('clears rows for a family confirmed empty by a real page fetch', () => {
    const previous = snapshot({}, progress('complete', {
      dlos: { status: 'complete', loaded: 10, pagesFetched: 2 },
    }));
    previous.dlos = manyDlos(10);
    const incoming = snapshot(
      { dlos: [] },
      progress('complete', { dlos: { status: 'complete', loaded: 0, pagesFetched: 1 } }),
    );

    expect(mergeInventorySnapshot(previous, incoming).dlos).toEqual([]);
  });

  it('keeps rows when a gap warning makes a shorter result untrustworthy', () => {
    const previous = snapshot({}, progress('complete', {
      dlos: { status: 'complete', loaded: 10, pagesFetched: 2 },
    }));
    previous.dlos = manyDlos(10);
    const incoming = snapshot(
      { dlos: manyDlos(9) },
      progress('complete', { dlos: { status: 'complete', loaded: 9, pagesFetched: 2 } }),
      [{ family: 'dlos', code: 'EXPECTED_COUNT_MISMATCH', message: 'gap', severity: 'warning' }],
    );

    expect(mergeInventorySnapshot(previous, incoming).dlos).toHaveLength(10);
  });

  it('keeps rows when a CLI output-limit gap makes a shorter result untrustworthy', () => {
    const previous = snapshot({}, progress('complete', {
      'data-transforms': { status: 'complete', loaded: 10, pagesFetched: 1 },
    }));
    previous.dataTransforms = Array.from({ length: 10 }, (_, index) => ({
      ...structuredClone(demoInventory.dataTransforms[0]!),
      apiName: `Transform_${index}`,
    })) as InventorySnapshot['dataTransforms'];
    const incoming = snapshot(
      { dataTransforms: [] },
      progress('complete', { 'data-transforms': { status: 'complete', loaded: 0, pagesFetched: 1 } }),
      [{ family: 'data-transforms', code: 'OUTPUT_LIMIT', message: 'gap', severity: 'error' }],
    );

    expect(mergeInventorySnapshot(previous, incoming).dataTransforms).toHaveLength(10);
  });

  it('keeps rows for a failed family even when the session is terminal', () => {
    const previous = snapshot({}, progress('failed', {
      dlos: { status: 'failed', loaded: 10, pagesFetched: 2 },
    }));
    previous.dlos = manyDlos(10);
    const incoming = snapshot(
      { dlos: manyDlos(3) },
      progress('failed', { dlos: { status: 'failed', loaded: 3, pagesFetched: 3 } }),
    );

    expect(mergeInventorySnapshot(previous, incoming).dlos).toHaveLength(10);
  });

  it('does not delete rows for a family that never actually fetched', () => {
    const previous = snapshot({}, progress('complete', {
      dlos: { status: 'complete', loaded: 10, pagesFetched: 2 },
    }));
    previous.dlos = manyDlos(10);
    const incoming = snapshot(
      {},
      progress('complete', { dlos: { status: 'complete', loaded: 0, pagesFetched: 0 } }),
    );

    expect(mergeInventorySnapshot(previous, incoming).dlos).toHaveLength(10);
  });

  it('reconciles mappings by endpoints and fields, not the optional apiName', () => {
    const previousMapping = structuredClone(demoInventory.mappings[0]!);
    const previous = snapshot({ mappings: [previousMapping] });
    const incomingMapping = { ...structuredClone(previousMapping), apiName: 'Renamed_Mapping' };
    const incoming = snapshot({ mappings: [incomingMapping] });

    const merged = mergeInventorySnapshot(previous, incoming);

    expect(merged.mappings).toHaveLength(1);
    expect(merged.mappings[0]).toBe(incomingMapping);
  });

  it('distinguishes streams that share an apiName from different connectors', () => {
    const first = { ...structuredClone(demoInventory.dataStreams[0]!), sourceConnector: 'A' };
    const second = { ...structuredClone(demoInventory.dataStreams[0]!), sourceConnector: 'B' };
    const previous = snapshot({ dataStreams: [first, second] });
    const updated = { ...structuredClone(first), status: 'Updated' };
    const incoming = snapshot({ dataStreams: [updated] });

    const merged = mergeInventorySnapshot(previous, incoming);

    expect(merged.dataStreams).toHaveLength(2);
    expect(merged.dataStreams.find((row) => row.sourceConnector === 'A')!.status).toBe('Updated');
    expect(merged.dataStreams.find((row) => row.sourceConnector === 'B')).toBe(second);
  });

  it('keeps unscopped family progress when a scoped refresh merges in', () => {
    // A scoped refresh arrives with progress families for its scope only.
    // Taking that progress wholesale would erase the other families' settled
    // or partial state: banners start claiming "Inventory complete" over a
    // family that actually failed, and settled badges degrade to loaded-so-far.
    const previous = snapshot(
      {},
      progress('partial', {
        segments: { status: 'partial', loaded: 1, total: 2, pagesFetched: 1, hasMore: false },
        'data-streams': { status: 'complete', loaded: 6, total: 6, pagesFetched: 1 },
        dlos: { status: 'complete', loaded: 4, total: 4, pagesFetched: 1 },
      }),
    );
    previous.segments = structuredClone(demoInventory.segments);
    const scoped = snapshot(
      {},
      {
        ...progress('complete', { dlos: { status: 'complete', loaded: 4, total: 4, pagesFetched: 1 } }),
        families: [{ family: 'dlos', status: 'complete', loaded: 4, total: 4, pagesFetched: 1, hasMore: false, error: null }],
        loaded: 4,
        total: 4,
      },
    );

    const merged = mergeInventorySnapshot(previous, scoped);
    const byFamily = new Map(merged.progress!.families.map((family) => [family.family, family]));

    expect(byFamily.get('segments')).toMatchObject({ status: 'partial', loaded: 1 });
    expect(byFamily.get('data-streams')).toMatchObject({ status: 'complete', loaded: 6 });
    expect(byFamily.get('dlos')).toMatchObject({ status: 'complete', loaded: 4 });
    // The unscopped partial family survives, so the merged snapshot must not
    // claim a clean complete either.
    expect(merged.progress!.state).not.toBe('complete');
    expect(merged.progress!.loaded).toBe(11);
  });

  it('does not resurrect a running state from a superseded generation', () => {
    // A scoped refresh starts a new server generation. Unscopped families
    // still marked running/hasMore in the previous snapshot belong to the
    // superseded run: keeping state 'running' would spin forever, because
    // no further snapshot will ever update those entries.
    const previous = snapshot({}, progress('running', {
      segments: { status: 'running', loaded: 1, total: null, pagesFetched: 1, hasMore: true },
      dlos: { status: 'running', loaded: 2, total: null, pagesFetched: 1, hasMore: true },
    }));
    const scoped = snapshot({}, {
      ...progress('complete', { dlos: { status: 'complete', loaded: 4, total: 4, pagesFetched: 1 } }),
      generation: 'generation-2',
      families: [{ family: 'dlos', status: 'complete', loaded: 4, total: 4, pagesFetched: 1, hasMore: false, error: null }],
      loaded: 4,
      total: 4,
    });

    const merged = mergeInventorySnapshot(previous, scoped);
    expect(merged.progress!.state).toBe('partial');
    // The retained unscopped entry stays visible for labels/banners, frozen
    // as partial (not perpetually "still loading" via hasMore).
    expect(merged.progress!.families.find((f) => f.family === 'segments'))
      .toMatchObject({ loaded: 1, status: 'partial', hasMore: false });
  });

  it('keeps running while the same generation still has active families', () => {
    // Same-generation continuation (scoped chunks of the session already in
    // flight): unscopped families marked running are genuinely still working.
    const previous = snapshot({}, progress('running', {
      segments: { status: 'running', loaded: 1, total: null, pagesFetched: 1, hasMore: true },
      dlos: { status: 'running', loaded: 2, total: null, pagesFetched: 1, hasMore: true },
    }));
    const scoped = snapshot({}, {
      ...progress('complete', { dlos: { status: 'complete', loaded: 4, total: 4, pagesFetched: 1 } }),
      families: [{ family: 'dlos', status: 'complete', loaded: 4, total: 4, pagesFetched: 1, hasMore: false, error: null }],
      loaded: 4,
      total: 4,
    });

    const merged = mergeInventorySnapshot(previous, scoped);
    expect(merged.progress!.state).toBe('running');
  });

  it('replaces relationships only when their source family finished cleanly', () => {
    const previous = snapshot({ relationships: structuredClone(demoInventory.relationships) }, progress('running'));
    const incoming = snapshot({}, progress('running'));

    expect(mergeInventorySnapshot(previous, incoming).relationships).toBe(previous.relationships);

    const terminal = snapshot(
      { relationships: [] },
      progress('complete', { dmos: { status: 'complete', loaded: 8, pagesFetched: 1 } }),
    );
    expect(mergeInventorySnapshot(previous, terminal).relationships).toEqual([]);
  });

  it('unions every relay chunk, including the final complete one', () => {
    const complete = progress('complete', {
      dlos: { status: 'complete', loaded: 4, pagesFetched: 1 },
    });
    const all = manyDlos(4);
    const chunkWarning: RetrievalWarning = {
      family: 'inventory',
      code: 'RESPONSE_CHUNKED',
      message: 'Loaded in smaller batches.',
      severity: 'info',
    };
    const first = snapshot({ dlos: all.slice(0, 2) }, complete, [
      chunkWarning,
      { family: 'inventory', code: 'MORE_ITEMS_AVAILABLE', message: 'More rows.', severity: 'info' },
    ]);
    const second = snapshot({ dlos: all.slice(2) }, complete, [chunkWarning]);

    const previous = snapshot({ dlos: all });
    const partial = mergeInventorySnapshot(previous, first);
    expect(partial.dlos).toHaveLength(4);

    const final = mergeInventorySnapshot(partial, second);
    expect(final.dlos.map((row) => row.apiName)).toEqual(all.map((row) => row.apiName));
  });

  it('does not report retained mappings as Not Started', () => {
    const previous = snapshot({ mappings: structuredClone(demoInventory.mappings) });
    const incoming = snapshot({ mappings: [] }, progress('running', {
      mappings: { status: 'not-started', loaded: 0 },
    }));
    incoming.capabilities = incoming.capabilities.map((capability) => capability.family === 'mappings'
      ? { ...capability, status: 'not-started' as const, itemCount: 0, message: 'Not started.' }
      : capability);

    const merged = mergeInventorySnapshot(previous, incoming);
    const capability = merged.capabilities.find((entry) => entry.family === 'mappings')!;

    expect(merged.mappings).toHaveLength(demoInventory.mappings.length);
    expect(capability).toMatchObject({ status: 'available', itemCount: demoInventory.mappings.length });
    expect(capability.message).toMatch(/loaded earlier/i);
  });

  it('does not call retained rows complete when a gap prevents authoritative reconciliation', () => {
    const previous = snapshot({ mappings: structuredClone(demoInventory.mappings) });
    previous.capabilities = previous.capabilities.map((capability) => capability.family === 'mappings'
      ? { ...capability, status: 'not-started' as const, itemCount: 0, message: 'Not started.' }
      : capability);
    const incoming = snapshot(
      { mappings: [] },
      progress('complete', { mappings: { status: 'complete', loaded: 0, pagesFetched: 1 } }),
      [{ family: 'mappings', code: 'OUTPUT_LIMIT', message: 'gap', severity: 'error' }],
    );
    incoming.capabilities = incoming.capabilities.map((capability) => capability.family === 'mappings'
      ? { ...capability, status: 'not-started' as const, itemCount: 0, message: 'Not started.' }
      : capability);

    const merged = mergeInventorySnapshot(previous, incoming);
    const capability = merged.capabilities.find((entry) => entry.family === 'mappings')!;

    expect(merged.mappings).toHaveLength(demoInventory.mappings.length);
    expect(capability.status).toBe('partial');
    expect(capability.itemCount).toBe(demoInventory.mappings.length);
  });

  it('does not turn a skipped family into a fresh access-denied failure', () => {
    const previous = snapshot({ mappings: structuredClone(demoInventory.mappings) });
    previous.capabilities = previous.capabilities.map((capability) => capability.family === 'mappings'
      ? { ...capability, status: 'forbidden' as const, message: 'Access denied.' }
      : capability);
    const incoming = snapshot({ mappings: [] }, progress('running', {
      mappings: { status: 'not-started', loaded: 0 },
    }));
    incoming.capabilities = incoming.capabilities.map((capability) => capability.family === 'mappings'
      ? { ...capability, status: 'not-started' as const, itemCount: 0, message: 'Not started.' }
      : capability);

    const capability = mergeInventorySnapshot(previous, incoming).capabilities
      .find((entry) => entry.family === 'mappings')!;

    expect(capability.status).toBe('partial');
    expect(capability.itemCount).toBe(demoInventory.mappings.length);
    expect(capability.message).toMatch(/not requested in the latest update/i);
    expect(capability.message).toMatch(/last known status: forbidden/i);
  });

  it('reconciles the same mismatch for every retained resource family', () => {
    for (const family of RESOURCE_FAMILIES) {
      const field = FAMILY_FIELDS[family] as keyof InventorySnapshot;
      const previous = snapshot();
      const originalRows = demoInventory[field] as readonly unknown[];
      (previous as Record<string, unknown>)[field] = structuredClone(originalRows);
      const incoming = snapshot();
      incoming.capabilities = incoming.capabilities.map((capability) => capability.family === family
        ? { ...capability, status: 'not-started' as const, itemCount: 0, message: 'Not started.' }
        : capability);

      const merged = mergeInventorySnapshot(previous, incoming);
      const capability = merged.capabilities.find((entry) => entry.family === family)!;
      expect(capability.status).not.toBe('not-started');
      expect(capability.itemCount).toBe(originalRows.length);
    }
  });

  it('reports the visible count when a gap keeps older rows but the capability under-reports them', () => {
    const previous = snapshot({ dataTransforms: structuredClone(demoInventory.dataTransforms) });
    const incoming = snapshot(
      { dataTransforms: [] },
      progress('complete', { 'data-transforms': { status: 'complete', loaded: 0, pagesFetched: 1 } }),
      [{ family: 'data-transforms', code: 'OUTPUT_LIMIT', message: 'gap', severity: 'error' }],
    );
    incoming.capabilities = incoming.capabilities.map((capability) => capability.family === 'data-transforms'
      ? { ...capability, status: 'error' as const, itemCount: 0, message: 'Retrieval failed.' }
      : capability);

    const merged = mergeInventorySnapshot(previous, incoming);
    const capability = merged.capabilities.find((entry) => entry.family === 'data-transforms')!;

    expect(merged.dataTransforms).toHaveLength(demoInventory.dataTransforms.length);
    expect(capability).toMatchObject({ status: 'error', itemCount: demoInventory.dataTransforms.length });
    expect(capability.message).toMatch(/in the current view/i);
  });
});
