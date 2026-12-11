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

  it('reserves the Clear button and status line while inactive so typing cannot shift layout', () => {
    render(
      <NamePatternFilterControl
        idPrefix="test-pattern"
        filter={{ operator: 'starts-with', value: '' }}
        onChange={vi.fn()}
        matchCount={10}
        totalCount={10}
      />,
    );
    // The control must exist in the DOM (occupying its space) before any
    // pattern is typed; mounting it on first keystroke is what made the
    // toolbar/guard jump. It stays non-interactive while inactive.
    // Queried by text, not role: while inactive the button is aria-hidden, so
    // it has no accessible name until the pattern becomes active.
    const clear = screen.getByText('Clear');
    expect(clear).toBeDisabled();
    expect(clear).toHaveClass('invisible');
    expect(screen.getByRole('status', { hidden: true })).toBeInTheDocument();
    expect(screen.getByRole('status', { hidden: true })).toHaveClass('invisible');
  });
});
