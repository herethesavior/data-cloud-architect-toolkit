import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { PaginationControls, paginate, usePagination, useRowSetResetSignal } from './Pagination.tsx';

export interface DataTableSortState {
  key: string;
  direction: 'asc' | 'desc';
}

export interface DataTableColumn<T> {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  hideBelow?: 'sm' | 'md' | 'lg';
  align?: 'start' | 'end';
  cellClassName?: string;
  /**
   * Provide a sort key to make this column sortable from its header.
   * Return null for a missing value; it sorts last in both directions.
   */
  sortValue?: (row: T) => string | number | null;
}

interface DataTableProps<T> {
  columns: DataTableColumn<T>[];
  rows: T[];
  getRowKey: (row: T) => string;
  ariaLabel: string;
  emptyMessage?: string;
  /** Opt-in client-side paging for large inventories. */
  pageSize?: number;
  /**
   * Extra identity for the visible row set. Changing it returns to page 1.
   * When omitted, the first row's key is the signature: filtering (which
   * changes the set) resets the page, while a loading table that only
   * appends rows keeps it.
   */
  resetSignal?: unknown;
  /**
   * Controlled sort for pages that also render a mobile card list sharing
   * the same sort state (see ColumnSortControls). Omit both props to keep
   * the table's internal header-button sort.
   */
  sort?: DataTableSortState | null;
  onSortChange?: (sort: DataTableSortState | null) => void;
}

const hiddenClasses: Record<NonNullable<DataTableColumn<unknown>['hideBelow']>, string> = {
  sm: 'hidden sm:table-cell',
  md: 'hidden md:table-cell',
  lg: 'hidden lg:table-cell',
};

type SortState = DataTableSortState;

function compareValues(
  left: string | number | null,
  right: string | number | null,
  direction: SortState['direction'],
): number {
  // Missing values stay last whichever way the column is sorted.
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const compared = typeof left === 'number' && typeof right === 'number'
    ? left - right
    : String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: 'base' });
  return compared * (direction === 'asc' ? 1 : -1);
}

/** Order rows by a sort state; the shared comparator for mobile card lists. */
export function sortRowsByColumn<T>(
  rows: readonly T[],
  columns: DataTableColumn<T>[],
  sort: DataTableSortState | null,
): T[] {
  const column = sort ? columns.find((entry) => entry.key === sort.key) : undefined;
  if (!sort || !column?.sortValue) return [...rows];
  return [...rows].sort((left, right) => compareValues(
    column.sortValue!(left),
    column.sortValue!(right),
    sort.direction,
  ));
}

