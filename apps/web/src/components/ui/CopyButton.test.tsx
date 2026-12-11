// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CopyButton } from './CopyButton.tsx';

describe('CopyButton', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('reports a rejected clipboard write instead of failing silently', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('blocked')) },
    });

    render(<CopyButton value="Accounts_Stream" label="Copy API name" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy API name' }));

    const button = await screen.findByRole('button', { name: 'Copy failed' });
    expect(button).toHaveTextContent('Copy failed');
  });

  it('reserves the widest status label width so neighbours do not jump', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });

    render(<CopyButton value="Accounts_Stream" label="Copy API name" />);
    const idle = screen.getByRole('button', { name: 'Copy API name' });
    // An invisible sizer carries the widest label the button can show; it is
    // what keeps the button (and everything after it in the row) stationary
    // across Copy API name -> Copied -> Copy API name.
    const sizer = () => idle.querySelector('span[aria-hidden="true"]');
    expect(sizer()).toHaveTextContent('Copy API name');
    expect(sizer()).toHaveClass('invisible');

    fireEvent.click(idle);
    const copied = await screen.findByRole('button', { name: 'Copied' });
    expect(copied.querySelector('span[aria-hidden="true"]')).toHaveTextContent('Copy API name');
  });
});
