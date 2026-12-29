import { dehydrate, QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { orgsQueryKey } from './workspace.ts';
import { deserializePersistedClient, orgsQueryOptions, PERSISTED_CACHE_KEY, shouldPersistQuery } from './queryPersistence.ts';

describe('inventory cache persistence', () => {
  it('uses the v4 cache key so snapshots saved before transform field flow and definitions are discarded', () => {
    expect(PERSISTED_CACHE_KEY).toBe('dcat.inventory-cache.v4');
  });

  it('persists only successful org and inventory snapshots', () => {
    const client = new QueryClient();
    const contextId = 'live:prod-org:00DXX0000001PROD';
    client.setQueryData(orgsQueryKey('demo'), []);
    client.setQueryData(orgsQueryKey('live'), []);
    client.setQueryData(['inventory', contextId], { marker: 'inventory' });

    const persisted = client.getQueryCache().getAll().filter(shouldPersistQuery).map((query) => query.queryKey);

    expect(persisted).toEqual([
      orgsQueryKey('demo'),
      orgsQueryKey('live'),
      ['inventory', contextId],
    ]);
  });

  it('does not persist a snapshot whose discovery is still running', () => {
    const client = new QueryClient();
    const contextId = 'live:prod-org:00DXX0000001PROD';
    client.setQueryData(['inventory', contextId], {
      progress: { state: 'running' },
      dlos: [{ id: 'partial' }],
    });

    expect(client.getQueryCache().getAll().filter(shouldPersistQuery)).toEqual([]);
  });

  it('keeps tokens, pairing state, transforms, and placeholders out of the persisted client', () => {
    const client = new QueryClient();
    client.setQueryData(orgsQueryKey('live'), [{ alias: 'prod-org' }]);
    client.setQueryData(['inventory', 'demo:demo-uat'], { marker: 'snapshot' });
    client.setQueryData(['session'], { token: 'do-not-persist', mode: 'live' });
    client.setQueryData(['bridge-status'], { pairing: { code: 'do-not-persist' } });
    client.setQueryData(['health'], { status: 'ok' });
    client.setQueryData(['transforms', 'demo:demo-uat', 'bundle', 't1'], { marker: 'transform' });
    client.setQueryData(['inventory', 'none'], { marker: 'placeholder' });

    const serialized = JSON.stringify(dehydrate(client, { shouldDehydrateQuery: shouldPersistQuery }));

    expect(serialized).toContain('prod-org');
    expect(serialized).toContain('snapshot');
    expect(serialized).not.toContain('do-not-persist');
    expect(serialized).not.toContain('bridge-status');
    expect(serialized).not.toContain('health');
    expect(serialized).not.toContain('transforms');
    expect(serialized).not.toContain('placeholder');
  });
});

describe('deserializePersistedClient', () => {
  function persistedWith(queries: unknown[]): string {
    return JSON.stringify({ timestamp: Date.now(), clientState: { queries } });
  }

  it('returns an empty client for corrupt JSON instead of throwing', () => {
    expect(() => deserializePersistedClient('{not json')).not.toThrow();
    expect(deserializePersistedClient('{not json').clientState.queries).toEqual([]);
  });

  it('drops inventory queries whose snapshot is missing the render contract', () => {
    const restored = deserializePersistedClient(persistedWith([
      { queryKey: ['orgs', 'live'], state: { status: 'success', data: [{ alias: 'prod-org' }] } },
      { queryKey: ['inventory', 'live:prod:1'], state: { status: 'success', data: { org: { alias: 'prod' }, generatedAt: '2026-01-01' } } },
    ]));
    const keys = restored.clientState.queries.map((query) => JSON.stringify(query.queryKey));
    expect(keys).toContain('[\"orgs\",\"live\"]');
    expect(keys.some((key) => key.includes('inventory'))).toBe(false);
  });

  it('normalizes restored orgs missing their environment instead of crashing the header badge', () => {
    const restored = deserializePersistedClient(persistedWith([
      { queryKey: ['orgs', 'live'], state: { status: 'success', data: [{ alias: 'prod-org' }, { nope: true }] } },
    ]));
    const data = restored.clientState.queries[0]?.state?.data as Array<{ alias: string; environment: string }>;
    expect(data).toEqual([{ alias: 'prod-org', environment: 'unknown', source: 'salesforce-cli' }]);
  });

  it('drops inventory snapshots whose entries violate the render contract', () => {
    const base = { org: { alias: 'prod-org' }, capabilities: [], warnings: [] };
    const dropped = (data: unknown) => deserializePersistedClient(persistedWith([
      { queryKey: ['inventory', 'live:prod:1'], state: { status: 'success', data } },
    ])).clientState.queries;
    // Null family entries, field-less objects are repaired, but non-record
    // entries and non-record warnings can crash explorers on every reload.
    expect(dropped({ ...base, warnings: [null] })).toEqual([]);
    expect(dropped({ ...base, dlos: [null] })).toEqual([]);
    expect(dropped({ ...base, dlos: [{ apiName: 'X__dll', fields: 'broken' }] })).toEqual([]);
    const provenance = { sourceEndpoint: '/ssot/dlos', retrievedAt: '2026-01-01', apiVersion: '65.0', confidence: 'source' };
    const repaired = deserializePersistedClient(persistedWith([
      {
        queryKey: ['inventory', 'live:prod:1'],
        state: { status: 'success', data: { ...base, dlos: [{ apiName: 'X__dll', provenance }] } },
      },
    ]));
    const snapshot = repaired.clientState.queries[0]?.state?.data as { dlos: Array<{ fields: unknown[] }> };
    expect(snapshot.dlos[0]?.fields).toEqual([]);
    // Rows explorers dereference unconditionally (provenance, transform
    // input/output lists, relationship endpoints) must be present and
    // string-shaped, or the snapshot would crash on every reload.
    expect(dropped({ ...base, dlos: [{ apiName: 'X__dll' }] })).toEqual([]);
    expect(dropped({ ...base, dlos: [{ apiName: 'X__dll', provenance: { retrievedAt: '2026-01-01' } }] })).toEqual([]);
    expect(dropped({
      ...base,
      dataTransforms: [{ apiName: 'T', provenance, inputs: 'Account_DLO__dll' }],
    })).toEqual([]);
    expect(dropped({
      ...base,
      relationships: [{ id: 'r1', source: 'A_DMO__dlm', provenance }],
    })).toEqual([]);
    expect(dropped({
      ...base,
      capabilities: [{ family: 'dlos', status: 'available', message: 42 }],
    })).toEqual([]);
  });

  it('keeps snapshots whose transforms carry null inputs/outputs, a schema-valid shape', () => {
    // The producer emits null when a transform has no recoverable lineage;
    // the domain schema allows it. Dropping the whole snapshot for it would
    // force a refetch (and lose cached rows offline) on every reload.
    const provenance = { sourceEndpoint: '/ssot/transforms', retrievedAt: '2026-01-01', apiVersion: '65.0', confidence: 'source' };
    const restored = deserializePersistedClient(persistedWith([
      {
        queryKey: ['inventory', 'live:prod:1'],
        state: {
          status: 'success',
          data: {
            org: { alias: 'prod-org' },
            capabilities: [],
            warnings: [],
            dataTransforms: [{ apiName: 'T', provenance, inputs: null, outputs: null }],
          },
        },
      },
    ]));
    expect(restored.clientState.queries).toHaveLength(1);
  });

  it('preserves every domain org environment and normalizes non-domain values', () => {
    const restored = deserializePersistedClient(persistedWith([
      {
        queryKey: ['orgs', 'live'],
        state: {
          status: 'success',
          data: [
            { alias: 'a', environment: 'dev-hub' },
            { alias: 'b', environment: 'other' },
            { alias: 'c', environment: 'developer' },
          ],
        },
      },
    ]));
    const data = restored.clientState.queries[0]?.state?.data as Array<{ alias: string; environment: string }>;
    expect(data.map((entry) => entry.environment)).toEqual(['dev-hub', 'other', 'unknown']);
  });

  it('drops org queries whose data is not an array', () => {
    const restored = deserializePersistedClient(persistedWith([
      { queryKey: ['orgs', 'live'], state: { status: 'success', data: { alias: 'prod-org' } } },
    ]));
    expect(restored.clientState.queries).toEqual([]);
  });
});

describe('org list query options', () => {
  it('disables auto-retry in both builds so a late retry cannot block inventory', () => {
    expect(orgsQueryOptions()).toMatchObject({ retry: false, retryOnMount: false });
  });
});
