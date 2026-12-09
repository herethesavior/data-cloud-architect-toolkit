import { Fragment, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { PaginationControls, paginate, usePagination } from './Pagination.tsx';

interface PaginatedListProps<T> {
  items: readonly T[];
  pageSize: number;
  getKey: (item: T, index: number) => string;
  render: (item: T) => ReactElement;
  /** Keeps list semantics (`ul`, `ol`, or a styled wrapper) around the page. */
  container?: (children: ReactNode) => ReactElement;
  emptyMessage?: string;
  /** Jump to the page that contains this key, for deep links. */
  focusKey?: string | null;
  /**
   * Extra identity for the visible item set. Changing it returns to page 1.
   * When omitted, a signature of the item count and boundary keys is used.
   */
  resetSignal?: unknown;
  /**
   * Classes for the pagination footer. Lists are content blocks rather than
   * table footers, so the controls default to a separated `mt-3` instead of
   * sitting flush under the last item.
   */
  controlsClassName?: string;
}

/**
 * Paging for card and row lists that cannot use a table. It renders the same
 * controls as DataTable and leaves the caller's markup untouched.
 */
export function PaginatedList<T>({
  items,
  pageSize,
  getKey,
  render,
  container,
  emptyMessage = 'No matching records.',
  focusKey,
  resetSignal,
  controlsClassName = 'mt-3',
}: PaginatedListProps<T>) {
  const focusIndex = focusKey
    ? items.findIndex((item, index) => getKey(item, index) === focusKey)
    : -1;
  const focusPage = focusIndex >= 0 ? Math.floor(focusIndex / pageSize) + 1 : null;
  // A deep-link jump is consumed once per focus key. If the focused row is
  // filtered out and later returns, replaying the jump would yank the user
  // back to the linked page after they have paged elsewhere.
  const [handledFocusKey, setHandledFocusKey] = useState<string | null>(null);
  const effectiveFocusPage = focusKey && focusKey !== handledFocusKey ? focusPage : null;
  useEffect(() => {
    if (focusKey && focusPage) setHandledFocusKey(focusKey);
  }, [focusKey, focusPage]);
  const itemsSignature = `${items.length}:${items[0] ? getKey(items[0], 0) : ''}:${items[items.length - 1] ? getKey(items[items.length - 1], items.length - 1) : ''}`;
  const { page, totalPages, goPrevious, goNext } = usePagination(items.length, pageSize, String(resetSignal ?? itemsSignature), effectiveFocusPage);

  if (items.length === 0) {
    return (
      <div
        role="status"
        className="rounded-lg border border-dashed border-line bg-surface-alt px-5 py-10 text-center text-sm text-ink-soft"
      >
        {emptyMessage}
      </div>
    );
  }

  const pagedItems = paginate(items, page, pageSize).map((item, index) => (
    <Fragment key={getKey(item, index)}>{render(item)}</Fragment>
  ));

  return (
    <>
      {container ? container(pagedItems) : pagedItems}
      <PaginationControls
        page={page}
        totalPages={totalPages}
        goPrevious={goPrevious}
        goNext={goNext}
        className={controlsClassName}
      />
    </>
  );
}
