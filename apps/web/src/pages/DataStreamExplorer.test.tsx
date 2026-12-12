// @vitest-environment jsdom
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
import { streamDataSpace } from '../lib/streamDetail.ts';
import { DataStreamExplorer } from './DataStreamExplorer.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function renderExplorer(
  inventory: InventorySnapshot = structuredClone(demoInventory),
  onFocusObject?: (target: FocusObject) => void,
  focusObject?: FocusObject | null,
  onFocusHandled = vi.fn(),
) {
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
        <DataStreamExplorer context={context} onFocusObject={onFocusObject} focusObject={focusObject} onFocusHandled={onFocusHandled} />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
}

describe('Data Stream Explorer', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('lists streams and filters them by search text and status', async () => {
    renderExplorer();
    const table = await screen.findByRole('table', { name: 'Data Stream Explorer results' });

    expect(within(table).getByText('Accounts Stream')).toBeInTheDocument();
    expect(within(table).getByText('Web Events Stream')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search data streams' }), {
      target: { value: 'Web Events' },
    });
    expect(within(table).getByText('Web Events Stream')).toBeInTheDocument();
    expect(within(table).queryByText('Accounts Stream')).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search data streams' }), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'Paused' } });
    expect(screen.getByText('1 of 6 streams')).toBeInTheDocument();
    expect(within(table).getByText('Web Events Stream')).toBeInTheDocument();
    expect(within(table).queryByText('Accounts Stream')).not.toBeInTheDocument();
  });

  it('shows an inactive stream status with the warning tone', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.dataStreams[0]!.status = 'INACTIVE';
    renderExplorer(inventory);

    const table = await screen.findByRole('table', { name: 'Data Stream Explorer results' });
    const badge = within(table).getByText('INACTIVE');
    expect(badge).toHaveClass('bg-warning-soft');
    expect(badge).not.toHaveClass('bg-success-soft');
  });

  it('opens the reusable drawer with grounded target and raw metadata tabs', async () => {
    renderExplorer();
    const table = await screen.findByRole('table', { name: 'Data Stream Explorer results' });
    fireEvent.click(within(table).getAllByRole('button', { name: 'Details' })[0]!);

    const dialog = await screen.findByRole('dialog', { name: 'Accounts Stream' });
    expect(within(dialog).getByText('Data Stream Explorer / Accounts Stream')).toBeInTheDocument();
    expect(within(dialog).getByRole('tab', { name: 'Overview' })).toBeInTheDocument();
    expect(within(dialog).getByRole('tab', { name: 'Target DLO' })).toBeInTheDocument();
    expect(within(dialog).getByRole('tab', { name: 'Raw Metadata' })).toBeInTheDocument();
    expect(within(dialog).getByText('Salesforce CRM')).toBeInTheDocument();
    expect(within(dialog).getByText('Demo Salesforce Org')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('tab', { name: 'Target DLO' }));
    expect(within(dialog).getByText('Known in inventory')).toBeInTheDocument();
    expect(within(dialog).getByText(/No stream lineage is inferred/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('tab', { name: 'Raw Metadata' }));
    expect(within(dialog).getByText(/"apiName": "Accounts_Stream"/)).toBeInTheDocument();
  });

  it('opens a focused stream even when the linked name uses different casing', async () => {
    const streamApiName = demoInventory.dataStreams[0]!.apiName;
    renderExplorer(
      structuredClone(demoInventory),
      vi.fn(),
      { kind: 'stream', apiName: streamApiName.toLowerCase() },
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(streamApiName);
  });

  it('opens the duplicate stream its focus key names, not the first with that API name', async () => {
    const inventory = structuredClone(demoInventory);
    const [first, second] = inventory.dataStreams;
    first!.apiName = 'Shared_Stream';
    first!.targetDlo = 'Account_DLO__dll';
    second!.apiName = 'Shared_Stream';
    second!.label = 'Second Shared Stream';
    second!.targetDlo = 'Order_Home__dll';
    renderExplorer(inventory, vi.fn(), { kind: 'stream', apiName: 'Shared_Stream||Order_Home__dll' });

    const dialog = await screen.findByRole('dialog', { name: 'Second Shared Stream' });
    expect(dialog).toBeInTheDocument();
  });

  it('explains a forbidden stream family instead of showing an empty inventory', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.dataStreams = [];
    const capability = inventory.capabilities.find((entry) => entry.family === 'data-streams')!;
    capability.status = 'forbidden';
    capability.message = 'Stream endpoint denied.';

    renderExplorer(inventory);
    expect(await screen.findByText('Access denied to Data Streams')).toBeInTheDocument();
    expect(screen.getAllByText(/Access denied\. Check Data 360 permissions/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('table', { name: 'Data Stream Explorer results' })).not.toBeInTheDocument();
  });

  it('does not link a target DLO that only exists as metadata', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.dataStreams[0]!.targetDlo = 'Missing_DLO__dll';
    const onFocusObject = vi.fn();
    renderExplorer(inventory, onFocusObject);

    const table = await screen.findByRole('table', { name: 'Data Stream Explorer results' });
    expect(within(table).getByText('Referenced by metadata only')).toBeInTheDocument();
    expect(within(table).queryByTitle('Open Missing_DLO__dll')).not.toBeInTheDocument();
  });

  it('does not call a target metadata-only while DLOs are still loading', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.dlos = [];
    inventory.progress = {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'running',
      loaded: 1,
      total: null,
      families: [{
        family: 'dlos',
        status: 'partial',
        loaded: 0,
        total: null,
        pagesFetched: 0,
        hasMore: true,
        error: null,
      }],
      message: 'Loading metadata in small batches.',
    };
    renderExplorer(inventory);

    const table = await screen.findByRole('table', { name: 'Data Stream Explorer results' });
    expect(within(table).queryByText('Referenced by metadata only')).not.toBeInTheDocument();
    expect(within(table).getAllByText('Checking inventory…').length).toBeGreaterThan(0);
  });

  it('says the org returned no streams when filters did not cause the empty list', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.dataStreams = [];
    const capability = inventory.capabilities.find((entry) => entry.family === 'data-streams')!;
    capability.status = 'available';
    capability.itemCount = 0;

    renderExplorer(inventory);
    expect(await screen.findByText('This org returned no data streams.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear search and filters' })).not.toBeInTheDocument();
  });

  it('applies the shared Data Space choice (direct or joined) and persists changes', async () => {
    const inventory = structuredClone(demoInventory);
    const salesStream = inventory.dataStreams.find((stream) => streamDataSpace(inventory, stream) === 'sales_space')!;
    const defaultStream = inventory.dataStreams.find((stream) => streamDataSpace(inventory, stream) === 'default')!;
    saveDataSpacePreference(context.contextId, 'sales_space');
    renderExplorer(inventory);

    const table = await screen.findByRole('table', { name: 'Data Stream Explorer results' });
    expect(screen.getByLabelText('Filter by data space')).toHaveValue('sales_space');
    expect(within(table).getByText(salesStream.apiName)).toBeInTheDocument();
    expect(within(table).queryByText(defaultStream.apiName)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'all' } });
    expect(loadDataSpacePreference(context.contextId)).toBeNull();
    expect(within(table).getByText(defaultStream.apiName)).toBeInTheDocument();
  });
});
