import { useDeferredValue, useMemo, useState } from 'react';
import type {
  TransformExplanation,
  TransformOutput,
  TransformOutputField,
  TransformStep,
  TransformStepKind,
} from '@dcat/core';
import {
  confidenceLabel,
  derivationLabel,
  describeOrigins,
  downloadTextFile,
  exportTransformExplanationMarkdown,
  exportTransformFieldsCsv,
} from '@dcat/exporters';
import { Badge, Button, DataTable, PaginatedList, SearchField } from '../ui/index.ts';
import type { BadgeTone, DataTableColumn } from '../ui/index.ts';
import type { Page } from '../../navigation.ts';
import { FieldTraceLink } from '../fieldTrace/FieldTraceLink.tsx';

const KIND_LABELS: Record<TransformStepKind, string> = {
  load: 'Read',
  filter: 'Filter',
  join: 'Join',
  formula: 'Calculate',
  window: 'Calculate across rows',
  aggregate: 'Summarise',
  append: 'Stack',
  select: 'Keep or remove fields',
  typeCast: 'Change type or name',
  split: 'Split',
  output: 'Write',
  unknown: 'Other step',
};

const KIND_TONES: Record<TransformStepKind, BadgeTone> = {
  load: 'neutral',
  filter: 'warning',
  join: 'brand',
  formula: 'success',
  window: 'success',
  aggregate: 'brand',
  append: 'neutral',
  select: 'neutral',
  typeCast: 'neutral',
  split: 'neutral',
  output: 'success',
  unknown: 'danger',
};

/** Steps that decide which rows reach an output or how they are combined. */
const SHAPING_KINDS: readonly TransformStepKind[] = ['filter', 'join', 'append', 'aggregate'];

const CONFIDENCE_TONES: Record<TransformOutputField['confidence'], BadgeTone> = {
  exact: 'success',
  derived: 'warning',
  unknown: 'neutral',
};

const CONFIDENCE_HELP: Record<TransformOutputField['confidence'], string> = {
  exact: 'Named directly by the transform definition.',
  derived: 'Worked out by DCAT from a formula, summary, or step it only partly models.',
  unknown: 'DCAT could not trace this field back to a source.',
};

function StepCard({ step, number, groupLabel }: { step: TransformStep; number: number; groupLabel: string | null }) {
  return (
    <li className="relative pl-11">
      <span
        aria-hidden="true"
        className="absolute top-3 left-0 flex size-8 items-center justify-center rounded-full border border-line bg-surface-alt text-xs font-semibold text-ink-soft"
      >
        {number}
      </span>
      <div className="rounded-lg border border-line bg-surface p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={KIND_TONES[step.kind]}>{KIND_LABELS[step.kind]}</Badge>
          <p className="text-sm font-semibold text-ink">{step.label}</p>
          {groupLabel ? <Badge tone="neutral" title="Salesforce shows this step inside this box on its canvas">in {groupLabel}</Badge> : null}
          {!step.explained ? <Badge tone="danger" dot>Not translated</Badge> : null}
        </div>
        <p className="mt-2 text-sm text-ink">{step.sentence}</p>
        {step.details.length > 0 ? (
          <details className="mt-2 group">
            <summary className="cursor-pointer text-xs font-medium text-brand">Show settings ({step.details.length})</summary>
            <dl className="mt-2 grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
              {step.details.map((detail, index) => (
                <div key={`${detail.label}-${index}`} className="contents">
                  <dt className="text-ink-soft">{detail.label}</dt>
                  <dd className="mono break-words whitespace-pre-wrap text-ink">{detail.value}</dd>
                </div>
              ))}
            </dl>
          </details>
        ) : null}
      </div>
    </li>
  );
}

function ShapingPanel({ explanation, output }: { explanation: TransformExplanation; output: TransformOutput }) {
  const byId = useMemo(() => new Map(explanation.steps.map((step) => [step.id, step])), [explanation]);
  const shaping = output.upstreamStepIds
    .map((id) => byId.get(id))
    .filter((step): step is TransformStep => Boolean(step) && SHAPING_KINDS.includes(step!.kind));
  if (shaping.length === 0) {
    return <p className="text-sm text-ink-soft">No filters, joins, or summaries sit between the source and this output.</p>;
  }
  return (
    <ol className="space-y-2" aria-label={`What shapes ${output.dataset}`}>
      {shaping.map((step) => (
        <li key={step.id} className="flex flex-wrap items-start gap-2 rounded-lg bg-surface-alt px-3 py-2 text-sm">
          <Badge tone={KIND_TONES[step.kind]}>{KIND_LABELS[step.kind]}</Badge>
          <span className="min-w-0 flex-1 text-ink">{step.sentence}</span>
        </li>
      ))}
    </ol>
  );
}

