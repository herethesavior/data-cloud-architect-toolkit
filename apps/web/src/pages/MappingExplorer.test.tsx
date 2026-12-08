// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { api } from '../lib/api.ts';
import { InventoryActionsProvider } from '../lib/inventoryActions.tsx';
import { createWorkspaceContext } from '../lib/workspace.ts';
import { MappingExplorer } from './MappingExplorer.tsx';

const context = createWorkspaceContext('live', {
  ...demoOrgs[0]!,
  alias: 'prod-org',
  orgId: '00DXX0000001PROD',
})!;

function renderExplorer(focusObject: { kind: 'mapping'; apiName: string }, onFocusHandled = vi.fn()) {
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
        <MappingExplorer
          context={context}
          focusObject={focusObject}
          onFocusHandled={onFocusHandled}
          onFocusObject={vi.fn()}
        />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
  return { onFocusHandled };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
});
