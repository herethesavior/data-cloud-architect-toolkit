import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NAME_PATTERN_FILTER,
  describeNamePatternFilter,
  isNamePatternActive,
  matchesNamePattern,
  suggestNamePrefixes,
} from './graphNameFilter.ts';

describe('name pattern filter', () => {
  it('defaults new patterns to starts-with, the family-prefix job this filter exists for', () => {
    expect(DEFAULT_NAME_PATTERN_FILTER.operator).toBe('starts-with');
    expect(matchesNamePattern('EDP_Account__dll', { ...DEFAULT_NAME_PATTERN_FILTER, value: 'EDP_' })).toBe(true);
    expect(matchesNamePattern('Legacy_EDP_Account__dll', { ...DEFAULT_NAME_PATTERN_FILTER, value: 'EDP_' })).toBe(false);
  });

  it('matches case-insensitively and trims the pattern', () => {
    expect(matchesNamePattern('EDP_Account__dll', { operator: 'starts-with', value: ' edp_' })).toBe(true);
    expect(matchesNamePattern('EDP_Account__dll', { operator: 'starts-with', value: 'LEGACY_' })).toBe(false);
  });

  it('supports prefix, suffix, substring, exact, and negated matching', () => {
    const name = 'EDP_Account_DMO__dlm';
    expect(matchesNamePattern(name, { operator: 'starts-with', value: 'EDP_' })).toBe(true);
    expect(matchesNamePattern(name, { operator: 'ends-with', value: '__DLM' })).toBe(true);
    expect(matchesNamePattern(name, { operator: 'contains', value: 'account' })).toBe(true);
    expect(matchesNamePattern(name, { operator: 'is-exactly', value: 'edp_account_dmo__dlm' })).toBe(true);
    expect(matchesNamePattern(name, { operator: 'is-exactly', value: 'EDP_Account' })).toBe(false);
    expect(matchesNamePattern(name, { operator: 'does-not-contain', value: 'Legacy' })).toBe(true);
    expect(matchesNamePattern(name, { operator: 'does-not-contain', value: 'Account' })).toBe(false);
  });

  it('treats a blank value as inactive for every operator, including negation', () => {
    for (const operator of ['contains', 'starts-with', 'ends-with', 'is-exactly', 'does-not-contain'] as const) {
      const filter = { operator, value: '  ' };
      expect(isNamePatternActive(filter)).toBe(false);
      expect(matchesNamePattern('Anything__dll', filter)).toBe(true);
    }
    expect(isNamePatternActive({ operator: 'starts-with', value: 'EDP_' })).toBe(true);
  });

  it('bounds the described pattern so long values cannot wrap status lines grow', () => {
    const long = 'Guard_DLO_001_Extra_Long_Pattern_That_Wraps_A_Lot';
    const described = describeNamePatternFilter({ operator: 'starts-with', value: long });
    expect(described.length).toBeLessThan(long.length);
    expect(described).toContain('…');
    // Short patterns describe verbatim.
    expect(describeNamePatternFilter({ operator: 'starts-with', value: 'EDP_' }))
      .toBe('API name starts with “EDP_”');
  });

  it('describes the active pattern in plain language for summaries', () => {
    expect(describeNamePatternFilter({ operator: 'starts-with', value: ' EDP_ ' }))
      .toBe('API name starts with “EDP_”');
    expect(describeNamePatternFilter({ operator: 'does-not-contain', value: 'Legacy' }))
      .toBe('API name does not contain “Legacy”');
  });

  it('suggests frequent family prefixes, most frequent first', () => {
    const suggestions = suggestNamePrefixes([
      'EDP_Account__dll', 'EDP_Contact__dll', 'EDP_Order__dll',
      'LEGACY_Account__dll', 'LEGACY_Contact__dll',
      'Solo__dll', 'NoUnderscore', '_Leading__dll', 'Trailing_',
    ]);
    expect(suggestions).toEqual([
      { prefix: 'EDP_', count: 3 },
      { prefix: 'LEGACY_', count: 2 },
    ]);
  });

  it('groups prefix suggestions case-insensitively and respects the limit', () => {
    const names = [
      'edp_a__dll', 'EDP_b__dll',
      'B_one', 'B_two',
      'A_one', 'A_two',
    ];
    expect(suggestNamePrefixes(names, 2)).toEqual([
      { prefix: 'A_', count: 2 },
      { prefix: 'B_', count: 2 },
    ]);
    expect(suggestNamePrefixes(names)).toContainEqual({ prefix: 'edp_', count: 2 });
  });
});
