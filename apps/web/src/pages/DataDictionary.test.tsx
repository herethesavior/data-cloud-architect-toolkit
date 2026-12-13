// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { buildDictionaryRows } from '../lib/inventory.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { loadDataSpacePreference, saveDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { DataDictionary } from './DataDictionary.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function renderDictionary(inventory: InventorySnapshot = structuredClone(demoInventory)) {
  vi.spyOn(api, 'inventory').mockResolvedValue(inventory);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <InventoryActionsProvider value={{
        context,
        mode: 'live',
        orgList: { status: 'idle' },
        onGoToOrgs: vi.fn(),
        onToggleMode: vi.fn(),
        isTogglingMode: false,
        refreshInventory: vi.fn(),
        cancelRefresh: vi.fn(),
        isRefreshingInventory: false,
        refreshError: '',
      }}>
        <DataDictionary context={context} />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
}

describe('DataDictionary Data Space filter', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('filters fields to the shared Data Space choice and persists changes', async () => {
    const inventory = structuredClone(demoInventory);
    const rows = buildDictionaryRows(inventory);
    const salesObject = rows.find((row) => row.dataSpace === 'sales_space')!;
    const defaultObject = rows.find((row) => row.dataSpace === 'default')!;
    saveDataSpacePreference(context.contextId, 'sales_space');
    renderDictionary(inventory);

    const table = await screen.findByRole('table', { name: 'Data dictionary fields' });
    expect(screen.getByLabelText('Filter by data space')).toHaveValue('sales_space');
    expect(within(table).getAllByText(salesObject.objectApiName).length).toBeGreaterThan(0);
    expect(within(table).queryByText(defaultObject.objectApiName)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'all' } });
    expect(loadDataSpacePreference(context.contextId)).toBeNull();
    expect(within(table).getAllByText(defaultObject.objectApiName).length).toBeGreaterThan(0);
  });

  it('sorts rows without a data space last like every other explorer', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.dlos[0]!.dataSpace = null;
    renderDictionary(inventory);

    const table = await screen.findByRole('table', { name: 'Data dictionary fields' });
    const spaceHeader = within(table).getByRole('columnheader', { name: 'Data space' });
    fireEvent.click(within(spaceHeader).getByRole('button'));

    const rows = within(table).getAllByRole('row').slice(1);
    // Column 6 is Data space (Object, Type, Field, Label, Data type, Key, …).
    const spaceValues = rows.map((row) => within(row).getAllByRole('cell')[6]?.textContent);
    const spacelessIndex = spaceValues.indexOf('—');
    expect(spacelessIndex).toBeGreaterThan(-1);
    // Ascending must not strand spaceless rows first ('—' < letters): every
    // spaceless row sorts after the last spaced row.
    const lastSpacedIndex = spaceValues.reduce((last, value, index) => (value !== '—' ? index : last), -1);
    expect(spacelessIndex).toBeGreaterThan(lastSpacedIndex);
  });

  it('combines with the object-type filter and clears everything from the empty state', async () => {
    const inventory = structuredClone(demoInventory);
    const rows = buildDictionaryRows(inventory);
    const salesDlo = rows.find((row) => row.dataSpace === 'sales_space' && row.objectType === 'DLO')!;
    const salesDmo = rows.find((row) => row.dataSpace === 'sales_space' && row.objectType === 'DMO')!;
    renderDictionary(inventory);

    const table = await screen.findByRole('table', { name: 'Data dictionary fields' });
    fireEvent.change(screen.getByLabelText('Filter by object type'), { target: { value: 'DMO' } });
    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'sales_space' } });
    expect(within(table).getAllByText(salesDmo.objectApiName).length).toBeGreaterThan(0);
    expect(within(table).queryByText(salesDlo.objectApiName)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search data dictionary'), { target: { value: 'zzzz-no-match' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Clear search and filters' }));
    expect(loadDataSpacePreference(context.contextId)).toBeNull();
    const restored = await screen.findByRole('table', { name: 'Data dictionary fields' });
    expect(within(restored).getAllByText(salesDlo.objectApiName).length).toBeGreaterThan(0);
  });
});
