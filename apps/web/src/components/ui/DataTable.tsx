import { useState } from 'react';
import type { ReactNode } from 'react';
import { PaginationControls, paginate, usePagination, useRowSetResetSignal } from './Pagination.tsx';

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
}

const hiddenClasses: Record<NonNullable<DataTableColumn<unknown>['hideBelow']>, string> = {
  sm: 'hidden sm:table-cell',
  md: 'hidden md:table-cell',
  lg: 'hidden lg:table-cell',
};

interface SortState {
  key: string;
  direction: 'asc' | 'desc';
}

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

export function DataTable<T>({
  columns,
  rows,
  getRowKey,
  ariaLabel,
  emptyMessage = 'No matching records.',
  pageSize,
  resetSignal,
}: DataTableProps<T>) {
  const [sort, setSort] = useState<SortState | null>(null);
  const sortColumn = sort ? columns.find((column) => column.key === sort.key) : undefined;
  const orderedRows = sort && sortColumn?.sortValue
    ? [...rows].sort((left, right) => compareValues(
        sortColumn.sortValue!(left),
        sortColumn.sortValue!(right),
        sort.direction,
      ))
    : rows;
  const defaultResetSignal = useRowSetResetSignal(rows[0] ? getRowKey(rows[0]) : '', rows.length);
  const rowsSignature = defaultResetSignal;
  const { page, totalPages, goPrevious, goNext } = usePagination(
    orderedRows.length,
    pageSize,
    `${sort ? `${sort.key}:${sort.direction}` : ''}|${String(resetSignal ?? rowsSignature)}`,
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
    setSort((current) => current?.key === key
      ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
      : { key, direction: 'asc' });
  };

  return (
    <>
      <div className="overflow-x-auto">
        <table aria-label={ariaLabel} className="data-table min-w-[680px]">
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
                        className="inline-flex items-center gap-1 font-semibold transition-colors hover:text-brand"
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
