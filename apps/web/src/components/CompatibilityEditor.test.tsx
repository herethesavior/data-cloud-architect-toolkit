// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createApiVersionStatus } from '@dcat/core';
import { CompatibilityEditor } from './CompatibilityEditor.tsx';

afterEach(cleanup);

function renderEditor(saving = false) {
  return render(
    <CompatibilityEditor
      status={createApiVersionStatus()}
      canChange
      disabledReason=""
      saving={saving}
      error=""
      notice=""
      onSave={vi.fn().mockResolvedValue(undefined)}
    />,
  );
}

describe('CompatibilityEditor draft handling', () => {
  it('keeps save controls focusable (aria-disabled) while a save is in flight', async () => {
    renderEditor(true);
    await userEvent.click(screen.getByRole('button', { name: /Change API version/ }));

    // Natively disabled controls drop keyboard focus to <body> the moment
    // saving starts (the focused Save button disables itself); busy
    // controls stay focusable with aria-disabled like ConfirmDialog.
    const saving = screen.getByRole('button', { name: 'Saving...' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(saving).toHaveAttribute('aria-disabled', 'true');
    expect(saving).not.toBeDisabled();
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    expect(cancel).not.toBeDisabled();
    saving.focus();
    expect(saving).toHaveFocus();
  });

  it('discards the draft on Cancel instead of reopening with it', async () => {
    renderEditor();
    await userEvent.click(screen.getByRole('button', { name: /Change API version/ }));

    await userEvent.click(screen.getByLabelText(/Latest available/));
    expect(screen.getByLabelText(/Latest available/)).toBeChecked();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: /Change API version/ }));

    expect(screen.getByLabelText(/DCAT-recommended/)).toBeChecked();
    expect(screen.getByLabelText(/Latest available/)).not.toBeChecked();
  });

  it('treats picking a specific version as choosing Specific mode with that version', async () => {
    renderEditor();
    await userEvent.click(screen.getByRole('button', { name: /Change API version/ }));

    const select = screen.getByLabelText('Specific API version');
    await userEvent.selectOptions(select, '66.0');

    expect(screen.getByLabelText(/Specific version/)).toBeChecked();
    expect(select).toHaveValue('66.0');

    // Clicking the Specific radio afterwards keeps the picked version.
    await userEvent.click(screen.getByLabelText(/Specific version/));
    expect(select).toHaveValue('66.0');
  });
});
