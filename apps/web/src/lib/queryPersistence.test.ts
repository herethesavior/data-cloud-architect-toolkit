import { dehydrate, QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { orgsQueryKey } from './workspace.ts';
import { deserializePersistedClient, orgsQueryOptions, PERSISTED_CACHE_KEY, shouldPersistQuery } from './queryPersistence.ts';

describe('inventory cache persistence', () => {
  it('uses the v3 cache key so pre-segments snapshots are discarded', () => {
    expect(PERSISTED_CACHE_KEY).toBe('dcat.inventory-cache.v3');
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
