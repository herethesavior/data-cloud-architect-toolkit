// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import type { FocusObject } from '../lib/objectDetail.ts';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { loadDataSpacePreference, saveDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { DloExplorer } from './ObjectExplorer.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function renderDloExplorer(inventory: InventorySnapshot, onFocusObject: (target: FocusObject) => void) {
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
        <DloExplorer context={context} onFocusObject={onFocusObject} />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
}

describe('ObjectExplorer summary stats', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows loading placeholders instead of settled object counts while families load', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.progress = {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'running',
      loaded: 4,
      total: null,
      families: [{
        family: 'dlos',
        status: 'running',
        loaded: inventory.dlos.length,
        total: null,
        pagesFetched: 1,
        hasMore: true,
        error: null,
      }],
      message: 'Loading metadata in small batches.',
    };
    renderDloExplorer(inventory, vi.fn());

    // Fields/Mapped already show — while loading; Objects and Data spaces
    // must not present partial counts as settled numbers either.
    const spacesStat = (await screen.findByText('Data spaces')).closest('div');
    expect(spacesStat).toHaveTextContent('—');
    const objectsStat = screen.getByText('Objects', { exact: true }).closest('div');
    expect(objectsStat).toHaveTextContent('—');
  });
});

describe('DLO drawer Streams tab', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens the duplicate-named stream the row names, not the first with that API name', async () => {
    const inventory = structuredClone(demoInventory);
    const targetDlo = inventory.dlos[0]!.apiName;
    const base = inventory.dataStreams[0]!;
    inventory.dataStreams = [
      { ...structuredClone(base), apiName: 'Shared_Stream', label: 'First Shared', sourceConnector: 'ConnectorA', targetDlo },
      { ...structuredClone(base), apiName: 'Shared_Stream', label: 'Second Shared', sourceConnector: 'ConnectorB', targetDlo },
    ];
    const onFocusObject = vi.fn();
    renderDloExplorer(inventory, onFocusObject);

    const table = await screen.findByRole('table');
    fireEvent.click(within(table).getAllByRole('button', { name: 'Details' })[0]!);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Streams (2)' }));

    fireEvent.click(within(dialog).getByRole('link', { name: /Second Shared/ }));

    // The focus value must carry the connector segment so the stream
    // explorer resolves this exact stream instead of the first namesake.
    expect(onFocusObject).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'stream',
      apiName: expect.stringContaining('ConnectorB'),
    }));
  });
});

describe('DLO Explorer shared Data Space choice', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('applies the stored choice on mount and persists changes to it', async () => {
    saveDataSpacePreference(context.contextId, 'sales_space');
    const inventory = structuredClone(demoInventory);
    renderDloExplorer(inventory, vi.fn());
    const table = await screen.findByRole('table');
    const salesDlo = inventory.dlos.find((dlo) => dlo.dataSpace === 'sales_space')!;
    const defaultDlo = inventory.dlos.find((dlo) => dlo.dataSpace === 'default')!;
    expect(screen.getByLabelText('Filter by data space')).toHaveValue('sales_space');
    expect(within(table).getByText(salesDlo.label ?? salesDlo.apiName)).toBeInTheDocument();
    expect(within(table).queryByText(defaultDlo.label ?? defaultDlo.apiName)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'default' } });
    expect(loadDataSpacePreference(context.contextId)).toBe('default');
    expect(within(table).getByText(defaultDlo.label ?? defaultDlo.apiName)).toBeInTheDocument();
    expect(within(table).queryByText(salesDlo.label ?? salesDlo.apiName)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'all' } });
    expect(loadDataSpacePreference(context.contextId)).toBeNull();
  });

  it('matches a stored choice stamped with different casing', async () => {
    saveDataSpacePreference(context.contextId, 'SALES_SPACE');
    renderDloExplorer(structuredClone(demoInventory), vi.fn());
    await screen.findByRole('table');
    expect(screen.getByLabelText('Filter by data space')).toHaveValue('sales_space');
  });
});
