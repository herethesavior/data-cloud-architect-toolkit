import { useEffect, useRef, useState } from 'react';
import { Button } from './Button.tsx';
import { Icon } from '../Icon.tsx';
import type { IconName } from '../Icon.tsx';

interface CopyButtonProps {
  value: string;
  label: string;
  icon?: IconName;
  className?: string;
  disabled?: boolean;
}

/** Copies metadata only; the app never has credentials or session material to copy. */
export function CopyButton({ value, label, icon = 'copy', className = '', disabled = false }: CopyButtonProps) {
  const [state, setState] = useState<'idle' | 'copied' | 'error'>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const showStatus = (next: 'copied' | 'error') => {
    setState(next);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setState('idle');
      timerRef.current = null;
    }, 1600);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      showStatus('copied');
    } catch {
      showStatus('error');
    }
  };

  const currentLabel = state === 'copied' ? 'Copied' : state === 'error' ? 'Copy failed' : label;
  const currentIcon = state === 'copied' ? 'check' : state === 'error' ? 'warning' : icon;
  // The widest label the button can display sizes it in every state, so the
  // Copy -> Copied swap never widens/narrows the button and shoves its
  // neighbours in the drawer header row.
  const widestLabel = [label, 'Copied', 'Copy failed'].reduce(
    (widest, candidate) => (candidate.length > widest.length ? candidate : widest),
    label,
  );

  return (
    <>
      <Button
        variant="quiet"
        disabled={disabled}
        onClick={() => void copy()}
        aria-label={currentLabel}
        className={`px-2 py-1 text-xs ${className}`}
      >
        <Icon name={currentIcon} size={14} />
        <span className="grid">
          <span className="invisible [grid-area:1/1]" aria-hidden="true">{widestLabel}</span>
          <span className="[grid-area:1/1]">{currentLabel}</span>
        </span>
      </Button>
      <span className="sr-only" role="status">
        {state === 'copied' ? 'Copied to clipboard' : state === 'error' ? 'Copy failed' : ''}
      </span>
    </>
  );
}
