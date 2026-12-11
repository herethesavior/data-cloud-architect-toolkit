// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const idb = vi.hoisted(() => ({
  get: vi.fn(async (_key: string) => null),
  set: vi.fn(async (_key: string, _value: unknown) => {}),
  del: vi.fn(async (_key: string) => {}),
}));

vi.mock('idb-keyval', () => idb);

import { clearPersistedCache, createPersistedCacheStorage } from './queryPersistence.ts';

describe('persisted cache storage across tabs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('stops persisting after another tab clears the cache, and resumes after this tab clears', async () => {
    const storage = createPersistedCacheStorage();
    await storage.setItem('dcat.inventory-cache.v3', 'before');
    expect(idb.set).toHaveBeenCalledTimes(1);

    window.localStorage.setItem('dcat.cacheClearedAt', String(Date.now()));
    await storage.setItem('dcat.inventory-cache.v3', 'resurrected');
    expect(idb.set).toHaveBeenCalledTimes(1);

    await clearPersistedCache();
    await storage.setItem('dcat.inventory-cache.v3', 'fresh after own clear');
    expect(idb.set).toHaveBeenCalledTimes(2);
  });
});
