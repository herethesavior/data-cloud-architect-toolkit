// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { FieldTrace } from './FieldTrace.tsx';

const downloads = vi.hoisted(() => ({ downloadTextFile: vi.fn() }));
vi.mock('@dcat/exporters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dcat/exporters')>()),
  downloadTextFile: downloads.downloadTextFile,
}));
// React Flow needs real layout measurement; the canvas has its own builder test.
vi.mock('../components/fieldTrace/FieldTraceCanvas.tsx', () => ({
  FieldTraceCanvas: ({ trace }: { trace: { hops: unknown[] } }) => <div role="region" aria-label="Field trace diagram">{trace.hops.length} hops drawn</div>,
}));

const context = createWorkspaceContext('live', { ...demoOrgs[0]!, alias: 'prod-org', orgId: '00DXX0000001PROD' })!;

function renderPage(search = '') {
  window.history.replaceState(null, '', `/field-trace${search}`);
  vi.spyOn(api, 'inventory').mockResolvedValue(structuredClone(demoInventory));
  const onNavigate = vi.fn();
  const onFocusObject = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <InventoryActionsProvider value={{
        context, mode: 'live', orgList: { status: 'idle' }, onGoToOrgs: vi.fn(), onToggleMode: vi.fn(),
        isTogglingMode: false, refreshInventory: vi.fn(), cancelRefresh: vi.fn(), isRefreshingInventory: false,
        refreshError: '', resumeDiscovery: vi.fn(), isResumingDiscovery: false, resumeError: '',
      }}>
        <FieldTrace context={context} onNavigate={onNavigate} onFocusObject={onFocusObject} />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
  return { onNavigate, onFocusObject };
}

beforeEach(() => downloads.downloadTextFile.mockClear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('Field Trace page', () => {
  it('invites a choice and offers real starting points', async () => {
    renderPage();
    expect(await screen.findByText('Choose a field to trace')).toBeInTheDocument();
    const suggestions = screen.getAllByRole('button', { name: /__dlm\.|__dll\./ });
    expect(suggestions.length).toBeGreaterThan(0);
  });

  it('traces a suggestion upstream and explains each hop in words', async () => {
    renderPage();
    await screen.findByText('Choose a field to trace');
    fireEvent.click(screen.getByRole('button', { name: 'OrderItem_DMO__dlm.LineTotal__c' }));

    const links = await screen.findByRole('list', { name: 'Upstream links' });
    expect(within(links).getAllByRole('listitem').length).toBeGreaterThan(0);
    // One hop per field the formula reads (Quantity and UnitPrice), each from both source tables.
    expect(within(links).getAllByText(/calculated by transform "Enrich Order Items"/).length).toBeGreaterThanOrEqual(2);
    expect(within(links).getAllByText('Derived by DCAT').length).toBeGreaterThan(0);
    expect(screen.getByRole('region', { name: 'Field trace diagram' })).toHaveTextContent(/\d+ hops drawn/);
    expect(window.location.search).toContain('object=OrderItem_DMO__dlm');
    expect(window.location.search).toContain('field=LineTotal__c');
  });

  it('opens a trace straight from a link and says where it ends', async () => {
    renderPage('?object=OrderItem_DMO__dlm&field=ProductName__c');
    const links = await screen.findByRole('list', { name: 'Upstream links' });
    expect(within(links).getByText(/Product_DLO__dll\.ProductName__c → OrderItem_DMO__dlm\.ProductName__c: copied as is/)).toBeInTheDocument();
    expect(within(links).getByText('Named in metadata')).toBeInTheDocument();
    const ends = screen.getByRole('list', { name: 'Where the trace ends' });
    expect(within(ends).getByText('Product_DLO__dll.ProductName__c')).toBeInTheDocument();
  });

  it('switches direction and shows downstream consumers', async () => {
    renderPage('?object=OrderItem_DLO__dll&field=Quantity__c&dir=downstream');
    expect(await screen.findByRole('list', { name: 'Downstream links' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Upstream links' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Both' }));
    expect(window.location.search).toContain('dir=both');
    expect(screen.getByText('No field-level source was found.')).toBeInTheDocument();
  });

  it('opens the transform that carries a hop', async () => {
    const { onFocusObject } = renderPage('?object=OrderItem_DMO__dlm&field=ProductName__c');
    fireEvent.click(await screen.findByRole('link', { name: 'Open transform' }));
    expect(onFocusObject).toHaveBeenCalledWith({ kind: 'transform', apiName: 'Enrich_Order_Items__dtm' });
  });

  it('offers only fields that exist or appear in links for the chosen object', async () => {
    renderPage('?object=OrderItem_DMO__dlm');
    const field = await screen.findByLabelText('Field');
    const options = within(field).getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(expect.arrayContaining(['LineTotal__c', 'ProductName__c']));
  });

  it('exports a Markdown write-up of the trace locally', async () => {
    renderPage('?object=OrderItem_DMO__dlm&field=ProductName__c');
    fireEvent.click(await screen.findByRole('button', { name: 'Export write-up (Markdown)' }));
    expect(downloads.downloadTextFile).toHaveBeenCalledWith(
      'dcat-field-trace-OrderItem_DMO__dlm-ProductName__c.md',
      expect.stringContaining('# Field trace: OrderItem_DMO__dlm.ProductName__c'),
      'text/markdown',
    );
  });

  it('says plainly when no link names the field', async () => {
    renderPage('?object=Account_DMO__dlm&field=NoSuchField__c');
    expect(await screen.findByText('No field-level links name this field.')).toBeInTheDocument();
    expect(screen.getByText('No field-level source was found.')).toBeInTheDocument();
  });
});
