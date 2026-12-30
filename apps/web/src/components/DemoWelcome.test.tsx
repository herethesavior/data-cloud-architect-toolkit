// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { getDemoWelcomeDismissed } from '../lib/preferences.ts';
import { DemoWelcome } from './DemoWelcome.tsx';

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('DemoWelcome', () => {
  it('says plainly that the data is sample data and offers the two next steps', () => {
    const onConnect = vi.fn();
    const onTour = vi.fn();
    render(<DemoWelcome onConnect={onConnect} onTour={onTour} />);
    expect(screen.getByRole('region', { name: 'About the sample data' })).toHaveTextContent('You are looking at sample data');
    fireEvent.click(screen.getByRole('button', { name: 'Connect your org' }));
    expect(onConnect).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Take the five-minute tour' }));
    expect(onTour).toHaveBeenCalledTimes(1);
  });

  it('goes away when dismissed and stays away on the next visit', () => {
    const { unmount } = render(<DemoWelcome onConnect={vi.fn()} onTour={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this message' }));
    expect(screen.queryByRole('region', { name: 'About the sample data' })).not.toBeInTheDocument();
    expect(getDemoWelcomeDismissed()).toBe(true);
    unmount();
    render(<DemoWelcome onConnect={vi.fn()} onTour={vi.fn()} />);
    expect(screen.queryByRole('region', { name: 'About the sample data' })).not.toBeInTheDocument();
  });
});
