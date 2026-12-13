// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ColumnSortControls, DataTable } from './DataTable.tsx';
import type { DataTableSortState } from './DataTable.tsx';
import { useState } from 'react';

afterEach(cleanup);

interface Row {
  name: string;
  count: number;
}

const columns = [
  { key: 'name', header: 'Name', render: (row: Row) => row.name },
  { key: 'count', header: 'Count', align: 'end' as const, render: (row: Row) => row.count },
];
const rows: Row[] = [{ name: 'Accounts', count: 12 }];

describe('DataTable', () => {
  it('aligns numeric columns consistently and announces empty results', () => {
    const { rerender } = render(
      <DataTable columns={columns} rows={rows} getRowKey={(row) => row.name} ariaLabel="Rows" />,
    );

    expect(screen.getByRole('columnheader', { name: 'Count' })).toHaveClass('text-right', 'tabular-nums');
    expect(screen.getByRole('cell', { name: '12' })).toHaveClass('text-right', 'tabular-nums');

    rerender(<DataTable columns={columns} rows={[]} getRowKey={(row) => row.name} ariaLabel="Rows" />);

    expect(screen.getByRole('status')).toHaveTextContent('No matching records.');
  });

  it('paginates large tables with working previous and next controls', async () => {
    const manyRows = Array.from({ length: 120 }, (_, index) => ({ name: `Row ${index}`, count: index }));
    render(
      <DataTable
        columns={columns}
        rows={manyRows}
        getRowKey={(row) => row.name}
        ariaLabel="Paged rows"
        pageSize={100}
      />,
    );

    const table = screen.getByRole('table', { name: 'Paged rows' });
    expect(within(table).getAllByRole('row')).toHaveLength(101);
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous page' })).toHaveAttribute('aria-disabled', 'true');

    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));

    expect(within(table).getAllByRole('row')).toHaveLength(21);
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toHaveAttribute('aria-disabled', 'true');

    await userEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(within(table).getAllByRole('row')).toHaveLength(101);
  });

  it('keeps the current page when a loading table merely grows', async () => {
    const manyRows = Array.from({ length: 120 }, (_, index) => ({ name: `Row ${index}`, count: index }));
    const { rerender } = render(
      <DataTable
        columns={columns}
        rows={manyRows}
        getRowKey={(row) => row.name}
        ariaLabel="Growing rows"
        pageSize={100}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();

    const grownRows = [...manyRows, ...Array.from({ length: 80 }, (_, index) => ({ name: `Row ${120 + index}`, count: 120 + index }))];
    rerender(
      <DataTable
        columns={columns}
        rows={grownRows}
        getRowKey={(row) => row.name}
        ariaLabel="Growing rows"
        pageSize={100}
      />,
    );

    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();
  });

  it('returns to a valid page when filters shrink the result set', async () => {
    const manyRows = Array.from({ length: 120 }, (_, index) => ({ name: `Row ${index}`, count: index }));
    const { rerender } = render(
      <DataTable
        columns={columns}
        rows={manyRows}
        getRowKey={(row) => row.name}
        ariaLabel="Filtered rows"
        pageSize={100}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();

    const fewerRows = manyRows.slice(0, 20);
    rerender(
      <DataTable
        columns={columns}
        rows={fewerRows}
        getRowKey={(row) => row.name}
        ariaLabel="Filtered rows"
        pageSize={100}
      />,
    );

    expect(screen.queryByText(/Page \d+ of \d+/)).not.toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'Filtered rows' })).getAllByRole('row')).toHaveLength(21);
  });

  it('sorts a column ascending, descending, and numerically', async () => {
    const sortableColumns = [
      { key: 'name', header: 'Name', render: (row: Row) => row.name, sortValue: (row: Row) => row.name },
      { key: 'count', header: 'Count', align: 'end' as const, render: (row: Row) => row.count, sortValue: (row: Row) => row.count },
    ];
    const unsorted: Row[] = [
      { name: 'Zulu', count: 2 },
      { name: 'Alpha', count: 10 },
      { name: 'Mike', count: 1 },
    ];
    render(<DataTable columns={sortableColumns} rows={unsorted} getRowKey={(row) => row.name} ariaLabel="Sortable rows" />);
    const rowNames = () => within(screen.getByRole('table', { name: 'Sortable rows' }))
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell')[0]!.textContent);

    const nameHeader = screen.getByRole('columnheader', { name: 'Name' });
    expect(nameHeader).toHaveAttribute('aria-sort', 'none');
    await userEvent.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(rowNames()).toEqual(['Alpha', 'Mike', 'Zulu']);

    await userEvent.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'descending');
    expect(rowNames()).toEqual(['Zulu', 'Mike', 'Alpha']);

    // Numeric keys compare as numbers: 1, 2, 10, not 1, 10, 2.
    await userEvent.click(within(screen.getByRole('columnheader', { name: 'Count' })).getByRole('button'));
    expect(rowNames()).toEqual(['Mike', 'Zulu', 'Alpha']);
  });

  it('returns to the first page when the sort order changes', async () => {
    const manyRows = Array.from({ length: 120 }, (_, index) => ({ name: `Row ${index}`, count: index }));
    const sortableColumns = [
      { key: 'name', header: 'Name', render: (row: Row) => row.name, sortValue: (row: Row) => row.name },
    ];
    render(
      <DataTable columns={sortableColumns} rows={manyRows} getRowKey={(row) => row.name} ariaLabel="Sorted pages" pageSize={100} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();
  });

  it('returns to the first page when filters change the row set', async () => {
    const manyRows = Array.from({ length: 250 }, (_, index) => ({ name: `Row ${index}`, count: index }));
    const { rerender } = render(
      <DataTable columns={columns} rows={manyRows} getRowKey={(row) => row.name} ariaLabel="Filtered pages" pageSize={100} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument();

    // A search narrowing 250 rows to 150 (still more than one page) must not
    // strand the reader past the first page of the new result set.
    rerender(
      <DataTable columns={columns} rows={manyRows.slice(0, 150)} getRowKey={(row) => row.name} ariaLabel="Filtered pages" pageSize={100} />,
    );
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Row 0' })).toBeInTheDocument();
  });

  it('keeps missing values last when sorting in either direction', async () => {
    interface NullableRow { name: string; count: number | null }
    const nullableColumns = [
      { key: 'name', header: 'Name', render: (row: NullableRow) => row.name },
      {
        key: 'count',
        header: 'Count',
        render: (row: NullableRow) => row.count ?? '-',
        sortValue: (row: NullableRow) => row.count,
      },
    ];
    const values: NullableRow[] = [
      { name: 'Missing', count: null },
      { name: 'Two', count: 2 },
      { name: 'One', count: 1 },
    ];
    render(<DataTable columns={nullableColumns} rows={values} getRowKey={(row) => row.name} ariaLabel="Nullable rows" />);
    const rowNames = () => within(screen.getByRole('table', { name: 'Nullable rows' }))
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell')[0]!.textContent);

    const countHeader = screen.getByRole('columnheader', { name: 'Count' });
    await userEvent.click(within(countHeader).getByRole('button'));
    expect(rowNames()).toEqual(['One', 'Two', 'Missing']);

    await userEvent.click(within(countHeader).getByRole('button'));
    expect(rowNames()).toEqual(['Two', 'One', 'Missing']);

    // A third click returns to the default (snapshot) order, matching the
    // mobile sort control's "Default order" choice on the same pages.
    await userEvent.click(within(countHeader).getByRole('button'));
    expect(rowNames()).toEqual(['Missing', 'Two', 'One']);
    expect(screen.getByRole('columnheader', { name: 'Count' })).toHaveAttribute('aria-sort', 'none');
  });

  it('drives rows from controlled sort state shared with mobile controls', async () => {
    const sortableColumns = [
      { key: 'name', header: 'Name', render: (row: Row) => row.name, sortValue: (row: Row) => row.name },
      { key: 'count', header: 'Count', align: 'end' as const, render: (row: Row) => row.count, sortValue: (row: Row) => row.count },
      { key: 'plain', header: 'Plain', render: (row: Row) => row.name },
    ];
    const unsorted: Row[] = [
      { name: 'Zulu', count: 2 },
      { name: 'Alpha', count: 10 },
    ];
    function Harness() {
      const [sort, setSort] = useState<DataTableSortState | null>(null);
      return (
        <>
          <ColumnSortControls columns={sortableColumns} sort={sort} onSortChange={setSort} />
          <DataTable
            columns={sortableColumns}
            rows={unsorted}
            getRowKey={(row) => row.name}
            ariaLabel="Controlled rows"
            sort={sort}
            onSortChange={setSort}
          />
        </>
      );
    }
    render(<Harness />);
    const rowNames = () => within(screen.getByRole('table', { name: 'Controlled rows' }))
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell')[0]!.textContent);

    // Only sortable columns are offered; the plain column never appears.
    const select = screen.getByLabelText('Sort by');
    expect(within(select).queryByRole('option', { name: 'Plain' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reverse sort direction' })).toBeDisabled();

    await userEvent.selectOptions(select, 'name');
    expect(rowNames()).toEqual(['Alpha', 'Zulu']);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'ascending');
    // Stable accessible name; direction is carried by aria-pressed alone.
    expect(screen.getByRole('button', { name: 'Reverse sort direction' })).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(screen.getByRole('button', { name: 'Reverse sort direction' }));
    expect(rowNames()).toEqual(['Zulu', 'Alpha']);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getByRole('button', { name: 'Reverse sort direction' })).toHaveAttribute('aria-pressed', 'true');

    // Desktop header buttons drive the same controlled state.
    await userEvent.click(within(screen.getByRole('columnheader', { name: 'Count' })).getByRole('button'));
    expect(screen.getByRole('columnheader', { name: 'Count' })).toHaveAttribute('aria-sort', 'ascending');
  });

  it('does not re-sort on unrelated re-renders with the same rows and sort', () => {
    const sortValue = vi.fn((row: Row) => row.name);
    const manyRows = Array.from({ length: 60 }, (_, index) => ({ name: `Row ${index}`, count: index }));
    const makeColumns = () => [
      { key: 'name', header: 'Name', render: (row: Row) => row.name, sortValue },
    ];
    const sort: DataTableSortState = { key: 'name', direction: 'asc' };
    const { rerender } = render(
      <DataTable columns={makeColumns()} rows={manyRows} getRowKey={(row) => row.name} ariaLabel="Memo rows" sort={sort} onSortChange={() => undefined} />,
    );
    const callsAfterMount = sortValue.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    // Same rows identity and sort, fresh columns array: no re-sort.
    rerender(
      <DataTable columns={makeColumns()} rows={manyRows} getRowKey={(row) => row.name} ariaLabel="Memo rows" sort={sort} onSortChange={() => undefined} />,
    );
    expect(sortValue.mock.calls.length).toBe(callsAfterMount);

    // A new rows array re-sorts.
    rerender(
      <DataTable columns={makeColumns()} rows={[...manyRows]} getRowKey={(row) => row.name} ariaLabel="Memo rows" sort={sort} onSortChange={() => undefined} />,
    );
    expect(sortValue.mock.calls.length).toBeGreaterThan(callsAfterMount);
  });

  it('drops the cached order when the sortable column loses its sortValue', () => {
    const unsorted: Row[] = [
      { name: 'Zulu', count: 2 },
      { name: 'Alpha', count: 10 },
    ];
    const sort: DataTableSortState = { key: 'name', direction: 'asc' };
    const withSort = [
      { key: 'name', header: 'Name', render: (row: Row) => row.name, sortValue: (row: Row) => row.name },
    ];
    const withoutSort = [
      { key: 'name', header: 'Name', render: (row: Row) => row.name },
    ];
    const { rerender } = render(
      <DataTable columns={withSort} rows={unsorted} getRowKey={(row) => row.name} ariaLabel="Swap rows" sort={sort} onSortChange={() => undefined} />,
    );
    const names = () => within(screen.getByRole('table', { name: 'Swap rows' }))
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell')[0]!.textContent);
    expect(names()).toEqual(['Alpha', 'Zulu']);

    rerender(
      <DataTable columns={withoutSort} rows={unsorted} getRowKey={(row) => row.name} ariaLabel="Swap rows" sort={sort} onSortChange={() => undefined} />,
    );
    expect(names()).toEqual(['Zulu', 'Alpha']);
  });

  it('leaves columns without a sort key as plain headers', () => {
    render(<DataTable columns={columns} rows={rows} getRowKey={(row) => row.name} ariaLabel="Plain rows" />);

    expect(within(screen.getByRole('columnheader', { name: 'Name' })).queryByRole('button')).toBeNull();
  });
});
