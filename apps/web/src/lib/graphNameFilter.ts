/**
 * API-name pattern filter shared by the ERD and Data Lineage explorers.
 *
 * This is the "filter" half of the pair: the existing Find search highlights
 * matches in place, while an active name pattern narrows the drawn graph to
 * the matching subset. Matching is deliberately narrow — API names only,
 * case-insensitive, plain-language operators, no regex or wildcard syntax to
 * learn — because the job is isolating one naming family (every object whose
 * API name starts with `EDP_`) in orgs that run several implementations side
 * by side. Labels and field names stay with Find, where they belong.
 */
export type NameMatchOperator =
  | 'contains'
  | 'starts-with'
  | 'ends-with'
  | 'is-exactly'
  | 'does-not-contain';

export interface NamePatternFilter {
  operator: NameMatchOperator;
  value: string;
}

export const DEFAULT_NAME_PATTERN_FILTER: NamePatternFilter = {
  operator: 'starts-with',
  value: '',
};

export const NAME_MATCH_OPERATORS: { value: NameMatchOperator; label: string }[] = [
  { value: 'starts-with', label: 'Starts with' },
  { value: 'contains', label: 'Contains' },
  { value: 'ends-with', label: 'Ends with' },
  { value: 'is-exactly', label: 'Is exactly' },
  { value: 'does-not-contain', label: 'Does not contain' },
];

const OPERATOR_VERBS: Record<NameMatchOperator, string> = {
  contains: 'API name contains',
  'starts-with': 'API name starts with',
  'ends-with': 'API name ends with',
  'is-exactly': 'API name is exactly',
  'does-not-contain': 'API name does not contain',
};

/** An untouched pattern (blank value) never narrows anything, whatever the operator. */
export function isNamePatternActive(filter: NamePatternFilter): boolean {
  return filter.value.trim().length > 0;
}

export function matchesNamePattern(apiName: string, filter: NamePatternFilter): boolean {
  const needle = filter.value.trim().toLowerCase();
  if (!needle) return true;
  const candidate = apiName.toLowerCase();
  switch (filter.operator) {
    case 'starts-with': return candidate.startsWith(needle);
    case 'ends-with': return candidate.endsWith(needle);
    case 'is-exactly': return candidate === needle;
    case 'does-not-contain': return !candidate.includes(needle);
    case 'contains': return candidate.includes(needle);
  }
}

/**
 * Sentence form used in active-filter summaries, e.g. `API name starts with “EDP_”`.
 * The echoed value is bounded: status rows reserve a fixed height, and an
 * arbitrarily long typed pattern would otherwise wrap and grow them
 * mid-typing. The input field itself always shows the full value.
 */
export function describeNamePatternFilter(filter: NamePatternFilter): string {
  const value = filter.value.trim();
  const shown = value.length > 24 ? `${value.slice(0, 24)}…` : value;
  return `${OPERATOR_VERBS[filter.operator]} “${shown}”`;
}

export interface NamePrefixSuggestion {
  prefix: string;
  count: number;
}

/**
 * Frequent leading name segments (`EDP_` from `EDP_Account__dll`) in the
 * current graph, most frequent first. Exploratory users often do not know a
 * family prefix exists until the tool shows it; the large-graph guard offers
 * these as one-click starts-with filters. Only segments shared by at least
 * two names are suggested, so one-off names stay out of the list.
 */
export function suggestNamePrefixes(
  apiNames: Iterable<string>,
  limit = 6,
): NamePrefixSuggestion[] {
  const counts = new Map<string, NamePrefixSuggestion>();
  for (const apiName of apiNames) {
    const firstUnderscore = apiName.indexOf('_');
    // Require at least one character before the underscore and at least one
    // character after it, so trailing-underscore names are not "prefixes".
    if (firstUnderscore < 1 || firstUnderscore === apiName.length - 1) continue;
    const prefix = apiName.slice(0, firstUnderscore + 1);
    const key = prefix.toLowerCase();
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { prefix, count: 1 });
  }
  return [...counts.values()]
    .filter((entry) => entry.count >= 2)
    .sort((left, right) => right.count - left.count || left.prefix.localeCompare(right.prefix))
    .slice(0, limit);
}
