import { describe, expect, it } from 'vitest';
import {
  cardinalityLabel,
  cardinalityWords,
  normalizeCardinality,
  reverseCardinality,
} from './cardinality.ts';

describe('normalizeCardinality', () => {
  it.each([
    ['1:1', '1:1'],
    ['11', '1:1'],
    ['OneToOne', '1:1'],
    ['one-to-one', '1:1'],
    ['ONE_TO_ONE', '1:1'],
    ['1:N', '1:N'],
    ['1:M', '1:N'],
    ['1n', '1:N'],
    ['1m', '1:N'],
    ['OneToMany', '1:N'],
    ['one to many', '1:N'],
    ['N:1', 'N:1'],
    ['M:1', 'N:1'],
    ['n1', 'N:1'],
    ['m1', 'N:1'],
    ['ManyToOne', 'N:1'],
    ['many-to-one', 'N:1'],
    ['M:N', 'M:N'],
    ['N:N', 'M:N'],
    ['nn', 'M:N'],
    ['mm', 'M:N'],
    ['nm', 'M:N'],
    ['mn', 'M:N'],
    ['ManyToMany', 'M:N'],
    ['  manytoone  ', 'N:1'],
  ] as const)('maps %s to %s and keeps the raw value', (raw, canonical) => {
    expect(normalizeCardinality(raw)).toEqual({ canonical, raw: raw.trim() });
  });

  it.each([null, undefined, '', '   '])('treats %j as not provided', (raw) => {
    expect(normalizeCardinality(raw)).toEqual({ canonical: null, raw: null });
  });

  it('treats Object.prototype keys as unrecognised, never as canonical', () => {
    // A plain-object lookup would hit Object.prototype for these keys and
    // return a function instead of a canonical string or null.
    for (const raw of ['constructor', 'Constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(normalizeCardinality(raw)).toEqual({ canonical: null, raw });
    }
  });

  it('keeps unrecognised values raw and never guesses', () => {
    expect(normalizeCardinality('weird')).toEqual({ canonical: null, raw: 'weird' });
    expect(normalizeCardinality('  star  ')).toEqual({ canonical: null, raw: 'star' });
    expect(normalizeCardinality('*')).toEqual({ canonical: null, raw: '*' });
  });
});

describe('reverseCardinality', () => {
  it('swaps 1:N and N:1 and round-trips', () => {
    expect(reverseCardinality('1:N')).toBe('N:1');
    expect(reverseCardinality('N:1')).toBe('1:N');
    for (const c of ['1:1', '1:N', 'N:1', 'M:N'] as const) {
      expect(reverseCardinality(reverseCardinality(c))).toBe(c);
    }
  });

  it('leaves 1:1, M:N and null unchanged', () => {
    expect(reverseCardinality('1:1')).toBe('1:1');
    expect(reverseCardinality('M:N')).toBe('M:N');
    expect(reverseCardinality(null)).toBeNull();
  });
});

describe('cardinalityLabel and cardinalityWords', () => {
  it('labels all three states', () => {
    expect(cardinalityLabel({ canonical: 'N:1', raw: 'ManyToOne' })).toBe('N:1');
    expect(cardinalityLabel({ canonical: null, raw: null })).toBe('Cardinality not provided');
    expect(cardinalityLabel({ canonical: null, raw: 'weird' })).toBe('Unrecognised cardinality (raw: weird)');
  });

  it('words every canonical value and null', () => {
    expect(cardinalityWords('1:1')).toBe('one-to-one');
    expect(cardinalityWords('1:N')).toBe('one-to-many');
    expect(cardinalityWords('N:1')).toBe('many-to-one');
    expect(cardinalityWords('M:N')).toBe('many-to-many');
    expect(cardinalityWords(null)).toBe('not provided');
  });
});
