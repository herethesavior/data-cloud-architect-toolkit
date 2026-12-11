// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PageIntro } from './PageIntro.tsx';
import { DiscoveryProgress } from './ResourceStatusPanel.tsx';

afterEach(cleanup);

describe('page heading structure', () => {
  it('renders the page title as the single h1 of the main content', () => {
    render(<PageIntro title="Data Dictionary" description="Fields across objects" />);
    // The app header carries the same page name as plain context text; the
    // main-content title is the one heading screen readers land on.
    expect(screen.getByRole('heading', { name: 'Data Dictionary', level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Data Dictionary', level: 2 })).toBeNull();
  });

  it('renders the full-page loading state as an h1, not an h3 under nothing', () => {
    render(<DiscoveryProgress stages={[]} />);
    expect(screen.getByRole('heading', { name: 'Discovering your Data 360 inventory', level: 1 })).toBeInTheDocument();
  });
});