/** The expression is already shown for calculated fields; do not repeat it as a hop. */
function shownHops(field: TransformOutputField) {
  return field.via.filter((hop) => !(field.expression && (hop.kind === 'formula' || hop.kind === 'window')));
}

function fieldColumns(dataset: string, onNavigate?: (page: Page) => void): DataTableColumn<TransformOutputField>[] {
  return [
    {
      key: 'target',
      header: 'Output field',
      sortValue: (field) => field.target.toLowerCase(),
      cellClassName: 'min-w-44',
      render: (field) => <span className="mono break-words text-sm text-ink">{field.target}</span>,
    },
    {
      key: 'origins',
      header: 'Built from',
      hideBelow: 'sm',
      render: (field) => <span className="mono break-words text-xs text-ink-soft">{describeOrigins(field)}</span>,
    },
    {
      key: 'how',
      header: 'How',
      sortValue: (field) => field.derivation,
      render: (field) => (
        <div className="min-w-0">
          <p className="text-sm text-ink">{derivationLabel(field.derivation)}</p>
          {field.expression ? <code className="mono mt-0.5 block break-words text-xs text-ink-soft">{field.expression}</code> : null}
          {shownHops(field).length > 0 ? (
            <ul className="mt-1 space-y-0.5 text-xs text-ink-soft">
              {shownHops(field).slice(0, 3).map((hop) => <li key={`${hop.stepId}-${hop.text}`}>{hop.text}</li>)}
            </ul>
          ) : null}
        </div>
      ),
    },
    {
      key: 'trace',
      header: <span className="sr-only">Trace</span>,
      hideBelow: 'md',
      render: (field) => <FieldTraceLink object={dataset} field={field.target} onNavigate={onNavigate} />,
    },
    {
      key: 'confidence',
      header: 'Confidence',
      align: 'end',
      sortValue: (field) => field.confidence,
      render: (field) => (
        <Badge tone={CONFIDENCE_TONES[field.confidence]} title={CONFIDENCE_HELP[field.confidence]}>
          {confidenceLabel(field.confidence)}
        </Badge>
      ),
    },
  ];
}

interface TransformExplainerProps {
  explanation: TransformExplanation | null | undefined;
  /** Name used in exports ("How <title> works"). */
  title: string;
  /** Detail is still loading from the org. */
  loading?: boolean;
  /** Lets output fields open Field Trace in-app. */
  onNavigate?: (page: Page) => void;
}

/**
 * Business-facing account of a transform: what each step does in plain
 * language, which filters and joins shape each output, and where every output
 * field comes from.
 */
