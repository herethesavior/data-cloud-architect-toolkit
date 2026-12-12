interface DataSpaceFilterProps {
  /** Canonical options from `dataSpaceOptions`; the stored choice is resolved against them by the caller. */
  options: string[];
  /** Active space, or null for all data spaces. */
  value: string | null;
  onChange: (value: string | null) => void;
  className?: string;
}

/**
 * The one Data Space select used by every inventory explorer. It renders
 * the shared per-workspace choice (see `useDataSpacePreference`); pages
 * pass the canonical option for the stored value so casing stamped by
 * different families never splits one space into two options.
 */
export function DataSpaceFilter({ options, value, onChange, className }: DataSpaceFilterProps) {
  return (
    <label className={className ?? 'w-full sm:w-48'}>
      <span className="sr-only">Filter by data space</span>
      <select
        aria-label="Filter by data space"
        value={value ?? 'all'}
        onChange={(event) => onChange(event.target.value === 'all' ? null : event.target.value)}
        className="input h-9 py-1.5"
      >
        <option value="all">All data spaces</option>
        {options.map((option) => (
          <option key={option} value={option}>{option}</option>
        ))}
      </select>
    </label>
  );
}
