// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoInventory } from '@dcat/test-fixtures';
import { buildCommandResults } from '../lib/commandSearch.ts';
import { CommandPalette } from './CommandPalette.tsx';

afterEach(cleanup);

function renderPalette() {
  return render(
    <CommandPalette
      results={buildCommandResults(demoInventory)}
      contextLabel="DEMO DATA"
      mode="demo"
      onClose={vi.fn()}
      onSelect={vi.fn()}
      onGoToOrgs={vi.fn()}
      onToggleMode={vi.fn()}
      isTogglingMode={false}
    />,
  );
}

describe('CommandPalette', () => {
  it('keeps keyboard ownership in the input: options are not tabbable', async () => {
    renderPalette();
    const input = screen.getByRole('combobox', { name: 'Search inventory metadata' });
    await userEvent.type(input, 'Account');
    const options = await screen.findAllByRole('option');
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option).toHaveAttribute('tabindex', '-1');
    }
    // Arrow keys from the input still move the active descendant.
    await userEvent.keyboard('{ArrowDown}');
    expect(input).toHaveAttribute('aria-activedescendant', expect.stringContaining('option-1'));
  });

  it('renders the empty state outside the listbox', async () => {
    renderPalette();
    const input = screen.getByRole('combobox', { name: 'Search inventory metadata' });
    await userEvent.type(input, 'zzz-no-such-metadata');
    expect(await screen.findByText('No matches in this inventory')).toBeInTheDocument();
    // Buttons/headings are not valid listbox children; with no matches there
    // is no listbox at all.
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('does not tell a user with a selected org to select an org while inventory loads', () => {
    render(
      <CommandPalette
        results={[]}
        contextLabel="LIVE · PRODUCTION"
        mode="live"
        inventoryLoading
        orgSelected
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onGoToOrgs={vi.fn()}
        onToggleMode={vi.fn()}
        isTogglingMode={false}
      />,
    );
    expect(screen.getByText('Loading inventory…')).toBeInTheDocument();
    expect(screen.queryByText('Select an org')).not.toBeInTheDocument();
  });

  it('does not steal focus back after navigation moved it to the new page', () => {
    // A trigger outside the palette owns focus before it opens; selecting a
    // result navigates and App focuses the new page's main region. The
    // palette unmount cleanup must not override that deliberate move.
    const trigger = document.createElement('button');
    trigger.textContent = 'Search';
    document.body.appendChild(trigger);
    trigger.focus();
    const view = renderPalette();
    const main = document.createElement('div');
    main.id = 'main-content';
    main.tabIndex = -1;
    document.body.appendChild(main);
    main.focus();
    expect(document.activeElement).toBe(main);

    view.unmount();
    expect(document.activeElement).toBe(main);
    trigger.remove();
    main.remove();
  });

  it('shows a touch hint instead of keyboard hints on small screens', () => {
    renderPalette();
    expect(screen.getByText('Tap a result to open')).toBeInTheDocument();
    expect(screen.queryByText(/Snapshots not available yet/)).toBeNull();
  });
});
