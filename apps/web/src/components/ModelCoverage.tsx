import { useMemo } from 'react';
import type { InventorySnapshot } from '@dcat/core';
import { computeModelCoverage } from '../lib/modelCoverage.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { focusHref, pageForFocus } from '../lib/focusLink.ts';
import { Panel, SectionHeading } from './ui/index.ts';

const MAX_ROWS = 6;

interface ModelCoverageProps {
  inventory: InventorySnapshot;
  onFocusObject: (focus: FocusObject) => void;
}

/**
 * How much of each model object is fed by a mapping, least covered first.
 * Data Cloud lists mappings object by object; this shows where the model has
 * gaps at a glance. The figures are counts and never rely on colour alone.
 */
export function ModelCoverage({ inventory, onFocusObject }: ModelCoverageProps) {
  const coverage = useMemo(() => computeModelCoverage(inventory), [inventory]);
  if (coverage.rows.length === 0 || coverage.total === 0) return null;

  const overall = Math.round((coverage.mapped / coverage.total) * 100);
  // Only objects with a gap are worth a row; a wall of full bars says nothing.
  const gaps = coverage.rows.filter((row) => row.mapped < row.total);
  const shown = gaps.slice(0, MAX_ROWS);
  const hidden = gaps.length - shown.length;

  if (gaps.length === 0) {
    return (
      <p className="flex items-center gap-2 rounded-xl border border-success/25 bg-success-soft px-4 py-3 text-sm text-success" role="status">
        <span aria-hidden="true">✓</span>
        Every field on the {coverage.rows.length} mapped model {coverage.rows.length === 1 ? 'object' : 'objects'} receives data through a mapping.
      </p>
    );
  }

  return (
    <Panel aria-labelledby="model-coverage-heading">
      <SectionHeading
        id="model-coverage-heading"
        title="Model coverage"
        description={`${coverage.mapped.toLocaleString()} of ${coverage.total.toLocaleString()} model fields (${overall}%) receive data through a mapping. ${gaps.length} ${gaps.length === 1 ? 'object has' : 'objects have'} gaps, least covered first.`}
      />
      <ul className="space-y-2" aria-label="Model objects by share of fields mapped">
        {shown.map((row) => {
          const percent = Math.round(row.share * 100);
          return (
            <li key={row.apiName}>
              <a
                href={focusHref(pageForFocus({ kind: 'dmo', apiName: row.apiName }), { kind: 'dmo', apiName: row.apiName })}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                  event.preventDefault();
                  onFocusObject({ kind: 'dmo', apiName: row.apiName });
                }}
                className="block rounded-lg border border-line bg-surface-alt px-3 py-2 hover:border-brand"
              >
                <span className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate text-sm font-medium text-ink" title={row.label}>{row.label}</span>
                  <span className="shrink-0 text-xs tabular-nums text-ink-soft">
                    {row.mapped.toLocaleString()} of {row.total.toLocaleString()} fields · {percent}%
                  </span>
                </span>
                <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-line" aria-hidden="true">
                  <span className="block h-full rounded-full bg-brand" style={{ width: `${percent}%` }} />
                </span>
              </a>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 text-xs text-ink-faint">
        {hidden > 0 ? `${hidden} more ${hidden === 1 ? 'object' : 'objects'} in the Data Model Objects catalog. ` : ''}
        Only objects with at least one mapping are scored
        {coverage.withoutMapping > 0 ? `; ${coverage.withoutMapping} ${coverage.withoutMapping === 1 ? 'object has' : 'objects have'} none, and may be fed another way` : ''}.
      </p>
    </Panel>
  );
}
