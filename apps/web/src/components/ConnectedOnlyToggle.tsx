interface ConnectedOnlyToggleProps {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

/** "Connected only" filter shared by the ERD and Lineage explorers. */
export function ConnectedOnlyToggle({ id, checked, onChange }: ConnectedOnlyToggleProps) {
  return (
    <label htmlFor={id} className="flex h-9 items-center gap-2 text-xs whitespace-nowrap text-ink-soft">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="size-4 accent-brand"
      />
      Connected only
    </label>
  );
}
