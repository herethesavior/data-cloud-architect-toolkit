import { useEffect, useState } from 'react';

/**
 * Client-side paging shared by tables and card lists. The page is clamped while
 * rendering so a filter that shrinks the result set never flashes an empty page.
 */
/**
 * Default reset signature for paged row sets: changes when the first row
 * changes (a filter/search replaced the set) or when the set shrinks (a
 * filter narrowed it), but not when a still-loading set merely grows by
 * appending rows — progressive inventories do that on every poll, and
 * yanking the reader back to page 1 on each batch is a bug, not a feature.
 */
export function useRowSetResetSignal(firstKey: string, length: number): string {
  const [previousLength, setPreviousLength] = useState(length);
  const [shrinkEpoch, setShrinkEpoch] = useState(0);
  if (length < previousLength) setShrinkEpoch((epoch) => epoch + 1);
  if (length !== previousLength) setPreviousLength(length);
  return `${firstKey}|${shrinkEpoch}`;
}

export function usePagination(
  itemCount: number,
  pageSize?: number,
  resetSignal?: unknown,
  jumpToPage?: number | null,
) {
  const [page, setPage] = useState(
    () => (jumpToPage && jumpToPage >= 1 ? jumpToPage : 1),
  );
  const totalPages = pageSize && pageSize > 0
    ? Math.max(1, Math.ceil(itemCount / pageSize))
    : 1;
  const currentPage = Math.min(page, totalPages);

  // Adjust during render so the first committed paint is already on the
  // right page (an effect would flash page one and run scroll/flash work
  // against a list that does not contain the linked row yet).
  const [previousResetSignal, setPreviousResetSignal] = useState(resetSignal);
  if (resetSignal !== previousResetSignal) {
    setPreviousResetSignal(resetSignal);
    setPage(1);
  }
  // A cross-link can target a row beyond the first page.
  const [previousJump, setPreviousJump] = useState(jumpToPage);
  if (jumpToPage !== previousJump) {
    setPreviousJump(jumpToPage);
    if (jumpToPage && jumpToPage >= 1) setPage(jumpToPage);
  }

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage);
  }, [page, currentPage]);

  return {
    page: currentPage,
    totalPages,
    goPrevious: () => setPage((current) => Math.max(1, current - 1)),
    goNext: () => setPage((current) => Math.min(totalPages, current + 1)),
  };
}

export function paginate<T>(rows: readonly T[], page: number, pageSize?: number): T[] {
  if (!pageSize || pageSize <= 0) return [...rows];
  return rows.slice((page - 1) * pageSize, page * pageSize);
}

export function PaginationControls({
  page,
  totalPages,
  goPrevious,
  goNext,
  className = '',
}: {
  page: number;
  totalPages: number;
  goPrevious: () => void;
  goNext: () => void;
  className?: string;
}) {
  if (totalPages <= 1) return null;

  return (
    <div className={`flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-alt px-3 py-2 text-xs text-ink-soft ${className}`}>
      <span role="status" className="tabular-nums">
        Page {page} of {totalPages}
      </span>
      <div className="flex items-center gap-2">
        {/* Bound buttons stay focusable with aria-disabled (toolbar pattern):
            a natively disabled focused button drops keyboard focus to <body>
            exactly when a keyboard user pages onto the bound. */}
        <button
          type="button"
          onClick={goPrevious}
          aria-disabled={page <= 1}
          aria-label="Previous page"
          className="min-h-9 rounded-lg border border-line-strong bg-surface px-3 font-semibold transition-colors hover:bg-surface hover:text-ink aria-disabled:opacity-40"
        >
          Previous
        </button>
        <button
          type="button"
          onClick={goNext}
          aria-disabled={page >= totalPages}
          aria-label="Next page"
          className="min-h-9 rounded-lg border border-line-strong bg-surface px-3 font-semibold text-brand transition-colors hover:bg-brand-soft aria-disabled:opacity-40"
        >
          Next
        </button>
      </div>
    </div>
  );
}
