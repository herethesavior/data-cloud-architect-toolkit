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
import { Icon } from './Icon.tsx';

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
  /**
   * `inline` (toolbar): the field sits in the filter row and its status is a
   * full-width strip below that row, so typing can never re-wrap the fields
   * beside it. `stacked` (large-graph guard): label, joined field, status,
   * and suggestions stack in one centred column at fixed heights.
   */
  layout?: 'inline' | 'stacked';
  /**
   * Whether this instance owns the screen-reader live region. The toolbar
   * instance disables it while the guard is open (both instances render
   * then, and identical announcements would duplicate); the guard instance
   * keeps it. Defaults to true.
   */
  liveRegion?: boolean;
}

/**
 * "Show only" API-name pattern control shared by the ERD and Lineage
 * explorers. Rendered in the filter panel at any graph size and again inside
 * the large-graph guard, where it is the way back under the draw limit. Both
 * instances bind the same state.
 *
 * Layout stability is structural, not reserved empty space: the operator
 * segment is fixed-width, the text input flexes (`min-w-0`) inside a
 * fixed-basis field, the Clear slot always occupies its segment, and the
 * status sentence lives on its own full-width strip (inline) or fixed-height
 * line (stacked) with truncation — activating the filter changes text and
 * colour only, never the size or position of any neighbouring control.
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
  layout = 'inline',
  liveRegion = true,
}: NamePatternFilterControlProps) {
  const active = isNamePatternActive(filter);
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = `${idPrefix}-name-pattern`;

  // Counts lead the sentence so narrow-width truncation eats the pattern
  // tail, never the result or the zero-match advice. With no names loaded
  // yet there is nothing to count and no advice to give — the pattern may
  // match as soon as the first batch arrives.
  const statusText = active
    ? totalCount === 0
      ? `${describeNamePatternFilter(filter)} — no API names in this view yet`
      : `${matchCount} of ${totalCount} match${matchCount === 1 ? '' : 'es'} — ${describeNamePatternFilter(filter)}${matchCount === 0 ? '. Try a different pattern or clear it.' : ''}`
    : totalCount > 0
      ? `All ${totalCount} API names shown — narrow by pattern, e.g. starts with “EDP_”`
      : 'No API names in this view yet';
  const statusTone = active
    ? matchCount === 0 && totalCount > 0
      ? 'text-danger'
      : 'text-ink-soft'
    : 'text-ink-faint';

  const field = (
    <div className="name-pattern-field flex h-9 w-full min-w-0 items-stretch overflow-hidden rounded-lg border border-line-strong bg-surface focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/20">
      <select
        aria-label="Name match"
        className="h-full w-36 shrink-0 cursor-pointer border-r border-line bg-transparent pr-7 pl-2.5 text-xs text-ink outline-none"
        value={filter.operator}
        onChange={(event) => onChange({ operator: event.target.value as NameMatchOperator, value: filter.value })}
      >
        {NAME_MATCH_OPERATORS.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      <input
        ref={inputRef}
        id={inputId}
        aria-label="Show only API name pattern"
        className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono text-xs text-ink outline-none placeholder:text-ink-faint"
        placeholder={PLACEHOLDERS[filter.operator]}
        value={filter.value}
        onChange={(event) => onChange({ ...filter, value: event.target.value })}
        onKeyDown={(event) => { if (event.key === 'Enter') onEnter?.(); }}
      />
      {/* The Clear segment keeps its width in both states (invisible while
          inactive), so the input never resizes when the pattern activates.
          Clearing hides the button; keep keyboard focus in the pattern
          field instead of dropping it to <body>. */}
      <button
        type="button"
        aria-label="Clear"
        className={`grid w-9 shrink-0 place-items-center border-l border-line text-ink-soft transition-colors hover:bg-surface-alt hover:text-ink${active ? '' : ' invisible'}`}
        disabled={!active}
        tabIndex={active ? undefined : -1}
        aria-hidden={active ? undefined : true}
        onClick={() => {
          onChange({ ...filter, value: '' });
          inputRef.current?.focus();
        }}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );

  const label = (
    <label htmlFor={inputId} className="label-xs mb-1.5 block">
      Show only API name
    </label>
  );

  if (layout === 'stacked') {
    return (
      <div className="mx-auto w-full max-w-md text-left">
        {label}
        {field}
        <p
          title={statusText}
          className={`mt-2.5 h-5 truncate text-center text-xs leading-5 ${statusTone}`}
        >
          {statusText}
        </p>
        {liveRegion ? <p role="status" className="sr-only">{active ? statusText : ''}</p> : null}
        <div className="mt-1 flex min-h-9 flex-nowrap items-center justify-center gap-x-3 [&>label]:shrink-0 [&>span]:min-w-0 [&>span]:truncate">
          {active ? belowStatus : null}
        </div>
        {suggestions.length > 0 ? (
          <p className="mt-3 flex flex-wrap items-center justify-center gap-1.5 text-xs text-ink-soft">
            <span className="text-ink-faint">Common starts:</span>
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

  return (
    <>
      <div className="min-w-0 flex-[1_1_24rem] sm:max-w-[30rem]">
        {label}
        {field}
      </div>
      {/* Full-width status strip: one non-wrapping line at every width —
          the status text truncates (counts first, full text in the title)
          and pattern-adjacent toggles sit at its right edge with their
          text spans truncating, so activating toggles can never grow the
          strip or move anything below it. */}
      <div className="name-pattern-status-strip flex min-h-8 min-w-0 basis-full flex-nowrap items-center gap-x-3 border-t border-line pt-2">
        <p title={statusText} className={`min-w-0 flex-1 truncate text-xs ${statusTone}`}>
          {statusText}
        </p>
        {/* The screen-reader status mirrors only the ACTIVE sentence: the
            idle hint's count changes as inventory batches arrive during
            loading, and announcing each batch would spam assistive tech. */}
        {liveRegion ? <p role="status" className="sr-only">{active ? statusText : ''}</p> : null}
        {active && belowStatus ? (
          <div className="flex min-w-0 flex-nowrap items-center gap-x-3 [&>label]:shrink-0 [&>span]:min-w-0 [&>span]:truncate">{belowStatus}</div>
        ) : null}
      </div>
    </>
  );
}