export function TransformExplainer({ explanation, title, loading = false, onNavigate }: TransformExplainerProps) {
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query).trim().toLowerCase();
  const [kind, setKind] = useState<TransformStepKind | 'all'>('all');
  const [outputIndex, setOutputIndex] = useState(0);
  const [fieldQuery, setFieldQuery] = useState('');
  const deferredFieldQuery = useDeferredValue(fieldQuery).trim().toLowerCase();

  const groupLabels = useMemo(
    () => new Map((explanation?.groups ?? []).map((group) => [group.id, group.label])),
    [explanation],
  );

  if (loading) return <p role="status" className="text-sm text-ink-soft">Loading the transform definition…</p>;
  if (!explanation) {
    return (
      <p className="text-sm text-ink-soft">
        Step detail was not returned for this transform, so DCAT cannot explain how it works. The Definition and Raw Metadata tabs show whatever Salesforce did return.
      </p>
    );
  }
  if (!explanation.supported) {
    return (
      <div className="rounded-lg border border-line bg-surface-alt p-4 text-sm text-ink-soft">
        <p className="font-medium text-ink">No step-by-step detail</p>
        <p className="mt-1">{explanation.reason ?? 'Salesforce did not return the steps of this transform.'}</p>
      </div>
    );
  }

  const kindsPresent = [...new Set(explanation.steps.map((step) => step.kind))];
  const visible = explanation.steps
    .map((step, index) => ({ step, number: index + 1 }))
    .filter(({ step }) => (kind === 'all' || step.kind === kind)
      && (!deferredQuery || `${step.label} ${step.sentence}`.toLowerCase().includes(deferredQuery)));

  const output = explanation.outputs[Math.min(outputIndex, Math.max(0, explanation.outputs.length - 1))];
  const outputFields = (output?.fields ?? []).filter((field) => !deferredFieldQuery
    || `${field.target} ${field.source} ${describeOrigins(field, 50)} ${field.expression ?? ''}`.toLowerCase().includes(deferredFieldQuery));

  return (
    <div className="space-y-6">
      <p className="text-sm text-ink-soft" role="status">
        {explanation.steps.length} step{explanation.steps.length === 1 ? '' : 's'} produce{explanation.steps.length === 1 ? 's' : ''}{' '}
        {explanation.outputs.length} output object{explanation.outputs.length === 1 ? '' : 's'}.
        {explanation.unexplained > 0 ? ` ${explanation.unexplained} step${explanation.unexplained === 1 ? ' is' : 's are'} of a kind DCAT does not translate yet; their settings are shown as recorded.` : ''}
        {explanation.truncated ? ' This explanation was shortened to keep it a manageable size.' : ''}
      </p>

      <section aria-label="What shapes the output" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">What shapes the data</h3>
          {explanation.outputs.length > 1 ? (
            <label className="flex items-center gap-2 text-xs text-ink-soft">
              Output
              <select
                className="input h-9 py-0 text-xs"
                value={outputIndex}
                onChange={(event) => { setOutputIndex(Number(event.target.value)); setFieldQuery(''); }}
              >
                {explanation.outputs.map((candidate, index) => (
                  <option key={candidate.stepId} value={index}>{candidate.dataset}</option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
        {output ? <ShapingPanel explanation={explanation} output={output} /> : (
          <p className="text-sm text-ink-soft">This transform does not write to an output object.</p>
        )}
      </section>

      {output ? (
        <section aria-label="Output fields" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">
              Fields written to <span className="mono">{output.dataset}</span>
              {output.writeMode ? <Badge tone="neutral" className="ml-2">{output.writeMode.toLowerCase()}</Badge> : null}
            </h3>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                className="px-2.5 py-1 text-xs"
                onClick={() => downloadTextFile(`dcat-transform-fields-${title}.csv`, exportTransformFieldsCsv(explanation, output.dataset), 'text/csv')}
              >
                Export fields (CSV)
              </Button>
              <Button
                variant="secondary"
                className="px-2.5 py-1 text-xs"
                onClick={() => downloadTextFile(`dcat-transform-${title}.md`, exportTransformExplanationMarkdown(explanation, title), 'text/markdown')}
              >
                Export write-up (Markdown)
              </Button>
            </div>
          </div>
          <SearchField value={fieldQuery} onChange={setFieldQuery} label="Search output fields" placeholder="Search by field, source, or formula" />
          <div className="overflow-x-auto rounded-lg border border-line">
            <DataTable
              columns={fieldColumns(output.dataset, onNavigate)}
              rows={outputFields}
              getRowKey={(field) => `${output.stepId}:${field.target}`}
              ariaLabel={`Fields written to ${output.dataset}`}
              pageSize={25}
              emptyMessage="No output fields match this search."
            />
          </div>
        </section>
      ) : null}

      <section aria-label="Step-by-step explanation" className="space-y-3">
        <h3 className="text-sm font-semibold text-ink">Step by step</h3>
        <div className="flex flex-wrap items-center gap-2">
          <SearchField value={query} onChange={setQuery} label="Search steps" placeholder="Search steps" className="min-w-48 flex-1" />
          <div className="graph-segmented inline-flex flex-wrap gap-1 rounded-lg border border-line bg-surface p-1" role="group" aria-label="Filter steps by type">
            {(['all', ...kindsPresent] as const).map((candidate) => (
              <button
                key={candidate}
                type="button"
                aria-pressed={kind === candidate}
                onClick={() => setKind(candidate)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  kind === candidate ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'
                }`}
              >
                {candidate === 'all' ? 'All' : KIND_LABELS[candidate]}
              </button>
            ))}
          </div>
        </div>
        <PaginatedList
          items={visible}
          pageSize={25}
          getKey={({ step }) => step.id}
          resetSignal={`${kind}|${deferredQuery}`}
          emptyMessage="No steps match."
          container={(children) => <ol className="space-y-3">{children}</ol>}
          render={({ step, number }) => (
            <StepCard step={step} number={number} groupLabel={step.group ? groupLabels.get(step.group) ?? null : null} />
          )}
        />
      </section>
    </div>
  );
}
