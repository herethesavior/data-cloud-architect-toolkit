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
import { loadDataSpacePreference } from '../lib/dataSpaceFilter.ts';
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
    localStorage.clear();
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

  it('explains who a segment includes in plain language, with traceable fields', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.click(within(table).getByText('Engaged Accounts'));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Who is included')).toBeInTheDocument();
    expect(within(drawer).getByText(/Includes records where Annual revenue greater than or equal 100000 and Industry equal 'Technology', 'Finance'./)).toBeInTheDocument();
    const fields = within(drawer).getByRole('list', { name: 'Fields this rule reads' });
    expect(within(fields).getByTitle('Account_DMO__dlm.AnnualRevenue')).toHaveTextContent('Account DMO · AnnualRevenue');
    expect(within(fields).getAllByRole('link', { name: /Trace field: Account_DMO__dlm./ })).toHaveLength(2);
  });

  it('says so when a segment exposes no readable filter rule', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.click(within(table).getByText('Repeat Order Buyers'));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText(/No readable filter rule was returned/)).toBeInTheDocument();
  });

  it('explains how a calculated insight is computed, with its SQL and traceable fields', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.click(screen.getByRole('button', { name: 'Profiles & insights' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Calculated Insights' }));
    const table = await screen.findByRole('table', { name: 'Calculated Insights results' });
    fireEvent.click(within(table).getByText('Account Engagement Score'));
    const drawer = await screen.findByRole('dialog');

    expect(within(drawer).getByText('How it is calculated')).toBeInTheDocument();
    const fields = within(drawer).getByRole('list', { name: 'Insight fields' });
    expect(within(fields).getByText('Total spend')).toBeInTheDocument();
    expect(within(fields).getByText('SUM(Order_DMO__dlm.Amount)')).toBeInTheDocument();
    expect(within(fields).getByRole('link', { name: 'Trace Amount: Order_DMO__dlm.Amount' })).toBeInTheDocument();
    fireEvent.click(within(drawer).getByText('Show the SQL'));
    expect(within(drawer).getByText((content) => content.startsWith('SELECT Account_DMO__dlm.Id AS account_id__c, SUM(Order_DMO__dlm.Amount)'))).toBeInTheDocument();
  });

  it('is honest when an insight has no field-level formulas', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.click(screen.getByRole('button', { name: 'Profiles & insights' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Calculated Insights' }));
    const table = await screen.findByRole('table', { name: 'Calculated Insights results' });
    fireEvent.click(within(table).getByText('Credit Limit Risk'));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText(/did not return field-level formulas/)).toBeInTheDocument();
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

  it('keeps each tab search/filter state when switching away and back', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.change(screen.getByLabelText('Search segments'), { target: { value: 'repeat' } });
    expect(within(table).getByText('Repeat Order Buyers')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Activations' }));
    await screen.findByRole('table', { name: 'Activations results' });
    fireEvent.click(screen.getByRole('tab', { name: 'Segments' }));

    expect(screen.getByLabelText('Search segments')).toHaveValue('repeat');
    const restored = await screen.findByRole('table', { name: 'Segments results' });
    expect(within(restored).getByText('Repeat Order Buyers')).toBeInTheDocument();
    expect(within(restored).queryByText('Engaged Accounts')).not.toBeInTheDocument();
  });

  it('does not resurrect a drawer when history navigation returns to its tab', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.click(within(table).getByText('Engaged Accounts'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    window.history.pushState(null, '', '/audiences?tab=activations');
    fireEvent(window, new PopStateEvent('popstate'));
    await screen.findByRole('table', { name: 'Activations results' });

    window.history.pushState(null, '', '/audiences');
    fireEvent(window, new PopStateEvent('popstate'));
    await screen.findByRole('table', { name: 'Segments results' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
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

  it('carries one Data Space choice across tabs', async () => {
    renderPage();
    const segments = await screen.findByRole('table', { name: 'Segments results' });
    const salesSegment = demoInventory.segments.find((segment) => segment.dataSpace === 'sales_space')!;
    const defaultSegment = demoInventory.segments.find((segment) => segment.dataSpace === 'default')!;

    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'sales_space' } });
    expect(loadDataSpacePreference(context.contextId)).toBe('sales_space');
    expect(within(segments).getByText(salesSegment.displayName ?? salesSegment.apiName)).toBeInTheDocument();
    expect(within(segments).queryByText(defaultSegment.displayName ?? defaultSegment.apiName)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Activations' }));
    const activations = await screen.findByRole('table', { name: 'Activations results' });
    const salesActivation = demoInventory.activations.find((activation) => activation.dataSpaceName === 'sales_space')!;
    const defaultActivation = demoInventory.activations.find((activation) => activation.dataSpaceName === 'default')!;
    expect(screen.getByLabelText('Filter by data space')).toHaveValue('sales_space');
    expect(within(activations).getByText(salesActivation.name ?? salesActivation.developerName!)).toBeInTheDocument();
    expect(within(activations).queryByText(defaultActivation.name ?? defaultActivation.developerName!)).not.toBeInTheDocument();
  });

  it('filters Data Action Targets by the spaces of the actions that use them', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Segments results' });
    fireEvent.click(screen.getByRole('button', { name: 'Data actions' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Action Targets' }));
    const table = await screen.findByRole('table', { name: 'Data Action Targets results' });

    // Email_Send_Target is named by the default-space demo action;
    // Webhook_Target is named by none, so any chosen space hides it.
    fireEvent.change(screen.getByLabelText('Filter by data space'), { target: { value: 'default' } });
    expect(within(table).getByText('Email Send Target')).toBeInTheDocument();
    expect(within(table).queryByText('Webhook Relay')).not.toBeInTheDocument();

    fireEvent.click(within(table).getByText('Email Send Target'));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Data space')).toBeInTheDocument();
    expect(within(drawer).getByText('default')).toBeInTheDocument();
    expect(within(drawer).getByText('Derived from the data actions that use this target')).toBeInTheDocument();
  });
});
