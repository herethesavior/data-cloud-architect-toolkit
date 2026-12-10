// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trapDialogFocus } from './focusTrap.ts';

afterEach(() => {
  document.body.innerHTML = '';
});

function dialogWithButtons(count: number): HTMLElement {
  document.body.innerHTML = `<div id="dlg" tabindex="-1">${Array.from({ length: count }, (_, index) => `<button type="button">B${index + 1}</button>`).join('')}</div>`;
  const container = document.getElementById('dlg')!;
  // jsdom reports no layout rects; stub the visibility probe trapDialogFocus uses.
  container.querySelectorAll('button').forEach((button) => {
    vi.spyOn(button, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  });
  return container;
}

describe('trapDialogFocus', () => {
  it('wraps Shift+Tab from the dialog container itself to the last focusable', () => {
    const container = dialogWithButtons(2);
    container.focus();
    expect(document.activeElement).toBe(container);

    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    trapDialogFocus(event, container);

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent).toBe('B2');
  });

  it('still wraps ordinary forward Tab from the last focusable', () => {
    const container = dialogWithButtons(2);
    const last = container.querySelectorAll('button')[1]!;
    last.focus();

    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    trapDialogFocus(event, container);

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent).toBe('B1');
  });
});
