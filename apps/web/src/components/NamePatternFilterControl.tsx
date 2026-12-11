import { useRef, type ReactNode } from 'react';
import {
  NAME_MATCH_OPERATORS,
  describeNamePatternFilter,
  isNamePatternActive,
} from '../lib/graphNameFilter.ts';
import type {
  NameMatchOperator,
  NamePatternFilter,
  NamePrefixSuggestion,
} from '../lib/graphNameFilter.ts';

const PLACEHOLDERS: Record<NameMatchOperator, string> = {
  contains: 'Part of a name',
  'starts-with': 'e.g. EDP_',
  'ends-with': 'e.g. __dlm',
  'is-exactly': 'Full API name',
  'does-not-contain': 'Part of a name',
};

interface NamePatternFilterControlProps {
  /** Unique prefix so the toolbar and guard instances get distinct label targets. */
  idPrefix: string;
  filter: NamePatternFilter;
  onChange: (filter: NamePatternFilter) => void;
  /** Nodes matching the pattern within the currently narrowed-down view. */
  matchCount: number;
  /** Nodes considered before the pattern applies. */
  totalCount: number;
  /** Frequent family prefixes offered as one-click starts-with filters (guard only). */
  suggestions?: NamePrefixSuggestion[];
  /** Called when Enter is pressed in the pattern input (e.g. fit the view). */
  onEnter?: () => void;
  /** Extra status-line content shown while the pattern is active (e.g. a paths toggle). */
  belowStatus?: ReactNode;
}

/**
 * "Show only" API-name pattern control shared by the ERD and Lineage
 * explorers. Rendered in the toolbar at any graph size and again inside the
 * large-graph guard, where it is the way back under the draw limit. Both
 * instances bind the same state; the live match count keeps users out of
 * zero-result dead ends before they commit to a pattern.
 */
export function NamePatternFilterControl({
  idPrefix,
  filter,
  onChange,
  matchCount,
  totalCount,
  suggestions = [],
  onEnter,
  belowStatus,
}: NamePatternFilterControlProps) {
  const active = isNamePatternActive(filter);
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <label className="flex flex-wrap items-center gap-2 text-xs text-ink-soft">
        <span>Show only API name</span>
        <select
          aria-label="Name match"
          className="input w-auto py-1.5 text-xs"
          value={filter.operator}
          onChange={(event) => onChange({ operator: event.target.value as NameMatchOperator, value: filter.value })}
        >
          {NAME_MATCH_OPERATORS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <input
          ref={inputRef}
          id={`${idPrefix}-name-pattern`}
          aria-label="API name pattern"
          className="input w-36 py-1.5 text-xs sm:w-44"
          placeholder={PLACEHOLDERS[filter.operator]}
          value={filter.value}
          onChange={(event) => onChange({ ...filter, value: event.target.value })}
          onKeyDown={(event) => { if (event.key === 'Enter') onEnter?.(); }}
        />
      </label>
      {active ? (
        <button
          type="button"
          className="btn-quiet px-2.5 text-xs"
          onClick={() => {
            onChange({ ...filter, value: '' });
            // The button unmounts with the cleared value; keep keyboard
            // focus in the pattern field instead of dropping it to <body>.
            inputRef.current?.focus();
          }}
        >
          Clear
        </button>
      ) : null}
      {active ? (
        <p className="basis-full text-xs text-ink-soft" role="status">
          {describeNamePatternFilter(filter)} — <span className="tabular-nums">{matchCount}</span> of{' '}
          <span className="tabular-nums">{totalCount}</span> match{matchCount === 1 ? '' : 'es'}
          {matchCount === 0 ? '. Try a different pattern or clear it.' : ''}
        </p>
      ) : null}
      {active && belowStatus ? (
        <div className="flex basis-full flex-wrap items-center gap-2">{belowStatus}</div>
      ) : null}
      {suggestions.length > 0 ? (
        <p className="flex basis-full flex-wrap items-center justify-center gap-1.5 text-xs text-ink-soft">
          <span>Common starts:</span>
          {suggestions.map((suggestion) => (
            <button
              key={suggestion.prefix}
              type="button"
              className="btn-quiet px-2.5 py-1 text-xs"
              aria-label={`Show only API names starting with ${suggestion.prefix}`}
              onClick={() => onChange({ operator: 'starts-with', value: suggestion.prefix })}
            >
              <span className="mono">{suggestion.prefix}</span>{' '}
              <span className="tabular-nums text-ink-faint">({suggestion.count})</span>
            </button>
          ))}
        </p>
      ) : null}
    </div>
  );
}
