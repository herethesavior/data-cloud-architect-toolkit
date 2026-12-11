// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog } from './ConfirmDialog.tsx';

afterEach(cleanup);

describe('ConfirmDialog busy state', () => {
  it('keeps keyboard focus inside the dialog while busy', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const { rerender } = render(
      <ConfirmDialog
        title="Erase all local data?"
        description="This removes everything."
        confirmLabel="Erase all local data"
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    const confirm = screen.getByRole('button', { name: 'Erase all local data' });
    confirm.focus();
    expect(confirm).toHaveFocus();

    rerender(
      <ConfirmDialog
        title="Erase all local data?"
        description="This removes everything."
        confirmLabel="Erase all local data"
        busy
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );

    // A natively disabled focused button drops focus to <body> while the
    // modal is still open; busy controls stay focusable with aria-disabled.
    const busyConfirm = screen.getByRole('button', { name: /erase all local data|working/i });
    expect(busyConfirm).toHaveFocus();
    expect(busyConfirm).toHaveAttribute('aria-disabled', 'true');

    await user.click(screen.getByRole('button', { name: /working/i }));
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
