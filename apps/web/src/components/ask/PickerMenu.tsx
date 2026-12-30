import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../Icon.tsx';

export interface PickerOption {
  id: string;
  label: string;
  description?: string;
}

interface PickerMenuProps {
  /** What this picks, read by screen readers: "Model", "Depth". */
  label: string;
  /** The current choice, shown on the pill. */
  valueLabel: string;
  options: PickerOption[];
  selectedId: string;
  onSelect: (id: string) => void;
  /** Extra controls under the list, for example a field to type another model. */
  footer?: (close: () => void) => ReactNode;
  disabled?: boolean;
  /** Show the label in front of the value on the pill, for pickers whose value alone is ambiguous ("Auto"). */
  showLabel?: boolean;
}

/**
 * A small pill that opens a list of choices, like the model and mode pickers in chat apps.
 * The list is a listbox in a portal (the Home hero clips overflow), opens upward when there
 * is no room below, and closes on Escape, outside click, or choosing.
 */
export function PickerMenu({ label, valueLabel, options, selectedId, onSelect, footer, disabled = false, showLabel = false }: PickerMenuProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();

  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  const position = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const box = trigger.getBoundingClientRect();
    const menuHeight = menuRef.current?.getBoundingClientRect().height ?? 240;
    const menuWidth = menuRef.current?.getBoundingClientRect().width ?? 280;
    const left = Math.max(8, Math.min(box.left, window.innerWidth - menuWidth - 8));
    const roomBelow = window.innerHeight - box.bottom;
    // Prefer opening downward; flip when the list would not fit and there is more room above.
    if (roomBelow < menuHeight + 12 && box.top > roomBelow) setPlace({ left, bottom: window.innerHeight - box.top + 6 });
    else setPlace({ left, top: box.bottom + 6 });
  }, []);

  useLayoutEffect(() => {
    if (open) position();
  }, [open, position]);

  useEffect(() => {
    if (!open) return;
    const selected = Math.max(0, options.findIndex((option) => option.id === selectedId));
    setActive(selected);
    optionRefs.current[selected]?.focus();
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
    // Only on open: re-running on every selection change would steal focus back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const move = (next: number) => {
    const index = (next + options.length) % options.length;
    setActive(index);
    optionRefs.current[index]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(active + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(active - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      move(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      move(options.length - 1);
    } else if (event.key === 'Tab') {
      close(false);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="inline-flex max-w-[14rem] items-center gap-1.5 rounded-lg border border-transparent px-2.5 py-1.5 text-xs font-medium text-ink-soft hover:border-line hover:bg-surface-alt hover:text-ink disabled:opacity-50"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`${label}: ${valueLabel}`}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="truncate">{showLabel ? `${label}: ${valueLabel}` : valueLabel}</span>
        <Icon name="chevronDown" size={12} className="opacity-70" />
      </button>
      {open
        ? createPortal(
          <div
            ref={menuRef}
            className="fixed z-[70] w-72 max-w-[calc(100vw-1rem)] rounded-xl border border-line bg-surface p-1.5 shadow-lg"
            style={{ left: place.left, top: place.top, bottom: place.bottom }}
            onKeyDown={onKeyDown}
          >
            <p className="px-2.5 pb-1 pt-1.5 text-xs font-semibold uppercase tracking-wide text-ink-faint">{label}</p>
            <div id={listId} role="listbox" aria-label={label}>
              {options.map((option, index) => {
                const selected = option.id === selectedId;
                return (
                  <button
                    key={option.id}
                    ref={(node) => { optionRefs.current[index] = node; }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    tabIndex={index === active ? 0 : -1}
                    className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-surface-alt focus:bg-surface-alt focus:outline-none ${selected ? 'bg-brand-soft/60' : ''}`}
                    onClick={() => {
                      onSelect(option.id);
                      close();
                    }}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-ink">{option.label}</span>
                      {option.description ? <span className="mt-0.5 block text-xs text-ink-soft">{option.description}</span> : null}
                    </span>
                    {selected ? <Icon name="check" size={15} className="mt-0.5 text-brand" /> : null}
                  </button>
                );
              })}
            </div>
            {footer ? <div className="mt-1 border-t border-line px-1 pt-2">{footer(() => close())}</div> : null}
          </div>,
          document.body,
        )
        : null}
    </>
  );
}
