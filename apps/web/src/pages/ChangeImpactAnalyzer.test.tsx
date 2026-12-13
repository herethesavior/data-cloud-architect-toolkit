// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { loadDataSpacePreference, saveDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { ChangeImpactAnalyzer } from './ChangeImpactAnalyzer.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function renderAnalyzer(
  inventory: InventorySnapshot = structuredClone(demoInventory),
  onNavigate = vi.fn(),
  onFocusObject = vi.fn(),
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
        <ChangeImpactAnalyzer context={context} onNavigate={onNavigate} onFocusObject={onFocusObject} />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
  return { onNavigate, onFocusObject };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, '', '/change-impact');
});

describe('ChangeImpactAnalyzer', () => {
  it('does not blame an empty search when the snapshot has no targets', async () => {
    const empty = structuredClone(demoInventory);
    for (const key of ['dataSpaces', 'dlos', 'dmos', 'dataStreams', 'mappings', 'dataTransforms', 'relationships'] as const) {
      empty[key] = [];
    }
    renderAnalyzer(empty);
    expect(await screen.findByText('No targets are available in this snapshot.')).toBeInTheDocument();
    expect(screen.queryByText(/No targets match “”/)).not.toBeInTheDocument();
  });

  it('does not present a still-loading empty target list as final', async () => {
    const running = structuredClone(demoInventory);
    for (const key of ['dataSpaces', 'dlos', 'dmos', 'dataStreams', 'mappings', 'dataTransforms', 'relationships'] as const) {
      running[key] = [];
    }
    running.progress = {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'running',
      loaded: 0,
      total: null,
      families: [],
      message: 'Loading metadata in small batches.',
    };
    renderAnalyzer(running);
    expect(await screen.findByText(/No targets are available yet/)).toBeInTheDocument();
    expect(screen.queryByText(/No targets match “”/)).not.toBeInTheDocument();
  });

  it('qualifies the target count while the snapshot is still loading', async () => {
    const running = structuredClone(demoInventory);
    running.progress = {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'running',
      loaded: 4,
      total: null,
      families: [{
        family: 'dmos',
        status: 'not-started',
        loaded: 0,
        total: null,
        pagesFetched: 0,
        hasMore: true,
        error: null,
      }],
      message: 'Loading metadata in small batches.',
    };
    renderAnalyzer(running);

    // DLO targets exist, but DMO targets have not arrived: the count is a
    // running total, not the final number of selectable targets.
    expect(await screen.findByText(/selectable targets so far/)).toBeInTheDocument();
    expect(screen.queryByText(/^\d+ selectable targets$/)).not.toBeInTheDocument();
  });

  it('prompts for a target and shows grounded results for a selected object', async () => {
    renderAnalyzer();
    expect(await screen.findByRole('heading', { name: 'Change Impact Analyzer' })).toBeInTheDocument();
    expect(screen.getByText(/Select a Data Lake Object \(DLO\), Data Model Object \(DMO\), field, or relationship and see its upstream and downstream dependencies/i)).toBeInTheDocument();
    expect(screen.getByText(/What could be affected if I change this field/i)).toBeInTheDocument();

    const targetList = screen.getByLabelText('Impact targets');
    const accountButton = within(targetList).getAllByRole('button').find((button) =>
      within(button).queryByText('Account_DLO__dll') && !within(button).queryByText('Account_DLO__dll.Name'),
    );
    if (!accountButton) throw new Error('Account DLO target button not found');
    fireEvent.click(accountButton);

    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    // At direct depth the total stat is labelled by what it counts; it
    // only becomes "All reviewed paths" in all-paths mode (asserted in
    // the deep-linked field test below).
    expect(screen.getByText('Items reviewed')).toBeInTheDocument();
    expect(screen.getByText('Downstream / Upstream')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Downstream' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '1 hop' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('link', { name: /Open in Data Lineage Explorer/i }).length).toBeGreaterThan(0);
    expect(screen.getByText(/computed from the current inventory snapshot in this browser/i)).toBeInTheDocument();
  });

  it('links each result to the exact item behind it', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct');
    const { onFocusObject } = renderAnalyzer();

    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    const focusLink = screen.getAllByRole('link', { name: /Open in/i })
      .find((link) => link.getAttribute('href')?.includes('focus='));
    if (!focusLink) throw new Error('Item-level cross-link not found');
    expect(focusLink.getAttribute('href')).toMatch(/^\/[a-z-]+\?focus=[a-z-]+%3A/);

    fireEvent.click(focusLink);
    expect(onFocusObject).toHaveBeenCalledWith(expect.objectContaining({
      kind: expect.stringMatching(/^(dlo|dmo|stream|transform|mapping|relationship|lineage-node|lineage-edge)$/),
      apiName: expect.any(String),
    }));
  });

  it('honors a deep-linked field target and switches direction and depth', async () => {
    window.history.replaceState(null, '', '/change-impact?target=field:dlo:Account_DLO__dll:Industry&direction=downstream&depth=direct');
    renderAnalyzer();

    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    expect(screen.getByText(/Shareable link/i)).toBeInTheDocument();
    expect(screen.getByText(/target=field/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Downstream' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Both directions' }));
    expect(screen.getByRole('button', { name: 'Both directions' })).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.search).toContain('direction=both');

    fireEvent.click(screen.getByRole('button', { name: 'All paths' }));
    expect(screen.getByRole('button', { name: 'All paths' })).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.search).toContain('depth=all');
    expect(screen.getByText('All reviewed paths')).toBeInTheDocument();
  });

  it('surfaces partial snapshot warnings', async () => {
    const incomplete = structuredClone(demoInventory);
    const capability = incomplete.capabilities.find((entry) => entry.family === 'mappings');
    if (capability) capability.status = 'error';
    renderAnalyzer(incomplete);

    expect(await screen.findByText(/Partial snapshot\./i)).toBeInTheDocument();
    const targetList = screen.getByLabelText('Impact targets');
    fireEvent.click(within(targetList).getAllByRole('button', { name: /Account DLO/i })[0]!);
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
  });

  it('keeps a deep-linked target while the snapshot is still loading', async () => {
    window.history.replaceState(null, '', '/change-impact?target=object:missing:Nope');
    const incomplete = structuredClone(demoInventory);
    incomplete.progress = {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'running',
      loaded: 4,
      total: null,
      families: [{
        family: 'mappings',
        status: 'not-started',
        loaded: 0,
        total: null,
        pagesFetched: 0,
        hasMore: true,
        error: null,
        errorStatus: null,
      }],
      message: 'Loading metadata in small batches.',
    };
    renderAnalyzer(incomplete);

    expect(await screen.findByRole('heading', { name: 'Change Impact Analyzer' })).toBeInTheDocument();
    await screen.findByLabelText('Impact targets');
    expect(window.location.search).toContain('target=');
  });

  it('drops a stale deep-linked target id', async () => {
    window.history.replaceState(null, '', '/change-impact?target=object:missing:Nope');
    renderAnalyzer();
    expect(await screen.findByRole('heading', { name: 'Change Impact Analyzer' })).toBeInTheDocument();
    expect(screen.getByText(/Review impact before you change it/i)).toBeInTheDocument();
    await screen.findByLabelText('Impact targets');
    expect(window.location.search).not.toContain('target=');
  });

  it('honors deep-linked grounding filters and toggles them in the URL', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dmo:Account_DMO__dlm&direction=downstream&depth=all&conf=source');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    expect(window.location.search).toContain('conf=source');
    expect(screen.getByRole('button', { name: /Named in metadata/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Derived by DCAT/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: /Missing reference/ })).toHaveAttribute('aria-pressed', 'false');
    // The filter actually removes derived items from the rendered list.
    expect(screen.queryAllByText('Derived by DCAT')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /Derived by DCAT/ }));
    expect(screen.getByRole('button', { name: /Derived by DCAT/ })).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.search).toContain('conf=source%2Cderived');
    expect(await screen.findAllByText('Derived by DCAT')).not.toHaveLength(0);
  });

  it('keeps a sole-active grounding chip focusable but inert with an explained hint', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct&conf=source');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();

    const soleChip = screen.getByRole('button', { name: /Named in metadata/ });
    // aria-disabled (focusable, like the pagination pattern), not native
    // disabled, with the reason announced via the shared hint.
    expect(soleChip).not.toBeDisabled();
    expect(soleChip).toHaveAttribute('aria-disabled', 'true');
    expect(soleChip).toHaveAttribute('aria-describedby', 'impact-chip-hint');
    fireEvent.click(soleChip);
    expect(screen.getByRole('button', { name: /Named in metadata/ })).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.search).toContain('conf=source');
  });

  it('filters by review group and clears every filter back to defaults', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct&groups=mappings');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Mappings to review' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Objects affected' })).not.toBeInTheDocument();
    expect(window.location.search).toContain('groups=mappings');

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByRole('heading', { name: 'Objects affected' })).toBeInTheDocument();
    expect(window.location.search).not.toContain('groups=');
    expect(window.location.search).not.toContain('conf=');

    // Chips toggle a group out of the included set, and back on again: the
    // chip count comes from the traversal scope, so an excluded group stays
    // toggleable instead of disabling itself at zero.
    fireEvent.click(screen.getByRole('button', { name: /Objects affected \(\d+\)/ }));
    expect(screen.queryByRole('heading', { name: 'Objects affected' })).not.toBeInTheDocument();
    expect(window.location.search).toContain('groups=');
    expect(window.location.search).not.toContain('objects');
    fireEvent.click(screen.getByRole('button', { name: /Objects affected \(\d+\)/ }));
    expect(screen.getByRole('heading', { name: 'Objects affected' })).toBeInTheDocument();
  });

  it('limits a field target to exact links and keeps the chain evidence', async () => {
    window.history.replaceState(null, '', '/change-impact?target=field:dlo:Account_DLO__dll:Industry&direction=downstream&depth=all');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    expect(screen.getAllByText(/Object-level link; field continuity/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Update the exact field link/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Exact field links only' }));
    expect(screen.getByRole('button', { name: 'Exact field links only' })).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.search).toContain('exact=1');
    expect(screen.queryByText(/Object-level link; field continuity/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/Industry → Industry/).length).toBeGreaterThan(0);
  });

  it('caps all-paths traversal from the path-length control', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dmo:Account_DMO__dlm&direction=downstream&depth=all');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    const longestPathStat = () => screen.getByText('Longest path').parentElement;
    expect(longestPathStat()).toHaveTextContent('3 hops');

    fireEvent.change(screen.getByLabelText('Path length'), { target: { value: '2' } });
    expect(window.location.search).toContain('hops=2');
    // The rendered longest path is capped, not just the URL/select state
    // (the "Up to 2 hops" option label exists regardless of wiring).
    expect(longestPathStat()).toHaveTextContent('2 hops');
    expect(longestPathStat()).not.toHaveTextContent('3 hops');
  });

  it('searches within results and offers a clear-filters reset when nothing matches', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=all');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search impact results'), { target: { value: 'Legacy Account Sync' } });
    expect(screen.getByRole('heading', { name: 'Transforms to review' })).toBeInTheDocument();
    // A converged mapping into an already-reached node is its own item, and
    // its evidence chain passes through the Legacy transform, so the
    // Mappings group now matches a transform-name search too.
    expect(screen.getByRole('heading', { name: 'Mappings to review' })).toBeInTheDocument();
    // The search is a shareable filter, synced to the URL without history spam.
    expect(window.location.search).toContain('q=Legacy+Account+Sync');

    fireEvent.change(screen.getByLabelText('Search impact results'), { target: { value: 'zzz-no-match' } });
    expect(await screen.findByText('No items match the current filters')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show all items' }));
    expect(await screen.findByRole('heading', { name: 'Transforms to review' })).toBeInTheDocument();
    expect(screen.getByLabelText('Search impact results')).toHaveValue('');
  });

  it('collapses and expands a result group', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct');
    renderAnalyzer();
    expect(await screen.findByText('Account_MAP__dlm')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Collapse Mappings to review' }));
    expect(screen.queryByText('Account_MAP__dlm')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Expand Mappings to review' }));
    expect(await screen.findByText('Account_MAP__dlm')).toBeInTheDocument();
  });

  it('filters the target picker by kind', async () => {
    renderAnalyzer();
    const targetList = await screen.findByLabelText('Impact targets');
    expect(within(targetList).getByText('Account DLO')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Fields \(\d+\)/ }));
    expect(within(targetList).queryByText('Account DLO')).not.toBeInTheDocument();
    expect(within(targetList).getAllByRole('button').length).toBeGreaterThan(0);
  });

  it('names the incomplete families in the partial-snapshot banner', async () => {
    const incomplete = structuredClone(demoInventory);
    incomplete.capabilities.find((entry) => entry.family === 'segments')!.status = 'error';
    renderAnalyzer(incomplete);
    expect(await screen.findByText(/Unavailable or still loading:/)).toBeInTheDocument();
    expect(screen.getByText('segments')).toBeInTheDocument();
  });

  it('disables export until a target is selected, then offers report formats', async () => {
    renderAnalyzer();
    expect(await screen.findByRole('heading', { name: 'Change Impact Analyzer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export/ })).toBeDisabled();

    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct');
    // Re-render through a fresh mount to pick up the deep link.
    cleanup();
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Export/ }));
    expect(await screen.findByRole('menuitem', { name: /Markdown report/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /CSV/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /JSON/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Plain text/ })).toBeInTheDocument();
  });

  it('copies a plain-text impact summary for a change ticket', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    window.history.replaceState(null, '', '/change-impact?target=field:dlo:Account_DLO__dll:Industry&direction=downstream&depth=direct');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Copy summary' }));
    expect(await screen.findByText('Copied to clipboard')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Change impact: Industry'));
    expect(writeText.mock.calls[0]![0]).toContain('Industry → Industry');

    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    const copiedLink = writeText.mock.calls[1]![0] as string;
    expect(copiedLink).toContain('/change-impact?');
    expect(copiedLink).toContain('target=field%3Adlo%3AAccount_DLO__dll%3AIndustry');
    expect(copiedLink).toContain('direction=downstream');
  });

  it('restores URL filters on Back navigation', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All paths' }));
    expect(screen.getByRole('button', { name: 'All paths' })).toHaveAttribute('aria-pressed', 'true');

    window.history.back();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'All paths' })).toHaveAttribute('aria-pressed', 'false');
    });
    expect(screen.getByRole('button', { name: '1 hop' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('writes data-space and sort selects to the URL', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dmo:Account_DMO__dlm&direction=downstream&depth=all&space=default');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    expect(screen.getByLabelText('Data Space')).toHaveValue('default');

    fireEvent.change(screen.getByLabelText('Data Space'), { target: { value: '' } });
    expect(window.location.search).not.toContain('space=');

    fireEvent.change(screen.getByLabelText('Order'), { target: { value: 'hop' } });
    expect(window.location.search).toContain('sort=hop');
    expect(screen.getByLabelText('Order')).toHaveValue('hop');
  });

  it('coerces invalid and duplicated URL params to canonical values on mount', async () => {
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=all&hops=0&conf=source&conf=derived');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.search).toContain('hops=1');
    });
    expect(window.location.search).not.toContain('conf=source&conf=derived');
    expect(window.location.search).toContain('conf=source');
  });

  it('seeds the Data Space filter from the shared choice and writes changes back to it', async () => {
    saveDataSpacePreference(context.contextId, 'sales_space');
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();

    // Seeded from the shared preference and written back to the URL so a
    // copied link reopens the same filtered review.
    expect(screen.getByLabelText('Data Space')).toHaveValue('sales_space');
    expect(window.location.search).toContain('space=sales_space');

    fireEvent.change(screen.getByLabelText('Data Space'), { target: { value: 'default' } });
    expect(loadDataSpacePreference(context.contextId)).toBe('default');
    expect(window.location.search).toContain('space=default');

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(loadDataSpacePreference(context.contextId)).toBeNull();
    expect(window.location.search).not.toContain('space=');
  });

  it('shows the Data Space scope control before any target is selected', async () => {
    renderAnalyzer();
    expect(await screen.findByLabelText('Impact targets')).toBeInTheDocument();
    expect(screen.getByLabelText('Data Space')).toBeInTheDocument();
    expect(screen.getByLabelText('Data Space')).toHaveValue('');
    expect(screen.getByText('Analysis scope')).toBeInTheDocument();
  });

  it('lets an explicit URL space win over the shared choice', async () => {
    saveDataSpacePreference(context.contextId, 'sales_space');
    window.history.replaceState(null, '', '/change-impact?target=dlo:Account_DLO__dll&direction=downstream&depth=direct&space=default');
    renderAnalyzer();
    expect(await screen.findByText('Direct dependencies')).toBeInTheDocument();
    expect(screen.getByLabelText('Data Space')).toHaveValue('default');
  });
});
