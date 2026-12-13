// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { RESOURCE_FAMILIES } from '@dcat/core';
import type { DiscoveryProgress, InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api, ApiError } from '../lib/api.ts';
import { InventoryBoundary } from './InventoryBoundary.tsx';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import type { InventoryActions } from '../lib/inventoryActions.tsx';
import { refreshScopeForPage } from '../lib/refreshScope.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { useTransformDetailPrefetch } from '../lib/useTransforms.ts';
import { DloExplorer, DmoExplorer } from './ObjectExplorer.tsx';

const org = {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
};
const context = createWorkspaceContext('live', org)!;

function progressFor(state: DiscoveryProgress['state']): DiscoveryProgress {
  return {
    sessionId: 'session-1',
    generation: 'generation-1',
    state,
    loaded: 2,
    total: 100,
    families: RESOURCE_FAMILIES.map((family) => ({
      family,
      status: family === 'dlos'
        ? state === 'complete' ? 'complete' : state === 'failed' ? 'failed' : 'partial'
        : 'complete',
      loaded: family === 'dlos' ? 2 : 0,
      total: family === 'dlos' ? 100 : 0,
      pagesFetched: 1,
      hasMore: family === 'dlos' && state === 'running',
      error: family === 'dlos' && state === 'failed' ? 'A page failed after three attempts.' : null,
    })),
    message: state === 'failed' ? 'Some families stopped after a page failure.' : 'Loading metadata in small batches.',
  };
}

function snapshotFor(state: DiscoveryProgress['state']): InventorySnapshot {
  const inventory = structuredClone(demoInventory);
  return {
    ...inventory,
    org,
    mode: 'live',
    dlos: inventory.dlos.slice(0, 2),
    capabilities: inventory.capabilities.map((capability) => capability.family === 'dlos'
      ? { ...capability, status: 'partial', itemCount: 2 }
      : capability),
    progress: progressFor(state),
  };
}

function snapshotWithRelationshipActivity(): InventorySnapshot {
  const snapshot = snapshotFor('running');
  const progress = snapshot.progress!;
  return {
    ...snapshot,
    generatedAt: '2026-01-01T00:00:00.000Z',
    progress: {
      ...progress,
      loaded: progress.loaded + 3,
      families: progress.families.map((family) => family.family === 'dmos'
        ? {
          ...family,
          loaded: 3,
          total: null,
          hasMore: true,
          activity: {
            phase: 'relationship-lookups',
            completed: 120,
            pending: 180,
            failed: 0,
            total: 300,
            startedAt: '2026-01-01T00:05:40.000Z',
          },
        }
        : family),
    },
  };
}

function snapshotWithExhaustedTotal(): InventorySnapshot {
  const snapshot = snapshotFor('running');
  const progress = snapshot.progress!;
  return {
    ...snapshot,
    progress: {
      ...progress,
      total: 2,
      families: progress.families.map((family) => family.family === 'dlos'
        ? { ...family, total: 2 }
        : family),
    },
  };
}

function snapshotWithExpectedTotal(): InventorySnapshot {
  const snapshot = snapshotFor('running');
  return {
    ...snapshot,
    progress: {
      ...snapshot.progress!,
      total: null,
      families: snapshot.progress!.families.map((family) => family.family === 'dlos'
        ? { ...family, total: null, expectedTotal: 100, expectedTotalSource: 'preflight' }
        : family),
    },
  };
}

function TransformDetailPrefetchDriver({ inventory }: { inventory: InventorySnapshot }) {
  useTransformDetailPrefetch(context, inventory);
  return null;
}

