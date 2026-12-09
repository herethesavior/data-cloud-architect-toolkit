// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { DataSpaces } from './DataSpaces.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function runningInventory(): InventorySnapshot {
  const inventory = structuredClone(demoInventory);
  return {
    ...inventory,
    dlos: [],
    dmos: [],
    dataStreams: [],
    progress: {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'running',
      loaded: 1,
      total: null,
      families: (['dlos', 'dmos', 'data-streams'] as const).map((family) => ({
        family,
        status: 'partial' as const,
        loaded: 0,
        total: null,
        pagesFetched: 0,
        hasMore: true,
        error: null,
      })),
      message: 'Loading metadata in small batches.',
    },
  };
}

describe('DataSpaces loading joins', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('does not present unloaded families as empty assignments', async () => {
    vi.spyOn(api, 'inventory').mockResolvedValue(runningInventory());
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
          <DataSpaces context={context} onFocusObject={vi.fn()} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    const loadingTexts = await screen.findAllByText(/still loading/i, undefined, { timeout: 5_000 });
    expect(loadingTexts.length).toBeGreaterThan(0);
    expect(screen.queryByText('No objects are assigned to this space.')).not.toBeInTheDocument();
  });
});
