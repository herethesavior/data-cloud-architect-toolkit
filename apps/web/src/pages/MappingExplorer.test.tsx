// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RESOURCE_FAMILIES } from '@dcat/core';
import type { DiscoveryProgress, InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { createWorkspaceContext } from '../lib/workspace.ts';
import {
  loadDataSpacePreference,
  mappingDataSpace,
  saveDataSpacePreference,
  spaceByObjectApiName,
} from '../lib/dataSpaceFilter.ts';
import { MappingExplorer } from './MappingExplorer.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function renderExplorer(
  focusObject: { kind: 'mapping'; apiName: string },
  onFocusHandled = vi.fn(),
  inventory: InventorySnapshot = structuredClone(demoInventory),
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
        <MappingExplorer
          context={context}
          focusObject={focusObject}
          onFocusHandled={onFocusHandled}
          onFocusObject={vi.fn()}
        />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
  return { onFocusHandled, queryClient };
}

function runningMappingsProgress(): DiscoveryProgress {
  return {
    sessionId: 'session-1',
    generation: 'generation-1',
    state: 'running',
    loaded: 0,
    total: null,
    families: RESOURCE_FAMILIES.map((family) => ({
      family,
      status: family === 'mappings' ? 'running' as const : 'complete' as const,
      loaded: 0,
      total: family === 'mappings' ? null : 0,
      pagesFetched: family === 'mappings' ? 0 : 1,
      hasMore: family === 'mappings',
      error: null,
    })),
    message: 'Loading metadata in small batches.',
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('MappingExplorer', () => {
  it('opens and expands the mapping named by a cross-family link', async () => {
    const { onFocusHandled } = renderExplorer({ kind: 'mapping', apiName: 'Account_MAP__dlm' });

    expect(await screen.findByText('Opened from link')).toBeInTheDocument();
    await waitFor(() => expect(onFocusHandled).toHaveBeenCalled());

    const focused = document.querySelector('[data-focused="true"]');
    if (!focused) throw new Error('Focused mapping card not found');
    const summary = within(focused as HTMLElement).getByText(/field mappings$/i);
    const details = summary.closest('details');
    expect(details).toHaveAttribute('open');
    expect(details).toHaveTextContent('Source field');
  });

  it('keeps a deep link pending while mappings are still loading, then opens it', async () => {
    const pending = structuredClone(demoInventory);
    pending.mappings = [];
    pending.progress = runningMappingsProgress();
    const { onFocusHandled, queryClient } = renderExplorer(
      { kind: 'mapping', apiName: 'Account_MAP__dlm' },
      vi.fn(),
      pending,
    );

    expect(await screen.findByText('Mappings are still loading')).toBeInTheDocument();
    expect(onFocusHandled).not.toHaveBeenCalled();
    expect(screen.queryByText(/isn't in the current snapshot/)).not.toBeInTheDocument();

    act(() => {
      queryClient.setQueryData(['inventory', context.contextId], structuredClone(demoInventory));
    });

    expect(await screen.findByText('Opened from link')).toBeInTheDocument();
    await waitFor(() => expect(onFocusHandled).toHaveBeenCalled());
  });

  it('explains a settled snapshot that does not contain the linked mapping', async () => {
    const { onFocusHandled } = renderExplorer({ kind: 'mapping', apiName: 'Missing_MAP__dlm' });

    expect(await screen.findByText(/isn't in the current snapshot/)).toBeInTheDocument();
    await waitFor(() => expect(onFocusHandled).toHaveBeenCalled());
  });

  it('filters mappings by their derived Data Space and persists the shared choice', async () => {
    const inventory = structuredClone(demoInventory);
    const dmoSpaces = spaceByObjectApiName(inventory.dmos);
    const dloSpaces = spaceByObjectApiName(inventory.dlos);
    const spaceOf = (mapping: (typeof inventory.mappings)[number]) => mappingDataSpace(mapping, dmoSpaces, dloSpaces);
    const salesMapping = inventory.mappings.find((mapping) => spaceOf(mapping) === 'sales_space')!;
    const defaultMapping = inventory.mappings.find((mapping) => spaceOf(mapping) === 'default')!;
    const salesCount = inventory.mappings.filter((mapping) => spaceOf(mapping) === 'sales_space').length;
    saveDataSpacePreference(context.contextId, 'sales_space');
    renderExplorer({ kind: 'mapping', apiName: 'Missing_MAP__dlm' }, vi.fn(), inventory);

    const select = await screen.findByLabelText('Filter by data space');
    expect(select).toHaveValue('sales_space');
    expect(screen.getByText(`${salesCount} of ${inventory.mappings.length} mappings`)).toBeInTheDocument();
    expect(screen.getByText(salesMapping.apiName!)).toBeInTheDocument();
    expect(screen.queryByText(defaultMapping.apiName!)).not.toBeInTheDocument();
    expect(screen.getAllByText('sales_space').length).toBeGreaterThan(0);

    fireEvent.change(select, { target: { value: 'all' } });
    expect(loadDataSpacePreference(context.contextId)).toBeNull();
    expect(screen.getByText(defaultMapping.apiName!)).toBeInTheDocument();
  });
});
