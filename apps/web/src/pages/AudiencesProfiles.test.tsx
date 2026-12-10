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
import { AudiencesProfiles } from './AudiencesProfiles.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function renderPage(
  inventory: InventorySnapshot = structuredClone(demoInventory),
  options: {
    onFocusObject?: (target: FocusObject) => void;
    focusObject?: FocusObject | null;
    onFocusHandled?: () => void;
  } = {},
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
        <AudiencesProfiles
          context={context}
          onFocusObject={options.onFocusObject}
          focusObject={options.focusObject}
          onFocusHandled={options.onFocusHandled}
        />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
}

describe('Audiences & Profiles page', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('lists segments by default with search, filters, and a working drawer', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Segments results' });
    expect(within(table).getByText('Engaged Accounts')).toBeInTheDocument();
    expect(screen.getByText(/A segment is an audience definition/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search segments'), { target: { value: 'repeat' } });
    expect(within(table).getByText('Repeat Order Buyers')).toBeInTheDocument();
    expect(within(table).queryByText('Engaged Accounts')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search segments'), { target: { value: '' } });

    fireEvent.click(within(table).getByText('Engaged Accounts'));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Account_DMO__dlm')).toBeInTheDocument();
    expect(within(drawer).getByText('Open in Lineage')).toBeInTheDocument();
    expect(within(drawer).getByText('Technical details')).toBeInTheDocument();
  });

  it('marks unresolved references honestly instead of linking them', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.click(within(table).getByText('Legacy Consent Audience'));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Missing_Source_DMO__dlm')).toBeInTheDocument();
    expect(within(drawer).getByText('not in this snapshot')).toBeInTheDocument();
  });

  it('switches groups and tabs, drives tables, and keeps the URL tab in sync', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Segments results' });

    fireEvent.click(screen.getByRole('button', { name: 'Profiles & insights' }));
    expect(screen.getByRole('tab', { name: 'Identity Resolution' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Identity Resolution' }));
    const identityTable = await screen.findByRole('table', { name: 'Identity Resolution results' });
    expect(within(identityTable).getByText('Account Contact Matching')).toBeInTheDocument();
    expect(window.location.search).toContain('tab=identity');

    fireEvent.click(screen.getByRole('button', { name: 'Data actions' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Data Actions' }));
    const actionsTable = await screen.findByRole('table', { name: 'Data Actions results' });
    expect(within(actionsTable).getByText('Account Engagement Action')).toBeInTheDocument();
    expect(window.location.search).toContain('tab=actions');
  });

  it('does not push a duplicate history entry when the active tab is re-clicked', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Segments results' });
    const pushState = vi.spyOn(window.history, 'pushState');

    fireEvent.click(screen.getByRole('tab', { name: 'Segments' }));

    expect(pushState).not.toHaveBeenCalled();
  });

  it('shows a quiet neutral state for an unsupported optional family, never an error', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.segments = [];
    inventory.capabilities = inventory.capabilities.map((capability) =>
      capability.family === 'segments'
        ? { ...capability, status: 'unsupported' as const, itemCount: 0, message: 'Your bridge is too old to read Segments. Update the bridge to enable it.' }
        : capability);
    inventory.progress = undefined;
    renderPage(inventory);

    // The neutral notice and the empty-state title both say it; no alert role.
    expect((await screen.findAllByText('Segments are not available yet')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Error')).not.toBeInTheDocument();
  });

  it('says "None in this org" for an empty available family', async () => {
    const inventory = structuredClone(demoInventory);
    inventory.segments = [];
    inventory.capabilities = inventory.capabilities.map((capability) =>
      capability.family === 'segments' ? { ...capability, itemCount: 0 } : capability);
    inventory.progress = undefined;
    renderPage(inventory);

    expect(await screen.findByText('None in this org')).toBeInTheDocument();
  });

  it('opens the focused record from a deep link', async () => {
    const onFocusHandled = vi.fn();
    renderPage(undefined, {
      focusObject: { kind: 'data-action', apiName: 'Order_Alert_Action' },
      onFocusHandled,
    });

    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Order Alert Action')).toBeInTheDocument();
    expect(onFocusHandled).toHaveBeenCalled();
  });
});
