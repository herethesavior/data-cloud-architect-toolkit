import { Icon } from './Icon.tsx';

interface MoreOptionsButtonProps {
  open: boolean;
  onToggle: () => void;
  /** The id of the region this button opens. */
  controls: string;
  /** What the region holds, in a few words, for the tooltip. */
  hint: string;
}

/**
 * The toggle for a toolbar's second row. A graph toolbar carries a dozen controls; the few people
 * reach for constantly stay in view and the rest wait one click away, so the toolbar reads as
 * "search, filter, zoom" first and "layout and display" only when it is wanted.
 */
export function MoreOptionsButton({ open, onToggle, controls, hint }: MoreOptionsButtonProps) {
  return (
    <button
      type="button"
      className="btn-quiet gap-1 px-2.5 text-xs"
      aria-expanded={open}
      aria-controls={controls}
      title={open ? 'Hide these options' : hint}
      onClick={onToggle}
    >
      {open ? 'Fewer options' : 'More options'}
      <Icon name="chevronDown" size={14} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
    </button>
  );
}
