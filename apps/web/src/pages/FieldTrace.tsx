import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  buildLineageGraph,
  describeFieldHop,
  downloadTextFile,
  exportFieldTraceMarkdown,
  linkedFieldNames,
  listTraceableObjects,
  suggestFieldTraces,
  traceFieldLineage,
} from '@dcat/exporters';
import type { FieldHop, FieldTraceDirection, TraceableObject } from '@dcat/exporters';
import type { InventorySnapshot } from '@dcat/core';
import { EmptyState } from '../components/DataStates.tsx';
import { FieldTraceCanvas } from '../components/fieldTrace/FieldTraceCanvas.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, Panel, SectionHeading } from '../components/ui/index.ts';
import { focusHref } from '../lib/focusLink.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';

interface FieldTraceProps {
  context: WorkspaceContext | null;
  onNavigate: (page: Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}

const DIRECTIONS: { value: FieldTraceDirection; label: string }[] = [
  { value: 'upstream', label: 'Where it comes from' },
  { value: 'downstream', label: 'What it feeds' },
  { value: 'both', label: 'Both' },
];

function readDirection(value: string | null): FieldTraceDirection {
  return value === 'upstream' || value === 'downstream' || value === 'both' ? value : 'upstream';
}

interface TraceParams {
  object: string;
  field: string;
  direction: FieldTraceDirection;
}

function readParams(): TraceParams {
  const params = new URLSearchParams(window.location.search);
  return {
    object: params.get('object')?.trim() ?? '',
    field: params.get('field')?.trim() ?? '',
    direction: readDirection(params.get('dir')),
  };
}

function writeParams(params: TraceParams): void {
  const url = new URL(window.location.href);
  url.pathname = pagePath('field-trace');
  url.hash = '';
  for (const [key, value] of [['object', params.object], ['field', params.field]] as const) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  if (params.direction === 'upstream') url.searchParams.delete('dir');
  else url.searchParams.set('dir', params.direction);
  const next = `${url.pathname}${url.search}`;
  if (next === `${window.location.pathname}${window.location.search}`) return;
  window.history.replaceState(null, '', next);
}

/** The fields an object offers: its own list plus any that only appear in field-level links. */
function fieldOptions(objects: TraceableObject[], graph: ReturnType<typeof buildLineageGraph>, object: string): string[] {
  const own = objects.find((candidate) => candidate.object.toLowerCase() === object.toLowerCase())?.fields ?? [];
  const merged = new Map<string, string>();
  for (const name of [...own, ...linkedFieldNames(graph, object)]) {
    if (!merged.has(name.toLowerCase())) merged.set(name.toLowerCase(), name);
  }
  return [...merged.values()].sort((a, b) => a.localeCompare(b));
}

function HopRow({ hop, onFocusObject }: { hop: FieldHop; onFocusObject?: (target: FocusObject) => void }) {
  const focus: FocusObject = hop.via === 'transform'
    ? { kind: 'transform', apiName: hop.viaId.replace(/^transform:/, '') }
    : { kind: 'lineage-edge', apiName: hop.viaId };
  const page: Page = hop.via === 'transform' ? 'data-transforms' : 'lineage';
  return (
    <li className="rounded-lg border border-line bg-surface px-3.5 py-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 text-sm text-ink">{describeFieldHop(hop)}</p>
        <div className="flex shrink-0 items-center gap-2">
          <Badge tone={hop.confidence === 'exact' ? 'success' : 'warning'} title={hop.confidence === 'exact' ? 'Named directly in the metadata.' : 'Worked out by DCAT from a formula or summary.'}>
            {hop.confidence === 'exact' ? 'Named in metadata' : 'Derived by DCAT'}
          </Badge>
          {onFocusObject ? (
            <a
              href={focusHref(page, focus)}
              className="text-xs font-medium text-brand underline-offset-2 hover:underline"
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                onFocusObject(focus);
              }}
            >
              Open {hop.via === 'transform' ? 'transform' : 'mapping'}
            </a>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {children}
    </div>
  );
}

function FieldTraceView({
  inventory,
  freshness,
  onFocusObject,
}: {
  inventory: InventorySnapshot;
  freshness: ReactNode;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const graph = useMemo(() => buildLineageGraph(inventory), [inventory]);
  const objects = useMemo(() => listTraceableObjects(inventory), [inventory]);
  const suggestions = useMemo(() => suggestFieldTraces(graph, 6), [graph]);
  const [params, setParams] = useState<TraceParams>(readParams);

  // Back/forward and in-app links change the URL under us.
  useEffect(() => {
    const onPop = () => setParams(readParams());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const update = (patch: Partial<TraceParams>) => {
    const next = { ...params, ...patch };
    setParams(next);
    writeParams(next);
  };

  const objectChoices = useMemo(() => {
    const known = new Set(objects.map((object) => object.object.toLowerCase()));
    const linkedOnly = suggestions
      .filter((ref) => !known.has(ref.object.toLowerCase()))
      .map((ref): TraceableObject => ({ object: ref.object, kind: ref.kind === 'dlo' ? 'dlo' : 'dmo', label: ref.object, dataSpace: null, fields: [] }));
    return [...objects, ...linkedOnly];
  }, [objects, suggestions]);

  const fields = useMemo(
    () => (params.object ? fieldOptions(objects, graph, params.object) : []),
    [objects, graph, params.object],
  );
  const trace = useMemo(
    () => (params.object && params.field ? traceFieldLineage(graph, { object: params.object, field: params.field }, params.direction) : null),
    [graph, params],
  );

  const upstream = trace?.hops.filter((hop) => hop.direction === 'upstream').sort((a, b) => a.distance - b.distance) ?? [];
  const downstream = trace?.hops.filter((hop) => hop.direction === 'downstream').sort((a, b) => a.distance - b.distance) ?? [];

  return (
    <>
      <PageIntro
        title="Field Trace"
        description="Follow one field back to where its value comes from, or forward to what it feeds, through every mapping and transform that names it."
        meta={freshness}
      />

      <Panel className="mb-5">
        <SectionHeading title="Pick a field" description="Choose an object and one of its fields, or start from a suggestion." />
        <div className="mt-3 grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <div>
            <label htmlFor="trace-object" className="label-xs mb-1.5 block">Object</label>
            <select
              id="trace-object"
              className="input h-10 w-full py-0 text-sm"
              value={params.object}
              onChange={(event) => update({ object: event.target.value, field: '' })}
            >
              <option value="">Choose an object…</option>
              <optgroup label="Data model objects (DMO)">
                {objectChoices.filter((object) => object.kind === 'dmo').map((object) => (
                  <option key={object.object} value={object.object}>{object.label === object.object ? object.object : `${object.label} (${object.object})`}</option>
                ))}
              </optgroup>
              <optgroup label="Data lake objects (DLO)">
                {objectChoices.filter((object) => object.kind === 'dlo').map((object) => (
                  <option key={object.object} value={object.object}>{object.label === object.object ? object.object : `${object.label} (${object.object})`}</option>
                ))}
              </optgroup>
            </select>
          </div>
          <div>
            <label htmlFor="trace-field" className="label-xs mb-1.5 block">Field</label>
            <select
              id="trace-field"
              className="input h-10 w-full py-0 text-sm"
              value={params.field}
              disabled={!params.object}
              onChange={(event) => update({ field: event.target.value })}
            >
              <option value="">{params.object ? 'Choose a field…' : 'Choose an object first'}</option>
              {fields.map((field) => <option key={field} value={field}>{field}</option>)}
            </select>
          </div>
          <div className="self-end">
            <div className="inline-flex flex-wrap gap-1 rounded-lg border border-line bg-surface p-1" role="group" aria-label="Trace direction">
              {DIRECTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={params.direction === option.value}
                  onClick={() => update({ direction: option.value })}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    params.direction === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>
        {suggestions.length > 0 ? (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <span className="text-xs text-ink-soft">Try:</span>
            {suggestions.map((ref) => (
              <button
                key={`${ref.object}.${ref.field}`}
                type="button"
                className="btn-secondary px-2.5 py-1 text-xs"
                onClick={() => update({ object: ref.object, field: ref.field, direction: 'upstream' })}
              >
                <span className="mono">{ref.object}.{ref.field}</span>
              </button>
            ))}
          </div>
        ) : null}
      </Panel>

      {!trace ? (
        <EmptyState
          title="Choose a field to trace"
          description="DCAT follows the field-level links that mappings and transforms name. Where Salesforce stops describing a field, the trace says so rather than guessing."
        />
      ) : (
        <div className="space-y-5">
          <Panel>
            <SectionHeading
              title={`${trace.start.object}.${trace.start.field}`}
              description={
                trace.hops.length === 0
                  ? 'No field-level links name this field.'
                  : `${trace.hops.length} link${trace.hops.length === 1 ? '' : 's'} across ${trace.refs.length} field${trace.refs.length === 1 ? '' : 's'}.`
              }
              action={
                <Button
                  variant="secondary"
                  className="px-2.5 py-1 text-xs"
                  onClick={() => downloadTextFile(
                    `dcat-field-trace-${trace.start.object}-${trace.start.field}.md`,
                    exportFieldTraceMarkdown(trace, inventory.org.alias),
                    'text/markdown',
                  )}
                >
                  Export write-up (Markdown)
                </Button>
              }
            />
            {trace.hops.length > 0 ? <div className="mt-3"><FieldTraceCanvas trace={trace} /></div> : null}
            <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-soft">
              <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-0.5 w-6 bg-brand" /> Named in metadata</span>
              <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block w-6 border-t-2 border-dashed border-warning" /> Derived by DCAT (formulas, summaries)</span>
            </p>
          </Panel>

          <Panel>
            <SectionHeading title="Hop by hop" description="The same trace in words, nearest links first." />
            <div className="mt-3 space-y-5">
              {(params.direction === 'upstream' || params.direction === 'both') ? (
                <Section title="Where it comes from">
                  {upstream.length > 0 ? (
                    <ol className="space-y-2" aria-label="Upstream links">
                      {upstream.map((hop) => <HopRow key={hop.id} hop={hop} onFocusObject={onFocusObject} />)}
                    </ol>
                  ) : <p className="text-sm text-ink-soft">No field-level source was found.</p>}
                </Section>
              ) : null}
              {(params.direction === 'downstream' || params.direction === 'both') ? (
                <Section title="What it feeds">
                  {downstream.length > 0 ? (
                    <ol className="space-y-2" aria-label="Downstream links">
                      {downstream.map((hop) => <HopRow key={hop.id} hop={hop} onFocusObject={onFocusObject} />)}
                    </ol>
                  ) : <p className="text-sm text-ink-soft">No field-level consumer was found.</p>}
                </Section>
              ) : null}
            </div>
          </Panel>

          {trace.stops.length > 0 ? (
            <Panel>
              <SectionHeading
                title="Where the trace ends"
                description="Salesforce stops naming fields at these points. This is a limit of the metadata, not proof that nothing lies beyond."
              />
              <ul className="mt-3 space-y-2" aria-label="Where the trace ends">
                {trace.stops.map((stop) => (
                  <li key={`${stop.direction}-${stop.ref.object}-${stop.ref.field}`} className="rounded-lg bg-surface-alt px-3.5 py-2.5 text-sm">
                    <p className="mono text-xs text-ink">{stop.ref.object}.{stop.ref.field}</p>
                    <p className="mt-0.5 text-ink-soft">{stop.reason}</p>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}
          {trace.truncated ? <p className="text-xs text-ink-soft">The trace was cut short at its depth limit.</p> : null}
        </div>
      )}

      <p className="mt-4 text-[11px] text-ink-faint">
        Data Cloud also has its own lineage view (Data Governance &gt; Lineage). Field Trace complements it by reading each transform and mapping in plain language and by labelling every link as named in metadata or derived.
      </p>
    </>
  );
}

export function FieldTrace({ context, onFocusObject }: FieldTraceProps) {
  const query = useInventory(context);
  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => <FieldTraceView inventory={inventory} freshness={freshness} onFocusObject={onFocusObject} />}
    </InventoryBoundary>
  );
}