export function DataTable<T>({
  columns,
  rows,
  getRowKey,
  ariaLabel,
  emptyMessage = 'No matching records.',
  pageSize,
  resetSignal,
  sort: controlledSort,
  onSortChange,
}: DataTableProps<T>) {
  const [internalSort, setInternalSort] = useState<SortState | null>(null);
  const sort = controlledSort !== undefined ? controlledSort : internalSort;
  const setSort = onSortChange ?? setInternalSort;
  const sortColumn = sort ? columns.find((column) => column.key === sort.key) : undefined;
  const sortKey = sort?.key;
  const sortDirection = sort?.direction;
  const sortValueOf = sortColumn?.sortValue;
  // Sorting tens of thousands of rows must not rerun on unrelated parent
  // renders (search keystrokes, messages). Keyed on the rows identity and
  // the sort identity only: callers recreate the columns array per render,
  // but the sortValue functions are equivalent across those recreations.
  const orderedRows = useMemo(() => (sortKey && sortDirection && sortValueOf
    ? [...rows].sort((left, right) => compareValues(
        sortValueOf(left),
        sortValueOf(right),
        sortDirection,
      ))
    : rows), // eslint-disable-line react-hooks/exhaustive-deps -- sortValueOf identity is intentionally excluded: callers recreate column closures per render with equivalent logic.
    [rows, sortKey, sortDirection, Boolean(sortValueOf)]);
  const defaultResetSignal = useRowSetResetSignal(rows[0] ? getRowKey(rows[0]) : '', rows.length);
  const rowsSignature = defaultResetSignal;
  const { page, totalPages, goPrevious, goNext } = usePagination(
    orderedRows.length,
    pageSize,
    // Caller signal combines with (never replaces) the default signature,
    // matching PaginatedList: shrink/first-row resets always apply.
    `${sort ? `${sort.key}:${sort.direction}` : ''}|${String(resetSignal ?? '')}|${rowsSignature}`,
  );

  if (rows.length === 0) {
    return (
      <div
        role="status"
        className="rounded-lg border border-dashed border-line bg-surface-alt px-5 py-10 text-center text-sm text-ink-soft"
      >
        {emptyMessage}
      </div>
    );
  }

  const toggleSort = (key: string) => {
    // asc -> desc -> default order, matching the mobile sort controls'
    // "Default order" choice on the same pages. Without the third state a
    // desktop user could never return to snapshot order.
    setSort(sort?.key === key
      ? (sort.direction === 'asc' ? { key, direction: 'desc' } : null)
      : { key, direction: 'asc' });
  };

  return (
    <>
      {/* No fixed minimum width: the table sizes to its container (w-full)
          and only scrolls internally when visible column content truly
          exceeds it. A 680px floor forced horizontal scrolling in drawers
          and narrow panels even where hideBelow columns already removed
          the wide columns. */}
      <div className="overflow-x-auto">
        <table aria-label={ariaLabel} className="data-table">
          <thead>
            <tr>
              {columns.map((column) => {
                const ariaSort = column.sortValue
                  ? sort?.key === column.key
                    ? sort.direction === 'asc' ? 'ascending' : 'descending'
                    : 'none'
                  : undefined;
                return (
                  <th
                    key={column.key}
                    aria-sort={ariaSort}
                    className={`relative ${column.align === 'end' ? 'text-right tabular-nums' : 'text-left'} ${column.hideBelow ? hiddenClasses[column.hideBelow] : ''}`}
                  >
                    {column.sortValue ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(column.key)}
                        className="-mx-2 -my-2 inline-flex items-center gap-1 px-2 py-2 font-semibold transition-colors hover:text-brand focus-visible:outline-offset-0"
                      >
                        {column.header}
                        <span aria-hidden="true" className="text-ink-faint">
                          {sort?.key === column.key ? (sort.direction === 'asc' ? '▲' : '▼') : '↕'}
                        </span>
                      </button>
                    ) : column.header}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {paginate(orderedRows, page, pageSize).map((row) => (
              <tr key={getRowKey(row)}>
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className={`${column.align === 'end' ? 'text-right tabular-nums' : 'text-left'} ${column.hideBelow ? hiddenClasses[column.hideBelow] : ''} ${column.cellClassName ?? ''}`}
                  >
                    {column.render(row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <PaginationControls
        page={page}
        totalPages={totalPages}
        goPrevious={goPrevious}
        goNext={goNext}
      />
    </>
  );
}

/**
 * Phone equivalent of the sortable table headers: a field select plus a
 * direction toggle driving the same controlled sort state the desktop
 * table uses. Rendered only below md, where the table (and its headers)
 * are replaced by cards.
 */
export function ColumnSortControls<T>({ columns, sort, onSortChange, label = 'Sort by' }: {
  columns: DataTableColumn<T>[];
  sort: DataTableSortState | null;
  onSortChange: (sort: DataTableSortState | null) => void;
  label?: string;
}) {
  const sortable = columns.filter((column) => column.sortValue);
  if (sortable.length === 0) return null;
  const descending = sort?.direction === 'desc';
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 md:hidden">
      <label className="flex items-center gap-2 text-xs text-ink-soft">
        <span>{label}</span>
        <select
          aria-label={label}
          className="input w-auto py-1.5 text-xs"
          value={sort?.key ?? ''}
          onChange={(event) => {
            const key = event.target.value;
            onSortChange(key ? { key, direction: sort?.key === key ? sort.direction : 'asc' } : null);
          }}
        >
          <option value="">Default order</option>
          {sortable.map((column) => (
            <option key={column.key} value={column.key}>
              {typeof column.header === 'string' ? column.header : column.key}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn-quiet px-2.5 text-xs disabled:opacity-40"
        disabled={!sort}
        aria-pressed={descending}
        aria-label="Reverse sort direction"
        onClick={() => {
          if (sort) onSortChange({ key: sort.key, direction: descending ? 'asc' : 'desc' });
        }}
      >
        <span aria-hidden="true">{descending ? '↓' : '↑'}</span> Reverse
      </button>
    </div>
  );
}
