// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs, demoTransformBundles } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { useTransformDetailPrefetch } from '../lib/useTransforms.ts';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { loadDataSpacePreference, saveDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { DataTransformExplorer } from './DataTransformExplorer.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function TransformDetailPrefetchDriver({ inventory }: { inventory: InventorySnapshot }) {
  useTransformDetailPrefetch(context, inventory);
  return null;
}

function renderExplorer(inventory: InventorySnapshot = structuredClone(demoInventory)) {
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
        resumeDiscovery: vi.fn(),
        isResumingDiscovery: false,
        resumeError: '',
      }}>
        <TransformDetailPrefetchDriver inventory={inventory} />
        <DataTransformExplorer context={context} />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
}

describe('Data Transform Explorer detail warming', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('shows Data Transform Details progress beside the transform count while warming', async () => {
    vi.spyOn(api, 'transformBundle').mockReturnValue(new Promise(() => undefined));
    const inventory = structuredClone(demoInventory);
    renderExplorer(inventory);

    await screen.findByRole('table', { name: 'Data Transform Explorer results' });
    expect(screen.getByText(
      new RegExp(`Data Transform Details 0/${inventory.dataTransforms.length} loaded`),
    )).toBeInTheDocument();
  });

  it('explains how a transform works in plain language from its detail tab', async () => {
    vi.spyOn(api, 'transformBundle').mockImplementation(async (_context, id) => demoTransformBundles[id]!);
    renderExplorer();

    const table = await screen.findByRole('table', { name: 'Data Transform Explorer results' });
    const row = within(table).getByText('Enrich_Order_Items__dtm').closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: /Details/ }));

    fireEvent.click(await screen.findByRole('tab', { name: 'How it works' }));

    const steps = await screen.findByRole('region', { name: 'Step-by-step explanation' });
    expect(within(steps).getByText(/Keep only rows where Status__c is 'Completed'/)).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Fields written to OrderItem_DMO__dlm' })).toBeInTheDocument();
  });

  it('says honestly when a transform has no step detail', async () => {
    vi.spyOn(api, 'transformBundle').mockImplementation(async (_context, id) => demoTransformBundles[id]!);
    renderExplorer();

    const table = await screen.findByRole('table', { name: 'Data Transform Explorer results' });
    const row = within(table).getByText('Stream_Click_Events__dtm').closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: /Details/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'How it works' }));

    expect(await screen.findByText('No step-by-step detail')).toBeInTheDocument();
  });

  it('filters transforms by the shared Data Space choice and persists changes', async () => {
    const inventory = structuredClone(demoInventory);
    const salesTransform = inventory.dataTransforms.find((transform) => transform.dataSpace === 'sales_space')!;
    const defaultTransform = inventory.dataTransforms.find((transform) => transform.dataSpace === 'default')!;
    saveDataSpacePreference(context.contextId, 'sales_space');
    renderExplorer(inventory);

    const table = await screen.findByRole('table', { name: 'Data Transform Explorer results' });
    expect(screen.getByLabelText('Filter by data space')).toHaveValue('sales_space');
    expect(within(table).getByText(salesTransform.apiName)).toBeInTheDocument();
    expect(within(table).getAllByText('sales_space').length).toBeGreaterThan(0);
    expect(within(table).queryByText(defaultTransform.apiName)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'all' } });
    expect(loadDataSpacePreference(context.contextId)).toBeNull();
    expect(within(table).getByText(defaultTransform.apiName)).toBeInTheDocument();
  });
});
