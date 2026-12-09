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

  it('labels a settled small gap with the loaded count', () => {
    const inventory = {
      progress: { families: [familyProgress({})] },
    } as Parameters<typeof shownFamilyCountLabel>[0];
    expect(shownFamilyCountLabel(inventory, 'dlos', 679, 679, 'DLOs')).toBe('679 of 679 DLOs');
  });
});
