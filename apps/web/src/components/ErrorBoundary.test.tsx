// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { clearPersistedCache } from '../lib/queryPersistence.ts';

vi.mock('../lib/queryPersistence.ts', () => ({
  CACHE_CLEAR_EPOCH_KEY: 'dcat.cacheClearedAt',
  clearPersistedCache: vi.fn(async () => {}),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

function Throwing(): never {
  throw new Error('render boom');
}

describe('ErrorBoundary', () => {
  it('renders children when nothing throws', () => {
    render(<ErrorBoundary><p>All good</p></ErrorBoundary>);
    expect(screen.getByText('All good')).toBeInTheDocument();
  });

  it('shows a recovery screen instead of white-screening on a render crash', async () => {
    render(
      <ErrorBoundary>
        <Throwing />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('DCAT hit an unexpected error');
    await userEvent.click(screen.getByRole('button', { name: 'Clear saved DCAT data and reload' }));
    expect(clearPersistedCache).toHaveBeenCalledTimes(1);
  });
});
