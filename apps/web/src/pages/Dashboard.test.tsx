// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { api } from '../lib/api.ts';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { Dashboard } from './Dashboard.tsx';

const org = {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
};
const context = createWorkspaceContext('live', org)!;

function disabledInventory(): InventorySnapshot {
  const message = 'Data 360 is not enabled for this user or org. FUNCTIONALITY_NOT_ENABLED.';
  return {
    ...structuredClone(demoInventory),
    org,
    mode: 'live',
    capabilities: demoInventory.capabilities.map((capability) => ({
      ...capability,
      status: 'unsupported' as const,
      message,
    })),
    warnings: demoInventory.capabilities.map((capability) => ({
      family: capability.family,
      code: 'UNSUPPORTED',
      message,
      severity: 'warning' as const,
    })),
  };
}

describe('Dashboard discovery health', () => {
  it('renders quick links and flow chips as real links', async () => {
    vi.spyOn(api, 'inventory').mockResolvedValue(structuredClone(demoInventory));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onNavigate = vi.fn();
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
          <Dashboard context={context} mode="live" onNavigate={onNavigate} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    const quickLink = await screen.findByRole('link', { name: /DLO Explorer/ });
    expect(quickLink).toHaveAttribute('href', '/dlos');
    await userEvent.click(quickLink);
    expect(onNavigate).toHaveBeenCalledWith('dlos');
    // Flow-path chips are navigation too: anchors with hrefs, not buttons.
    expect(screen.getByRole('link', { name: /Data Lake Objects:/ })).toHaveAttribute('href', '/dlos');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('explains an org where Data 360 is disabled without offering a retry', async () => {
    vi.spyOn(api, 'inventory').mockResolvedValue(disabledInventory());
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
          <Dashboard context={context} mode="live" onNavigate={vi.fn()} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    expect((await screen.findAllByText(/Data 360 is not enabled for this user or org/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/Not enabled · 0%/)).toBeInTheDocument();
    expect(screen.queryByText('Inventory loaded with gaps')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument();
    expect(screen.getByText(/no retry is needed/)).toBeInTheDocument();
  });

  it('does not present a running snapshot as complete', async () => {
    const running = {
      ...structuredClone(demoInventory),
      org,
      mode: 'live' as const,
      progress: {
        sessionId: 'session-1',
        generation: 'generation-1',
        state: 'running' as const,
        loaded: 2,
        total: 100,
        families: [],
        message: 'Loading metadata in small batches.',
      },
    };
    vi.spyOn(api, 'inventory').mockResolvedValue(running);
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
          <Dashboard context={context} mode="live" onNavigate={vi.fn()} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: 'Discovery stages' })).toBeInTheDocument();
    // The identity stage may complete (a snapshot proves org access); no
    // discovery stage or health score may claim completion while running.
    const completeBadges = screen.queryAllByText('Complete');
    expect(completeBadges).toHaveLength(1);
    expect(completeBadges[0]!.closest('li')).toHaveTextContent('Verifying org access');
    expect(screen.queryByText(/Complete · 100%/)).not.toBeInTheDocument();
    expect(screen.queryByText('Inventory loaded with gaps')).not.toBeInTheDocument();
    expect(screen.queryByText(/All requested metadata families were retrieved/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/available so far/).length).toBeGreaterThan(0);
  });

  it('orders the inventory path by how data actually flows', async () => {
    vi.spyOn(api, 'inventory').mockResolvedValue(structuredClone(demoInventory));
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
          <Dashboard context={context} mode="live" onNavigate={vi.fn()} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    const path = await screen.findByRole('list', { name: /Inventory path/ });
    const steps = within(path).getAllByRole('listitem').map((item) => item.textContent ?? '');
    expect(steps.map((step) => step.replace(/[0-9,+]+/g, '').trim())).toEqual([
      'Data Spaces',
      'Data Streams',
      'Data Lake Objects',
      'Mappings',
      'Data Model Objects',
      'Data Transforms',
      'Identity',
      'Data Graphs',
      'Data Actions',
      'Action Targets',
      'Insights',
      'Segments',
      'Activations',
      'Targets',
    ]);
  });

  it('opens explorers from inventory path steps instead of a duplicate metrics grid', async () => {
    vi.spyOn(api, 'inventory').mockResolvedValue(structuredClone(demoInventory));
    const onNavigate = vi.fn();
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
          <Dashboard context={context} mode="live" onNavigate={onNavigate} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('link', { name: 'Data Lake Objects: 9' })).toBeInTheDocument();
    expect(screen.queryByText('Inventory at a glance')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('link', { name: 'Data Lake Objects: 9' }));
    expect(onNavigate).toHaveBeenCalledWith('dlos');

    const segments = screen.getByRole('link', { name: 'Segments: 3' });
    expect(segments).toHaveAttribute('href', expect.stringContaining('tab=segments'));
    await userEvent.click(segments);
    expect(onNavigate).toHaveBeenCalledWith('audiences');
    expect(window.location.search).toContain('tab=segments');
  });

  it('shows snapshot facts beside the hero intro', async () => {
    vi.spyOn(api, 'inventory').mockResolvedValue(structuredClone(demoInventory));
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
          <Dashboard context={context} mode="live" onNavigate={vi.fn()} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Snapshot')).toBeInTheDocument();
    expect(screen.getByText('API version')).toBeInTheDocument();
    expect(screen.getByText('v65.0')).toBeInTheDocument();
    expect(screen.getByText('14 of 14 available')).toBeInTheDocument();
  });

  it('shows an org-check skeleton instead of the idle no-org state while discovery is running', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <InventoryActionsProvider value={{
          context: null,
          mode: 'live',
          orgList: { status: 'checking' },
          onGoToOrgs: vi.fn(),
          onToggleMode: vi.fn(),
          isTogglingMode: false,
          refreshInventory: vi.fn(),
          cancelRefresh: vi.fn(),
          isRefreshingInventory: false,
          refreshError: '',
        }}>
          <Dashboard context={null} mode="live" onNavigate={vi.fn()} />
        </InventoryActionsProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Checking for Salesforce orgs...');
    expect(screen.queryByRole('button', { name: 'Use demo mode' })).not.toBeInTheDocument();
    expect(screen.queryByText('Choose an authenticated Salesforce org')).not.toBeInTheDocument();
  });
});
