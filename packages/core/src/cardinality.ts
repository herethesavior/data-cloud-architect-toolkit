/**
 * Relationship cardinality, normalized once and used everywhere.
 *
 * Salesforce names only `ManyToOne` and `OneToOne` today, but sources spell
 * the same facts many ways (`many-to-one`, `M:1`, `1:M`, …). The canonical
 * notation is `1:1`, `1:N`, `N:1`, `M:N`; the raw source value is always kept
 * alongside so a display can show both. Anything unrecognised stays
 * `canonical: null` — DCAT never guesses cardinality from field names.
 */
export type CanonicalCardinality = '1:1' | '1:N' | 'N:1' | 'M:N';

export interface NormalizedCardinality {
  /** Canonical notation, or null when not provided or not recognised. */
  canonical: CanonicalCardinality | null;
  /** Exactly what the source said (trimmed); null when the source said nothing. */
  raw: string | null;
}

// A Map, not a plain object: key 'constructor' must miss, not hit
// Object.prototype and "canonicalize" to the Object constructor.
const CANONICAL_BY_KEY = new Map<string, CanonicalCardinality>([
  ['11', '1:1'],
  ['onetoone', '1:1'],
  ['1n', '1:N'],
  ['1m', '1:N'],
  ['onetomany', '1:N'],
  ['n1', 'N:1'],
  ['m1', 'N:1'],
  ['manytoone', 'N:1'],
  ['nn', 'M:N'],
  ['mm', 'M:N'],
  ['nm', 'M:N'],
  ['mn', 'M:N'],
  ['manytomany', 'M:N'],
]);

export function normalizeCardinality(raw: string | null | undefined): NormalizedCardinality {
  if (raw === null || raw === undefined) return { canonical: null, raw: null };
  const trimmed = raw.trim();
  if (!trimmed) return { canonical: null, raw: null };
  const key = trimmed.toLowerCase().replace(/[:\-_\s]/g, '');
  return { canonical: CANONICAL_BY_KEY.get(key) ?? null, raw: trimmed };
}

/** The same relationship seen from the other end: 1:N ↔ N:1; 1:1 and M:N unchanged. */
export function reverseCardinality(c: CanonicalCardinality | null): CanonicalCardinality | null {
  switch (c) {
    case '1:N': return 'N:1';
    case 'N:1': return '1:N';
    default: return c;
  }
}

/** Short display label: canonical value, or an honest "not provided" / "unrecognised". */
export function cardinalityLabel(n: NormalizedCardinality): string {
  if (n.canonical) return n.canonical;
  return n.raw ? `Unrecognised cardinality (raw: ${n.raw})` : 'Cardinality not provided';
}

const WORDS_BY_CANONICAL: Record<CanonicalCardinality, string> = {
  '1:1': 'one-to-one',
  '1:N': 'one-to-many',
  'N:1': 'many-to-one',
  'M:N': 'many-to-many',
};

/** Plain-language wording for a canonical value; null reads "not provided". */
export function cardinalityWords(c: CanonicalCardinality | null): string {
  return c ? WORDS_BY_CANONICAL[c] : 'not provided';
}
