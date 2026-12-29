import { IMPACT_GROUP_LABELS } from '@dcat/exporters';
import type { ImpactGroup } from '@dcat/exporters';

interface ImpactMixProps {
  /** Items in view per review group (the analysis summary's `byGroup`). */
  counts: Record<ImpactGroup, number>;
  order: ImpactGroup[];
}

/**
 * What a change touches, by kind, as proportional bars. The counts are the
 * message; bar length only helps compare them, so nothing depends on colour.
 */
export function ImpactMix({ counts, order }: ImpactMixProps) {
  const rows = order.map((group) => ({ group, count: counts[group] ?? 0 })).filter((row) => row.count > 0);
  if (rows.length === 0) return null;
  const largest = Math.max(...rows.map((row) => row.count));

  return (
    <div className="mt-3 border-t border-line pt-3">
      <p className="label-xs">What this touches</p>
      <ul className="mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-2" aria-label="Items in view by kind">
        {rows.map(({ group, count }) => (
          <li key={group} className="flex items-center gap-2 text-xs text-ink-soft">
            <span className="w-28 shrink-0 truncate" title={IMPACT_GROUP_LABELS[group]}>{IMPACT_GROUP_LABELS[group]}</span>
            <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-line" aria-hidden="true">
              <span className="block h-full rounded-full bg-brand" style={{ width: `${Math.max(6, Math.round((count / largest) * 100))}%` }} />
            </span>
            <span className="w-8 shrink-0 text-right font-semibold tabular-nums text-ink">{count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
