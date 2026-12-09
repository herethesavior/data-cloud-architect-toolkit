import { describe, expect, it } from 'vitest';
import type { FamilyProgress } from '@dcat/core';
import { shownFamilyCountLabel, trustedTotal } from './inventoryDisplay.ts';

function familyProgress(overrides: Partial<FamilyProgress>): FamilyProgress {
  return {
    family: 'dlos',
    status: 'complete',
    loaded: 679,
    total: 681,
    expectedTotal: 681,
    expectedTotalSource: 'response',
    pagesFetched: 36,
    hasMore: false,
    error: null,
    ...overrides,
  };
}

describe('trustedTotal settled small gaps', () => {
  it('uses the loaded count once a within-tolerance gap has settled', () => {
    expect(trustedTotal(familyProgress({}))).toBe(679);
    expect(trustedTotal(familyProgress({ loaded: 128, total: 130, expectedTotal: 130, family: 'data-transforms' }))).toBe(128);
  });

  it('keeps the reported denominator while the family is still running', () => {
    expect(trustedTotal(familyProgress({ status: 'running', hasMore: true }))).toBe(681);
  });

  it('keeps the reported denominator beyond the small-gap tolerance', () => {
    expect(trustedTotal(familyProgress({ loaded: 600 }))).toBe(681);
  });

  it('honours the tolerance boundary and settled conditions exactly', () => {
    const big = (loaded: number, overrides: Partial<FamilyProgress> = {}) => familyProgress({
      loaded,
      total: 10_000,
      expectedTotal: 10_000,
      ...overrides,
    });
    // Gap 100 of 10000 is within tolerance (max(2, 1%)); 101 is beyond it.
    expect(trustedTotal(big(9_900))).toBe(9_900);
    expect(trustedTotal(big(9_899))).toBe(10_000);
    // Still running: the reported denominator stands even inside tolerance.
    expect(trustedTotal(big(9_900, { status: 'running', hasMore: true }))).toBe(10_000);
    // Loaded beyond the reported total: reported denominator stands.
    expect(trustedTotal(familyProgress({ loaded: 700 }))).toBe(681);
    // Optional families settle the same way.
    expect(trustedTotal(familyProgress({ family: 'segments', loaded: 37, total: 38, expectedTotal: 38 }))).toBe(37);
  });

  it('labels a settled small gap with the loaded count', () => {
    const inventory = {
      progress: { families: [familyProgress({})] },
    } as Parameters<typeof shownFamilyCountLabel>[0];
    expect(shownFamilyCountLabel(inventory, 'dlos', 679, 679, 'DLOs')).toBe('679 of 679 DLOs');
  });
});
