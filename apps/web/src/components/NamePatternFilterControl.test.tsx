// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NamePatternFilterControl } from './NamePatternFilterControl.tsx';

afterEach(cleanup);

describe('NamePatternFilterControl', () => {
  it('returns keyboard focus to the pattern input after Clear unmounts itself', async () => {
    const onChange = vi.fn();
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'contains', value: 'EDP_' }}
        onChange={onChange}
        matchCount={3}
        totalCount={10}
      />,
    );
    const input = screen.getByLabelText('Show only API name pattern');
    const clear = screen.getByRole('button', { name: 'Clear' });
    clear.focus();
    expect(clear).toHaveFocus();

    await userEvent.click(clear);

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ value: '' }));
    expect(input).toHaveFocus();
  });

  it('keeps a fixed-size footprint while inactive so typing cannot shift layout', () => {
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: '' }}
        onChange={vi.fn()}
        matchCount={10}
        totalCount={10}
      />,
    );
    // Clear is present but non-interactive before any pattern is typed, and
    // the status strip always shows the idle hint. (Geometry itself — fixed
    // segments, no-shift — is proven by the browser layout tests, not here.)
    const clear = screen.getByLabelText('Clear');
    expect(clear).toBeDisabled();
    expect(screen.getByText(/All 10 API names shown/)).toBeInTheDocument();
    // The live region stays empty while inactive: the hint's count changes
    // as inventory batches arrive, and announcing each change would spam
    // assistive tech during loading.
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('shows a neutral idle line before any names have loaded', () => {
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: '' }}
        onChange={vi.fn()}
        matchCount={0}
        totalCount={0}
      />,
    );
    expect(screen.getByText('No API names in this view yet')).toBeInTheDocument();
    expect(screen.queryByText(/All 0 API names/)).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('announces the active sentence with live counts on the status strip', () => {
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: 'EDP_' }}
        onChange={vi.fn()}
        matchCount={120}
        totalCount={240}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('120 of 240 matches — API name starts with “EDP_”');
  });

  it('omits the live region entirely when the guard instance owns announcements', () => {
    render(
      <NamePatternFilterControl
        liveRegion={false}
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: 'EDP_' }}
        onChange={vi.fn()}
        matchCount={3}
        totalCount={10}
      />,
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText(/3 of 10 matches/)).toBeInTheDocument();
  });

  it('announces zero matches with recovery advice instead of staying silent', () => {
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: 'ZZZ_' }}
        onChange={vi.fn()}
        matchCount={0}
        totalCount={240}
      />,
    );
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('0 of 240 matches — API name starts with “ZZZ_”. Try a different pattern or clear it.');
  });

  it('does not advise narrowing against a view with no names loaded yet', () => {
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: 'EDP_' }}
        onChange={vi.fn()}
        matchCount={0}
        totalCount={0}
      />,
    );
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('API name starts with “EDP_” — no API names in this view yet');
    expect(status).not.toHaveTextContent('Try a different pattern');
  });

  it('preserves the typed pattern when the operator changes', async () => {
    const onChange = vi.fn();
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: 'EDP_' }}
        onChange={onChange}
        matchCount={3}
        totalCount={10}
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText('Name match'), 'does-not-contain');
    expect(onChange).toHaveBeenCalledWith({ operator: 'does-not-contain', value: 'EDP_' });
  });

  it('stacked layout keeps the status line fixed-height and offers prefix suggestions', async () => {
    const onChange = vi.fn();
    render(
      <NamePatternFilterControl
        layout="stacked"
        idPrefix="test-guard"
        filter={{ operator: 'starts-with', value: '' }}
        onChange={onChange}
        matchCount={180}
        totalCount={180}
        suggestions={[{ prefix: 'EDP_', count: 42 }]}
        belowStatus={<span>paths</span>}
      />,
    );
    // The idle hint renders in the fixed-height line (geometry proven by the
    // browser guard-layout tests); the live region stays silent while idle.
    expect(screen.getByText(/All 180 API names shown/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(screen.queryByText('paths')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show only API names starting with EDP_' }));
    expect(onChange).toHaveBeenCalledWith({ operator: 'starts-with', value: 'EDP_' });
  });
});