function renderExplorer(
  snapshot: InventorySnapshot,
  resumeDiscovery = vi.fn(),
  seedCache = false,
  actionOverrides: Partial<InventoryActions> = {},
  onFocusObject = vi.fn(),
  focusObject: FocusObject | null = null,
  onFocusHandled = vi.fn(),
  extra: React.ReactNode = null,
  kind: 'dlo' | 'dmo' = 'dlo',
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (seedCache) queryClient.setQueryData(['inventory', context.contextId], snapshot);
  vi.spyOn(api, 'inventory').mockResolvedValue(snapshot);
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
        resumeDiscovery,
        isResumingDiscovery: false,
        ...actionOverrides,
      }}>
        {extra}
        {kind === 'dlo'
          ? <DloExplorer context={context} onFocusObject={onFocusObject} focusObject={focusObject} onFocusHandled={onFocusHandled} />
          : <DmoExplorer context={context} onFocusObject={onFocusObject} focusObject={focusObject} onFocusHandled={onFocusHandled} />}
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
  return resumeDiscovery;
}

describe('InventoryBoundary progressive state', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows exact progress while keeping already-loaded rows visible', async () => {
    renderExplorer(snapshotFor('running'));

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).toHaveTextContent('2 of 100 records loaded');
    expect(screen.getByTestId('inventory-progress-dlos')).toHaveTextContent('2/100');
    expect(screen.getAllByText('Account_DLO__dll').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('inventory-refresh-skeleton')).not.toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: /inventory.*loading/i }).length).toBeGreaterThan(0);
  });

  it('does not present a partial Fields count as settled while objects load', async () => {
    renderExplorer(snapshotFor('running'));

    await screen.findByTestId('inventory-progress');
    const summary = await screen.findByTestId('inventory-summary');
    expect(within(summary).getByText('Fields', { exact: true }).parentElement?.textContent).toContain('—');
  });

  it('shows Data Transform Details warming beside the loading families', async () => {
    const snapshot = snapshotFor('running');
    vi.spyOn(api, 'transformBundle').mockReturnValue(new Promise(() => undefined));
    renderExplorer(
      snapshot,
      vi.fn(),
      true,
      {},
      vi.fn(),
      null,
      vi.fn(),
      <TransformDetailPrefetchDriver inventory={snapshot} />,
    );

    const details = await screen.findByTestId('inventory-progress-transform-details');
    expect(details).toHaveTextContent('Data Transform Details');
    expect(details).toHaveTextContent(`0/${snapshot.dataTransforms.length} loaded`);
    expect(details).toHaveTextContent('loading');
  });

  it('keeps still-warming transform details visible on the finished line', async () => {
    const snapshot = snapshotFor('complete');
    vi.spyOn(api, 'transformBundle').mockReturnValue(new Promise(() => undefined));
    renderExplorer(
      snapshot,
      vi.fn(),
      true,
      {},
      vi.fn(),
      null,
      vi.fn(),
      <TransformDetailPrefetchDriver inventory={snapshot} />,
    );

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).toHaveTextContent('Inventory complete');
    await waitFor(() => expect(banner).toHaveTextContent(
      `Data Transform Details 0/${snapshot.dataTransforms.length} loaded, still loading`,
    ));
  });

  it('offers to clear search and filters when nothing matches', async () => {
    renderExplorer(snapshotFor('complete'));
    const search = await screen.findByRole('searchbox', { name: 'Search DLO Explorer' });

    await userEvent.type(search, 'no-such-object-anywhere');
    expect(screen.queryByText('Account_DLO__dll')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }));

    expect(search).toHaveValue('');
    expect(screen.getAllByText('Account_DLO__dll').length).toBeGreaterThan(0);
  });

  it('does not offer to clear filters when the org simply has no objects', async () => {
    const snapshot = snapshotFor('complete');
    snapshot.dlos = [];
    snapshot.capabilities = snapshot.capabilities.map((capability) => capability.family === 'dlos'
      ? { ...capability, status: 'available' as const, itemCount: 0 }
      : capability);
    renderExplorer(snapshot);

    expect(await screen.findByText('No objects found')).toBeInTheDocument();
    expect(screen.getByText('This org returned no DLOs for this family.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear search and filters' })).not.toBeInTheDocument();
  });

  it('summarises the current result and jumps from a connection to its tab', async () => {
    renderExplorer(snapshotFor('complete'));
    const summary = await screen.findByTestId('inventory-summary');
    const stat = (label: string) => within(summary).getByText(label).nextElementSibling?.textContent;
    expect(stat('Objects')).toBe('2');
    expect(stat('Mapped')).toMatch(/of 2$/);

    await userEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]!);
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('button', { name: /^Mappings/ }));

    expect(within(drawer).getByRole('tab', { name: /Mappings/ })).toHaveAttribute('aria-selected', 'true');

    // Reopening the same object must start from Overview again.
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]!);
    expect(within(await screen.findByRole('dialog')).getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows only the tabs that can hold data for the object kind', async () => {
    renderExplorer(snapshotFor('complete'));
    await userEvent.click((await screen.findAllByRole('button', { name: 'Details' }))[0]!);
    const dloDrawer = await screen.findByRole('dialog');
    expect(within(dloDrawer).getByRole('tab', { name: /Streams/ })).toBeInTheDocument();
    expect(within(dloDrawer).queryByRole('tab', { name: /Relationships/ })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');

    cleanup();
    renderExplorer(snapshotFor('complete'), vi.fn(), false, {}, vi.fn(), null, vi.fn(), null, 'dmo');
    await userEvent.click((await screen.findAllByRole('button', { name: 'Details' }))[0]!);
    const dmoDrawer = await screen.findByRole('dialog');
    expect(within(dmoDrawer).getByRole('tab', { name: /Relationships/ })).toBeInTheDocument();
    expect(within(dmoDrawer).queryByRole('tab', { name: /Streams/ })).not.toBeInTheDocument();
  });

  it('keeps the closing drawer content visible during its exit animation', async () => {
    renderExplorer(snapshotFor('complete'));
    await userEvent.click((await screen.findAllByRole('button', { name: 'Details' }))[0]!);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Account_DLO__dll')).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');

    // The exit animation runs ~150ms; the panel must not go blank inside it.
    expect(within(screen.getByRole('dialog')).getByText('Account_DLO__dll')).toBeInTheDocument();
  });

  it('opens a connected object from the drawer', async () => {
    const onFocusObject = vi.fn();
    renderExplorer(snapshotFor('complete'), vi.fn(), false, {}, onFocusObject);
    await screen.findAllByRole('button', { name: 'Details' });
    await userEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]!);
    const drawer = await screen.findByRole('dialog');
    await userEvent.click(within(drawer).getByRole('tab', { name: /Mappings/ }));

    const linkedObject = within(drawer).getAllByTitle(/^Open /)[0]!;
    // A real link, so modified clicks and copy-link work like any other link.
    expect(linkedObject).toHaveAttribute('href', expect.stringContaining('focus='));
    await userEvent.click(linkedObject);

    expect(onFocusObject).toHaveBeenCalledWith(expect.objectContaining({ kind: 'dlo' }));
  });

  it('focuses an object even when the requested name uses different casing', async () => {
    renderExplorer(
      snapshotFor('complete'),
      vi.fn(),
      false,
      {},
      vi.fn(),
      { kind: 'dlo', apiName: 'ACCOUNT_DLO__DLL' },
    );

    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getAllByText(/Account_DLO__dll/).length).toBeGreaterThan(0);
  });

  it('explains a settled snapshot that does not contain the linked object', async () => {
    const onFocusHandled = vi.fn();
    renderExplorer(
      snapshotFor('complete'),
      vi.fn(),
      false,
      {},
      vi.fn(),
      { kind: 'dlo', apiName: 'Missing_DLO__dll' },
      onFocusHandled,
    );

    expect(await screen.findByText(/isn't in the current snapshot/)).toBeInTheDocument();
    expect(onFocusHandled).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('explains a static DMO count with its active lookup phase and elapsed time', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:10:00.000Z'));
    renderExplorer(snapshotWithRelationshipActivity());

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).toHaveTextContent('Checking DMO relationships — 120/300 lookups · 4m 20s elapsed');
    expect(screen.getByTestId('inventory-progress-dmos')).toHaveTextContent('3 loaded');
    const freshness = await screen.findByTestId('inventory-freshness');
    expect(freshness).toHaveTextContent('Last batch');
    expect(screen.queryByLabelText(/Cached snapshot/)).not.toBeInTheDocument();
  });

  it('does not describe a stopped session as actively checking lookups', async () => {
    const snapshot = snapshotWithRelationshipActivity();
    snapshot.progress = { ...snapshot.progress!, state: 'partial' };
    renderExplorer(snapshot);

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).not.toHaveTextContent('Checking DMO relationships');
    expect(banner).not.toHaveTextContent('Loading inventory in batches');
    expect(screen.queryByRole('img', { name: /inventory.*loading/i })).not.toBeInTheDocument();
  });

  it('uses the authoritative expected count instead of an unknown envelope total', async () => {
    renderExplorer(snapshotWithExpectedTotal());

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).toHaveTextContent('2 of 100 records loaded');
    expect(screen.getByTestId('inventory-progress-dlos')).toHaveTextContent('2/100');
  });

  it('keeps rows visible and spins the shared indicator during a manual refresh', async () => {
    renderExplorer(snapshotFor('running'), vi.fn(), true, { isRefreshingInventory: true });

    expect(await screen.findByTestId('inventory-freshness')).toBeInTheDocument();
    expect(screen.getAllByText('Account_DLO__dll').length).toBeGreaterThan(0);
    expect(screen.getByRole('img', { name: 'Inventory loading' })).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-refresh-skeleton')).not.toBeInTheDocument();
  });

  it('explains which families the page-level refresh updates', async () => {
    renderExplorer(snapshotFor('complete'), vi.fn(), true, { refreshScope: refreshScopeForPage('dlos') });

    const button = await screen.findByRole('button', { name: 'Refresh inventory' });
    const scopeLabel = refreshScopeForPage('dlos').label;
    expect(button).toHaveAttribute('title', expect.stringContaining(scopeLabel));
    expect(button.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(button.getAttribute('aria-describedby')!))
      .toHaveTextContent(`Refresh updates ${scopeLabel}.`);
  });

  it('names the refreshed families in the first-load refresh skeleton', () => {
    const query = {
      data: undefined,
      isPending: false,
      isFetching: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as UseQueryResult<InventorySnapshot, Error>;

    render(
      <InventoryActionsProvider value={{
        context,
        mode: 'live',
        orgList: { status: 'idle' },
        onGoToOrgs: vi.fn(),
        onToggleMode: vi.fn(),
        isTogglingMode: false,
        refreshInventory: vi.fn(),
        refreshScope: refreshScopeForPage('data-streams'),
        cancelRefresh: vi.fn(),
        isRefreshingInventory: true,
        refreshError: '',
      }}>
        <InventoryBoundary query={query} context={context}>
          {() => <div>Loaded rows</div>}
        </InventoryBoundary>
      </InventoryActionsProvider>,
    );

    expect(screen.getByTestId('inventory-refresh-skeleton'))
      .toHaveTextContent('Updating data streams, DLOs, and mappings...');
  });

  it('does not show an exhausted page total as complete while discovery continues', async () => {
    renderExplorer(snapshotWithExhaustedTotal());

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).toHaveTextContent('2 records loaded so far');
    expect(banner).not.toHaveTextContent('2 of 2 records loaded');
    expect(screen.getByTestId('inventory-progress-dlos')).toHaveTextContent('2 loaded');
    expect(screen.getByTestId('inventory-progress-dlos')).not.toHaveTextContent('2/2');
  });

  it('offers resume on a failed family without hiding earlier rows', async () => {
    const resumeDiscovery = renderExplorer(snapshotFor('failed'));

    expect(await screen.findByTestId('inventory-progress')).toHaveTextContent('Some inventory families stopped loading');
    expect(screen.getAllByText('Account_DLO__dll').length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: /Resume loading/ }));
    expect(resumeDiscovery).toHaveBeenCalledTimes(1);
  });

  it('offers resume when a complete snapshot was stopped by a deadline', async () => {
    const snapshot = snapshotFor('complete');
    snapshot.warnings = [{
      family: 'dlos',
      code: 'DISCOVERY_DEADLINE',
      message: 'Discovery stopped after 480 second(s); earlier results were kept.',
      severity: 'warning',
    }];
    const resumeDiscovery = renderExplorer(snapshot);

    expect(await screen.findByTestId('inventory-progress')).toHaveTextContent('Some inventory families stopped loading');
    expect(screen.getAllByText('Account_DLO__dll').length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: /Resume loading/ }));
    expect(resumeDiscovery).toHaveBeenCalledTimes(1);
  });

  it('does not badge objects as unmapped while mappings are still loading', async () => {
    const snapshot = snapshotFor('running');
    snapshot.mappings = [];
    snapshot.progress = {
      ...snapshot.progress!,
      families: snapshot.progress!.families.map((family) =>
        family.family === 'mappings' ? { ...family, status: 'partial' as const, hasMore: true } : family),
    };
    renderExplorer(snapshot);

    await screen.findByTestId('inventory-progress');
    expect(screen.queryByText('No mapping found')).not.toBeInTheDocument();
  });

  it('does not present a running optional-family tail as complete', async () => {
    const snapshot = snapshotFor('running');
    snapshot.progress = {
      ...snapshot.progress!,
      families: snapshot.progress!.families.map((family) => {
        if (family.family === 'dlos') return { ...family, status: 'complete' as const, hasMore: false };
        if (family.family === 'segments') return { ...family, status: 'partial' as const, hasMore: true };
        return family;
      }),
    };
    renderExplorer(snapshot);

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).toHaveTextContent('Loading inventory in batches');
    expect(banner).not.toHaveTextContent('Inventory complete');
    expect(banner).not.toHaveTextContent('Inventory loaded with gaps');
    expect(screen.queryByText('Inventory loaded with gaps')).not.toBeInTheDocument();
  });

  it('does not present a settled partial snapshot as loading or complete', async () => {
    const snapshot = snapshotFor('partial');
    snapshot.progress = {
      ...snapshot.progress!,
      families: snapshot.progress!.families.map((family) => ({
        ...family,
        status: 'complete',
        hasMore: false,
      })),
    };
    renderExplorer(snapshot);

    const banner = await screen.findByTestId('inventory-progress');
    expect(banner).toHaveTextContent('Inventory loaded with gaps');
    expect(banner).not.toHaveTextContent('Loading inventory in batches');
    expect(banner).not.toHaveTextContent('Inventory complete');
  });

  it('renders a persisted snapshot immediately and marks an old live snapshot stale', () => {
    renderExplorer(snapshotFor('complete'), vi.fn(), true);

    expect(screen.getByTestId('inventory-freshness')).toHaveTextContent(/^Updated /);
    expect(screen.getByLabelText(/Cached snapshot older than 15 minutes/)).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-refresh-skeleton')).not.toBeInTheDocument();
    expect(api.inventory).not.toHaveBeenCalled();
  });

  it('ages the freshness chip while the page sits idle', () => {
    const snapshot = snapshotFor('complete');
    snapshot.generatedAt = new Date(Date.now() - 14 * 60_000).toISOString();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      renderExplorer(snapshot, vi.fn(), true);
      expect(screen.getByTestId('inventory-freshness')).toHaveTextContent('14 min ago');
      expect(screen.queryByLabelText(/Cached snapshot older than 15 minutes/)).not.toBeInTheDocument();

      // No rerender happens on an idle settled page; the chip itself must
      // tick so the stale dot appears when the snapshot crosses 15 minutes.
      act(() => { vi.advanceTimersByTime(2 * 60_000); });
      expect(screen.getByTestId('inventory-freshness')).toHaveTextContent('16 min ago');
      expect(screen.getByLabelText(/Cached snapshot older than 15 minutes/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps focus in the page when a banner retry unmounts itself', async () => {
    const resumeDiscovery = vi.fn();
    const error = new ApiError('RELAY_TIMEOUT', 'The bridge did not answer in time.');
    const query = {
      data: snapshotFor('running'),
      isPending: false,
      isFetching: false,
      isError: true,
      error,
      refetch: vi.fn(),
    } as unknown as UseQueryResult<InventorySnapshot, Error>;
    render(
      <main id="main-content" tabIndex={-1}>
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
          resumeDiscovery,
          isResumingDiscovery: false,
        }}>
          <InventoryBoundary query={query} context={context}>
            {() => <div>Loaded rows</div>}
          </InventoryBoundary>
        </InventoryActionsProvider>
      </main>,
    );

    const retry = screen.getByRole('button', { name: 'Resume loading' });
    retry.focus();
    await userEvent.click(retry);

    expect(resumeDiscovery).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('surfaces a failed resume with a retry action', async () => {
    const resumeDiscovery = vi.fn();
    renderExplorer(snapshotFor('failed'), resumeDiscovery, true, {
      resumeError: 'The local bridge is offline.',
    });

    const alert = screen.getAllByRole('alert').find((element) => element.textContent?.includes('Resume failed:'));
    expect(alert).toHaveTextContent('Resume failed: The local bridge is offline.');
    await userEvent.click(within(alert!).getByRole('button', { name: 'Retry' }));
    expect(resumeDiscovery).toHaveBeenCalledTimes(1);
  });

  it('resumes a timed-out partial load and clears the stale error banner', async () => {
    const refetch = vi.fn();
    const resumeDiscovery = vi.fn();
    const error = new ApiError('RELAY_TIMEOUT', 'The bridge did not answer in time.');
    const query = {
      data: snapshotFor('running'),
      isPending: false,
      isFetching: false,
      isError: true,
      error,
      refetch,
    } as unknown as UseQueryResult<InventorySnapshot, Error>;
    const boundary = (isResumingDiscovery: boolean) => (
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
        resumeDiscovery,
        isResumingDiscovery,
      }}>
        <InventoryBoundary query={query} context={context}>
          {() => <div>Loaded rows</div>}
        </InventoryBoundary>
      </InventoryActionsProvider>
    );

    const view = render(boundary(false));

    expect(screen.getByRole('alert')).toHaveTextContent("Loading stopped: The connection didn't respond in time.");
    expect(screen.queryByRole('img', { name: 'Inventory loading' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Inventory still loading' })).not.toBeInTheDocument();
    expect(screen.getByText('Loaded rows')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Resume loading' }));
    expect(resumeDiscovery).toHaveBeenCalledTimes(1);
    expect(refetch).not.toHaveBeenCalled();

    view.rerender(boundary(true));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Inventory still loading' })).toBeInTheDocument();
  });

  it('renders the no-inventory full-page state as an h1', () => {
    const query = {
      data: null,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as UseQueryResult<InventorySnapshot, Error>;

    render(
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
        <InventoryBoundary query={query} context={context}>
          {() => <div>Loaded rows</div>}
        </InventoryBoundary>
      </InventoryActionsProvider>,
    );

    expect(screen.getByRole('heading', { name: 'No inventory available', level: 1 })).toBeInTheDocument();
  });

  it('clears a first-load timeout screen as soon as resume starts', async () => {
    const refetch = vi.fn();
    const resumeDiscovery = vi.fn();
    const query = {
      data: null,
      isPending: false,
      isFetching: false,
      isError: true,
      error: new ApiError('RELAY_TIMEOUT', 'The bridge did not answer in time.'),
      refetch,
    } as unknown as UseQueryResult<InventorySnapshot, Error>;
    const boundary = (isResumingDiscovery: boolean) => (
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
        resumeDiscovery,
        isResumingDiscovery,
      }}>
        <InventoryBoundary query={query} context={context}>
          {() => <div>Loaded rows</div>}
        </InventoryBoundary>
      </InventoryActionsProvider>
    );

    const view = render(boundary(false));

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load the inventory");
    // Full-page replacement: this title is the page's one h1.
    expect(screen.getByRole('heading', { name: "Couldn't load the inventory", level: 1 })).toBeInTheDocument();
    expect(alert).toHaveTextContent("The connection didn't respond in time.");
    await userEvent.click(within(alert).getByRole('button', { name: 'Resume loading' }));
    expect(resumeDiscovery).toHaveBeenCalledTimes(1);
    expect(refetch).not.toHaveBeenCalled();

    view.rerender(boundary(true));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Discovering your Data 360 inventory')).toBeInTheDocument();
  });

  it('offers a working continue action for an oversized partial load', async () => {
    const refetch = vi.fn();
    const continueInventory = vi.fn();
    const query = {
      data: snapshotFor('running'),
      isPending: false,
      isFetching: false,
      isError: true,
      error: new ApiError('RESPONSE_TOO_LARGE', 'The bridge result is too large to relay.'),
      refetch,
    } as unknown as UseQueryResult<InventorySnapshot, Error>;

    render(
      <InventoryActionsProvider value={{
        context,
        mode: 'live',
        orgList: { status: 'idle' },
        onGoToOrgs: vi.fn(),
        onToggleMode: vi.fn(),
        isTogglingMode: false,
        refreshInventory: vi.fn(),
        continueInventory,
        cancelRefresh: vi.fn(),
        isRefreshingInventory: false,
        refreshError: '',
      }}>
        <InventoryBoundary query={query} context={context}>
          {() => <div>Loaded rows</div>}
        </InventoryBoundary>
      </InventoryActionsProvider>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Loading stopped: That metadata is too large to display in one view.');
    const button = within(alert).getByRole('button', { name: 'Continue loading' });
    expect(button).not.toBeDisabled();
    await userEvent.click(button);
    expect(continueInventory).toHaveBeenCalledTimes(1);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('shows refresh progress instead of the unchanged error after Continue with no snapshot', async () => {
    const continueInventory = vi.fn();
    const query = {
      data: null,
      isPending: false,
      isFetching: false,
      isError: true,
      error: new ApiError('RESPONSE_TOO_LARGE', 'The bridge result is too large to relay.'),
      refetch: vi.fn(),
    } as unknown as UseQueryResult<InventorySnapshot, Error>;
    const boundary = (isRefreshingInventory: boolean) => (
      <InventoryActionsProvider value={{
        context,
        mode: 'live',
        orgList: { status: 'idle' },
        onGoToOrgs: vi.fn(),
        onToggleMode: vi.fn(),
        isTogglingMode: false,
        refreshInventory: vi.fn(),
        continueInventory,
        cancelRefresh: vi.fn(),
        isRefreshingInventory,
        refreshError: '',
      }}>
        <InventoryBoundary query={query} context={context}>
          {() => <div>Loaded rows</div>}
        </InventoryBoundary>
      </InventoryActionsProvider>
    );

    const view = render(boundary(false));
    await userEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Continue loading' }));
    expect(continueInventory).toHaveBeenCalledTimes(1);

    view.rerender(boundary(true));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('inventory-refresh-skeleton')).toBeInTheDocument();
  });
});
