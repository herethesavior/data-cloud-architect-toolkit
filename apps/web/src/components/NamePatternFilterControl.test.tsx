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
    const input = screen.getByLabelText('API name pattern');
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
    // The Clear segment exists at a fixed width before any pattern is typed
    // (invisible, non-interactive), the operator segment never resizes with
    // its label, and the status strip is always mounted with the idle hint —
    // activating the filter changes text, not geometry.
    const clear = screen.getByLabelText('Clear');
    expect(clear).toBeDisabled();
    expect(clear).toHaveClass('w-9', 'invisible');
    expect(screen.getByLabelText('Name match')).toHaveClass('w-36', 'shrink-0');
    expect(screen.getByLabelText('API name pattern')).toHaveClass('min-w-0', 'flex-1');
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('All 10 API names shown');
    expect(status).toHaveClass('truncate');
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
    expect(screen.getByRole('status')).toHaveTextContent('API name starts with “EDP_” — 120 of 240 matches');
  });

  it('flags a zero-match pattern in the danger tone instead of staying silent', () => {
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
    expect(status).toHaveTextContent('0 of 240 matches. Try a different pattern or clear it.');
    expect(status).toHaveClass('text-danger');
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
    // Fixed-height line: idle hint and active sentence occupy the same box,
    // so the guard panel below it (e.g. Draw-all) never moves while typing.
    expect(screen.getByRole('status')).toHaveClass('h-5');
    expect(screen.queryByText('paths')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show only API names starting with EDP_' }));
    expect(onChange).toHaveBeenCalledWith({ operator: 'starts-with', value: 'EDP_' });
  });
});
