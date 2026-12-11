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
});
