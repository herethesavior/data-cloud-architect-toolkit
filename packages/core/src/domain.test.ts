import { describe, expect, it } from 'vitest';
import {
  INVENTORY_PATH_FAMILIES,
  OPTIONAL_FAMILIES,
  RESOURCE_FAMILIES,
  familyProgressSchema,
  isOptionalFamily,
} from './domain.ts';

const family = {
  family: 'dmos',
  status: 'running',
  loaded: 10,
  total: null,
  pagesFetched: 1,
  hasMore: true,
};

describe('inventory path order', () => {
  // The Dashboard inventory path, hand-copied here so a reorder must be a
  // deliberate change in both places. Loading priority follows this order.
  const DASHBOARD_PATH = [
    'data-spaces',
    'data-streams',
    'dlos',
    'mappings',
    'dmos',
    'data-transforms',
    'identity-resolutions',
    'data-graphs',
    'data-actions',
    'data-action-targets',
    'calculated-insights',
    'segments',
    'activations',
    'activation-targets',
  ] as const;

  it('matches the Dashboard inventory path and covers every family once', () => {
    expect(INVENTORY_PATH_FAMILIES).toEqual(DASHBOARD_PATH);
    expect([...INVENTORY_PATH_FAMILIES].sort()).toEqual([...RESOURCE_FAMILIES].sort());
    expect(new Set(INVENTORY_PATH_FAMILIES).size).toBe(RESOURCE_FAMILIES.length);
  });

  it('lists the optional families in inventory-path order', () => {
    expect(OPTIONAL_FAMILIES).toEqual(INVENTORY_PATH_FAMILIES.filter((family) => isOptionalFamily(family)));
  });
});

describe('familyProgressSchema', () => {
  it('accepts cached progress written before lookup activity existed', () => {
    expect(familyProgressSchema.safeParse(family).success).toBe(true);
  });

  it('accepts an active lookup phase without a known denominator', () => {
    const result = familyProgressSchema.safeParse({
      ...family,
      activity: {
        phase: 'relationship-lookups',
        completed: 4,
        pending: 6,
        failed: 0,
        total: null,
        startedAt: '2026-11-27T15:00:00.000Z',
      },
    });
    expect(result.success).toBe(true);
  });
});
