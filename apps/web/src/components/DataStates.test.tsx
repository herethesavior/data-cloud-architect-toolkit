// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EmptyState } from './DataStates.tsx';

afterEach(cleanup);

describe('EmptyState clear actions', () => {
  it('moves focus to the page Find field when a clear action fires', async () => {
    render(
      <main>
        <input aria-label="Find an object or field" />
        <EmptyState
          title="No objects match"
          description="Try a different search."
          action={<button type="button" onClick={vi.fn()}>Clear name filter</button>}
        />
      </main>,
    );
    const find = screen.getByLabelText('Find an object or field');

    await userEvent.click(screen.getByRole('button', { name: 'Clear name filter' }));

    expect(find).toHaveFocus();
  });

  it('moves focus to the page Find field when a show-all action fires', async () => {
    render(
      <main>
        <input aria-label="Find an object or field" />
        <EmptyState
          title="No connected objects"
          description="Turn off Connected only to see them."
          action={<button type="button" onClick={vi.fn()}>Show all objects</button>}
        />
      </main>,
    );
    const find = screen.getByLabelText('Find an object or field');

    await userEvent.click(screen.getByRole('button', { name: 'Show all objects' }));

    expect(find).toHaveFocus();
  });

  it('moves focus to the page Find field when a reset action fires', async () => {
    render(
      <main>
        <input aria-label="Find an object or field" />
        <EmptyState
          title="No lineage steps match these filters"
          description="Reset the view to show every object."
          action={<button type="button" onClick={vi.fn()}>Reset view</button>}
        />
      </main>,
    );
    const find = screen.getByLabelText('Find an object or field');

    await userEvent.click(screen.getByRole('button', { name: 'Reset view' }));

    expect(find).toHaveFocus();
  });
});
