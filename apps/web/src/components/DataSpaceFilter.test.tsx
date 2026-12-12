// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DataSpaceFilter } from './DataSpaceFilter.tsx';

afterEach(() => cleanup());

describe('DataSpaceFilter', () => {
  it('shows all data spaces when no choice is active and emits null on clear', () => {
    const onChange = vi.fn();
    render(<DataSpaceFilter options={['default', 'sales_space']} value="sales_space" onChange={onChange} />);
    const select = screen.getByLabelText('Filter by data space');
    expect(select).toHaveValue('sales_space');
    fireEvent.change(select, { target: { value: 'all' } });
    expect(onChange).toHaveBeenCalledWith(null);
    fireEvent.change(select, { target: { value: 'default' } });
    expect(onChange).toHaveBeenCalledWith('default');
  });

  it('defaults to the all option without a value', () => {
    render(<DataSpaceFilter options={[]} value={null} onChange={vi.fn()} />);
    expect(screen.getByLabelText('Filter by data space')).toHaveValue('all');
    expect(screen.getByRole('option', { name: 'All data spaces' })).toBeInTheDocument();
  });
});
