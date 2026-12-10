// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { useTransformDetailPrefetch } from '../lib/useTransforms.ts';
import { createWorkspaceContext } from '../lib/workspace.ts';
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
});
