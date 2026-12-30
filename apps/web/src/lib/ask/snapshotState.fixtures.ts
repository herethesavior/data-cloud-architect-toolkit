import { RESOURCE_FAMILIES } from '@dcat/core';
import type { InventorySnapshot, ResourceFamily } from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';

/** Test fixture: the demo org part way through loading, with the listed families not finished. */
export function loadingSnapshot(pending: ResourceFamily[], overrides: Partial<InventorySnapshot> = {}): InventorySnapshot {
  return {
    ...demoInventory,
    ...overrides,
    progress: {
      sessionId: 's1',
      generation: 'g1',
      state: 'running',
      loaded: 10,
      total: null,
      families: RESOURCE_FAMILIES.map((family) => ({
        family,
        status: pending.includes(family) ? ('running' as const) : ('complete' as const),
        loaded: 1,
        total: null,
        pagesFetched: 1,
        hasMore: pending.includes(family),
      })),
    },
  };
}
