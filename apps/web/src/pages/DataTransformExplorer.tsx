import { useDeferredValue, useEffect, useRef, useState } from 'react';
import type { DataTransform, InventorySnapshot, RetrievalStatus, TransformRun } from '@dcat/core';
import { downloadTextFile, exportCsvTable, exportInventoryJson, exportInventoryMarkdown } from '@dcat/exporters';
import { EmptyState, ErrorState, LoadingState } from '../components/DataStates.tsx';
import { ExportMenu } from '../components/ExportMenu.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { Icon } from '../components/Icon.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { TransformDefinitionViewer } from '../components/transform/TransformDefinitionViewer.tsx';
import { TransformExplainer } from '../components/transform/TransformExplainer.tsx';
import { Badge, Button, CopyButton, DataTable, DetailDrawer, PaginatedList, SearchField, Tabs } from '../components/ui/index.ts';
import type { DataTableColumn, TabItem } from '../components/ui/index.ts';
import {
  familiesForFocusKind,
  focusFamilyPending,
  focusHref,
  focusNotFoundMessage,
  pageForFocus,
} from '../lib/focusLink.ts';
import { isFamilyLoading, shownFamilyCountLabel } from '../lib/inventoryDisplay.ts';
import { filterByQuery, safeDateText, sameName } from '../lib/inventory.ts';
import { canonicalDataSpace, dataSpaceOptions, matchesDataSpace, useDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { DataSpaceFilter } from '../components/DataSpaceFilter.tsx';
import { statusTone } from '../lib/statusTone.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { findCapability, resourceStatusMessage } from '../lib/resourceStatus.ts';
import { describeError, sanitizeDetail } from '../lib/userError.ts';
import { useInventory } from '../lib/useInventory.ts';
import { useTransformBundle, useTransformPrefetchProgress } from '../lib/useTransforms.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';
import type { Page } from '../navigation.ts';

interface DataTransformExplorerProps {
  context: WorkspaceContext | null;
  onNavigate?: (page: Page) => void;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onFocusObject?: (target: FocusObject) => void;
}

function transformId(transform: DataTransform): string {
  return transform.id ?? transform.apiName;
}

function shown(value: string | null | undefined, fallback = 'Not provided'): string {
  return value && value.trim() ? value : fallback;
}

function typeTone(type: string | null | undefined): 'brand' | 'neutral' {
  return type?.toLowerCase() === 'streaming' ? 'brand' : 'neutral';
}

function SectionMessage({ status, message, empty }: { status: RetrievalStatus; message?: string | null; empty: string }) {
  const detail = sanitizeDetail(message, '');
  if (status === 'forbidden') {
    return <p className="text-sm text-danger">Access denied. {detail}</p>;
  }
  if (status === 'unsupported') {
    return <p className="text-sm text-ink-soft">This metadata endpoint is unavailable for this org or API version. {detail}</p>;
  }
  if (status === 'error') {
    return <p className="text-sm text-danger">This section could not be loaded. {detail}</p>;
  }
  if (status === 'not-started') {
    return <p className="text-sm text-ink-soft">This section has not been requested yet.</p>;
  }
  return <p className="text-sm text-ink-soft">{empty}</p>;
}

function OverviewField({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-lg bg-surface-alt p-3">
      <p className="label-xs">{label}</p>
      <p className={`mt-1 text-sm text-ink ${mono ? 'mono break-all' : ''}`}>{value}</p>
    </div>
  );
}

interface KnownObject {
  apiName: string;
  label?: string | null;
  dataSpace?: string | null;
  kind: 'dlo' | 'dmo';
}

function ObjectRefList({ values, objects, objectsLoading = false, empty, onFocusObject }: {
  values: string[] | null | undefined;
  objects: KnownObject[];
  /** DLO/DMO families still loading: an unmatched name is not yet metadata-only. */
  objectsLoading?: boolean;
  empty: string;
  onFocusObject?: (target: FocusObject) => void;
}) {
  if (!values || values.length === 0) return <p className="text-sm text-ink-soft">{empty}</p>;
  return (
    <PaginatedList
      items={values}
      pageSize={25}
      getKey={(value) => value}
      container={(children) => <ul className="space-y-2">{children}</ul>}
      render={(value) => {
        // Transform metadata can differ in casing from the inventory names.
        const match = objects.find((object) => sameName(object.apiName, value));
        const focus: FocusObject | null = match ? { kind: match.kind, apiName: match.apiName } : null;
        return (
          <li className="rounded-lg border border-line bg-surface-alt px-3 py-2.5">
            {focus && onFocusObject ? (
              <a
                href={focusHref(pageForFocus(focus), focus)}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                  event.preventDefault();
                  onFocusObject(focus);
                }}
                className="mono break-all text-sm text-ink underline decoration-dotted underline-offset-2 transition-colors hover:text-brand"
                title={`Open ${value}`}
              >
                {value}
              </a>
            ) : (
              <p className="mono text-sm text-ink">{value}</p>
            )}
            <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
              <Badge tone={match ? 'success' : 'neutral'} dot>
                {match ? 'Known in inventory' : objectsLoading ? 'Checking inventory…' : 'Referenced by transform metadata only'}
              </Badge>
              {match?.label ? <span>{match.label}</span> : null}
              {match?.dataSpace ? <span className="mono">{match.dataSpace}</span> : null}
            </p>
          </li>
        );
      }}
    />
  );
}

function runColumns(): DataTableColumn<TransformRun>[] {
  return [
    {
      key: 'run',
      header: 'Run',
      sortValue: (run) => run.id,
      render: (run) => (
        <div className="min-w-0">
          <p className="mono text-ink">{run.id}</p>
          {run.message ? <p className="mt-0.5 text-xs text-ink-soft">{sanitizeDetail(run.message, 'Run finished.')}</p> : null}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      sortValue: (run) => run.status ?? null,
      render: (run) => <Badge tone={statusTone(run.status)}>{shown(run.status, 'Unknown')}</Badge>,
    },
    { key: 'started', header: 'Started', hideBelow: 'md', sortValue: (run) => run.startedAt ?? null, render: (run) => safeDateText(run.startedAt) },
    { key: 'ended', header: 'Ended', hideBelow: 'lg', sortValue: (run) => run.endedAt ?? null, render: (run) => safeDateText(run.endedAt) },
    {
      key: 'duration',
      header: 'Duration',
      hideBelow: 'lg',
      align: 'end',
      sortValue: (run) => run.durationMs ?? null,
      render: (run) => typeof run.durationMs === 'number' ? `${run.durationMs} ms` : '-',
    },
    {
      key: 'records',
      header: 'Records',
      align: 'end',
      sortValue: (run) => run.recordsProcessed ?? null,
      render: (run) => typeof run.recordsProcessed === 'number' ? run.recordsProcessed.toLocaleString() : '-',
    },
  ];
}

interface TransformDetailProps {
  context: WorkspaceContext;
  transform: DataTransform;
  inventory: InventorySnapshot;
  onClose: () => void;
  onFocusObject?: (target: FocusObject) => void;
  onNavigate?: (page: Page) => void;
}

function TransformDetail({ context, transform, inventory, onClose, onFocusObject, onNavigate }: TransformDetailProps) {
  const id = transformId(transform);
  const bundleQuery = useTransformBundle(context, id, transform, inventory.apiVersion);
  const preview = bundleQuery.isPlaceholderData;
  const bundle = bundleQuery.data;
  const bundleError = bundleQuery.isError ? describeError(bundleQuery.error, 'transform') : null;
  const detail = bundle?.transform ?? transform;
  const runs = bundle?.runs ?? [];
  const schedule = bundle?.schedule ?? null;
  const sections = bundle?.sections ?? {
    detail: 'not-started' as RetrievalStatus,
    runHistory: 'not-started' as RetrievalStatus,
    schedule: 'not-started' as RetrievalStatus,
  };
  const messages = bundle?.messages ?? { detail: null, runHistory: null, schedule: null };
  const knownObjects: KnownObject[] = [
    ...inventory.dlos.map((object) => ({
      apiName: object.apiName,
      label: object.label,
      dataSpace: object.dataSpace,
      kind: 'dlo' as const,
    })),
    ...inventory.dmos.map((object) => ({
      apiName: object.apiName,
      label: object.label,
      dataSpace: object.dataSpace,
      kind: 'dmo' as const,
    })),
  ];
  const rawMetadata = detail.raw ?? detail;

  const tabs: TabItem[] = [
    {
      id: 'overview',
      label: 'Overview',
      content: (
        <div className="space-y-5">
          {sections.detail === 'forbidden' || sections.detail === 'unsupported' || sections.detail === 'error' ? (
            <p className="rounded-lg border border-warning/25 bg-warning-soft px-3 py-2 text-xs text-ink-soft">
              <strong>Detail endpoint:</strong> {sanitizeDetail(messages.detail, resourceStatusMessage({
                family: 'data-transforms',
                status: sections.detail,
                endpoint: detail.provenance.sourceEndpoint,
              }))}
            </p>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <OverviewField label="Transform status" value={shown(detail.status, 'Unknown')} />
            <OverviewField label="Last run status" value={shown(detail.lastRunStatus, 'No run data')} />
            <OverviewField label="Type" value={shown(detail.type, 'Not provided')} />
            <OverviewField label="Transform ID" value={shown(detail.id ?? null, 'Not provided')} mono />
            <OverviewField label="Data space" value={shown(detail.dataSpace, 'Not provided')} />
            <OverviewField
              label="Schedule / cadence"
              value={shown(schedule?.cadence ?? detail.schedule, preview ? 'Loading from live detail…' : 'No schedule data returned')}
            />
            <OverviewField label="Owner" value={shown(detail.owner, 'Not provided')} />
            <OverviewField label="Created" value={safeDateText(detail.createdAt)} />
            <OverviewField label="Modified" value={safeDateText(detail.modifiedAt)} />
            <OverviewField label="Last run" value={safeDateText(detail.lastRunAt ?? schedule?.lastRunAt)} />
          </div>

          <div>
            <p className="label-xs">Description</p>
            <p className="mt-1 text-sm text-ink-soft">{shown(detail.description, 'No description was returned by the source metadata.')}</p>
          </div>

          <div className="rounded-lg border border-line p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm font-semibold text-ink">Schedule</p>
              <Badge tone="neutral">Read-only</Badge>
            </div>
            {preview ? (
              <p role="status" className="mt-3 text-xs text-ink-soft">Loading schedule from this org…</p>
            ) : (
              <dl className="mt-3 grid gap-x-6 gap-y-2 text-xs text-ink-soft sm:grid-cols-2">
                <div className="flex justify-between gap-3"><dt>Enabled</dt><dd>{schedule?.enabled === true ? 'Yes' : schedule?.enabled === false ? 'No' : 'Not provided'}</dd></div>
                <div className="flex justify-between gap-3"><dt>Timezone</dt><dd>{shown(schedule?.timezone)}</dd></div>
                <div className="flex justify-between gap-3"><dt>Next run</dt><dd>{safeDateText(schedule?.nextRunAt)}</dd></div>
                <div className="flex justify-between gap-3"><dt>Last run</dt><dd>{safeDateText(schedule?.lastRunAt)}</dd></div>
              </dl>
            )}
            {!preview && (sections.schedule === 'unsupported' || sections.schedule === 'forbidden' || sections.schedule === 'error') ? (
              <p className="mt-3 text-xs text-ink-soft">
                <strong>Schedule endpoint:</strong> {sanitizeDetail(messages.schedule, 'No schedule detail was returned.')}
              </p>
            ) : null}
          </div>

          <div className="rounded-lg border border-line p-4">
            <p className="label-xs">Provenance</p>
            {preview ? (
              <p role="status" className="mt-3 text-xs text-ink-soft">Loading live provenance…</p>
            ) : (
              <dl className="mt-3 grid gap-2 text-xs text-ink-soft">
                <div className="flex justify-between gap-3"><dt>Endpoint</dt><dd className="mono truncate">{detail.provenance.sourceEndpoint}</dd></div>
                <div className="flex justify-between gap-3"><dt>API version</dt><dd>{detail.provenance.apiVersion}</dd></div>
                <div className="flex justify-between gap-3"><dt>Confidence</dt><dd>{detail.provenance.confidence}</dd></div>
                <div className="flex justify-between gap-3"><dt>Retrieved</dt><dd>{safeDateText(detail.provenance.retrievedAt)}</dd></div>
              </dl>
            )}
          </div>
        </div>
      ),
    },
    {
      id: 'how-it-works',
      label: 'How it works',
      content: (
        <TransformExplainer
          explanation={bundle?.explanation}
          title={detail.label ?? detail.apiName}
          loading={preview}
          onNavigate={onNavigate}
        />
      ),
    },
    {
      id: 'lineage',
      label: 'Flow & Lineage',
      content: preview ? (
        <p role="status" className="text-sm text-ink-soft">Loading live lineage…</p>
      ) : (
        <div className="grid gap-5 md:grid-cols-2">
          <div>
            <p className="label-xs mb-2">Inputs</p>
            <ObjectRefList
              values={detail.inputs}
              objects={knownObjects}
              objectsLoading={isFamilyLoading(inventory, 'dlos') || isFamilyLoading(inventory, 'dmos')}
              empty="No input objects were returned by the source metadata."
              onFocusObject={onFocusObject}
            />
          </div>
          <div>
            <p className="label-xs mb-2">Outputs</p>
            <ObjectRefList
              values={detail.outputs}
              objects={knownObjects}
              objectsLoading={isFamilyLoading(inventory, 'dlos') || isFamilyLoading(inventory, 'dmos')}
              empty="No output objects were returned by the source metadata."
              onFocusObject={onFocusObject}
            />
          </div>
          <p className="text-xs text-ink-soft md:col-span-2">
            Links are shown only when the transform metadata names an object. No lineage is inferred from naming patterns.
          </p>
        </div>
      ),
    },
    {
      id: 'visual-definition',
      label: 'Visual Definition',
      content: preview ? (
        <p role="status" className="text-sm text-ink-soft">Loading live visual definition…</p>
      ) : detail.visualDefinition ? (
        <div className="space-y-3">
          <TransformDefinitionViewer definition={detail.visualDefinition} />
          {sections.detail === 'partial' ? (
            <p className="text-xs text-ink-soft">Some definition details were omitted to keep this view responsive. The raw metadata tab shows what was returned.</p>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-ink-soft">
          This org did not return Salesforce canvas coordinates for this transform. The Definition tab still shows the source definition when available.
        </p>
      ),
    },
    {
      id: 'definition',
      label: 'Definition',
      content: preview ? (
        <p role="status" className="text-sm text-ink-soft">Loading live definition…</p>
      ) : shown(detail.definition, '') ? (
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="label-xs">Source definition (read-only)</p>
            <Badge tone="neutral">Read-only</Badge>
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-line bg-surface-alt p-4 text-xs text-ink-soft">
            {detail.definition}
          </pre>
        </div>
      ) : (
        <p className="text-sm text-ink-soft">No transform definition was returned by this org or API version.</p>
      ),
    },
    {
      id: 'runs',
      label: preview ? 'Run History' : `Run History (${runs.length})`,
      content: preview ? (
        <p role="status" className="text-sm text-ink-soft">Loading run history from this org…</p>
      ) : sections.runHistory === 'available' || sections.runHistory === 'partial' ? (
        <div className="overflow-x-auto rounded-lg border border-line">
          <DataTable
            columns={runColumns()}
            rows={runs}
            getRowKey={(run) => run.id}
            ariaLabel="Transform run history"
            pageSize={50}
            emptyMessage="No runs were returned for this transform."
          />
        </div>
      ) : (
        <SectionMessage
          status={sections.runHistory}
          message={messages.runHistory}
          empty="No runs were returned for this transform."
        />
      ),
    },
    {
      id: 'raw',
      label: 'Raw Metadata',
      content: preview ? (
        <p role="status" className="text-sm text-ink-soft">Loading live metadata…</p>
      ) : (
        <pre className="overflow-x-auto rounded-lg border border-line bg-surface-alt p-3 text-xs text-ink-soft">
          {JSON.stringify(rawMetadata, null, 2)}
        </pre>
      ),
    },
  ];

  return (
    <DetailDrawer
      open
      title={detail.label ?? detail.apiName}
      subtitle={detail.apiName}
      breadcrumbs={`Data Transform Explorer / ${detail.label ?? detail.apiName}`}
      headerActions={
        <>
          <Badge tone="neutral">Read-only</Badge>
          <CopyButton value={detail.apiName} label="Copy API name" />
          {detail.id ? <CopyButton value={detail.id} label="Copy transform ID" icon="info" /> : null}
          {!preview ? <CopyButton value={JSON.stringify(rawMetadata, null, 2)} label="Copy metadata JSON" icon="book" /> : null}
        </>
      }
      onClose={onClose}
    >
      {preview ? (
        <p role="status" className="mb-3 flex items-center gap-2 rounded-lg border border-line bg-surface-alt px-3 py-2 text-xs text-ink-soft">
          <span className="skeleton h-2.5 w-2.5 rounded-full" aria-hidden="true" />
          Loading live detail and run history…
        </p>
      ) : null}
      {bundleQuery.isPending && !preview ? <LoadingState label="Loading transform detail..." /> : null}
      {bundleError && bundle ? (
        // A failed refetch keeps the last good bundle: show the error as a
        // banner and keep the detail tabs usable instead of hiding them.
        <div className="mb-3 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-sm text-danger" role="alert">
          <p className="font-medium">Couldn't refresh transform detail</p>
          <p className="mt-0.5 text-xs">{bundleError.message}{bundleError.hint ? ` ${bundleError.hint}` : ''}</p>
          <button
            type="button"
            className="btn-secondary mt-2 px-2.5 py-1 text-xs"
            disabled={bundleQuery.isFetching}
            onClick={() => void bundleQuery.refetch()}
          >
            {bundleQuery.isFetching ? 'Retrying…' : 'Try again'}
          </button>
        </div>
      ) : bundleError ? (
        <ErrorState
          title="Couldn't load transform detail"
          message={bundleError.message}
          hint={bundleError.hint}
          onRetry={() => void bundleQuery.refetch()}
        />
      ) : null}
      {bundle ? <Tabs items={tabs} label="Data transform detail sections" /> : null}
    </DetailDrawer>
  );
}

export function DataTransformExplorer({ context, focusObject, onFocusHandled, onFocusObject, onNavigate }: DataTransformExplorerProps) {
  const query = useInventory(context);
  const transformDetails = useTransformPrefetchProgress(context?.contextId ?? null);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [type, setType] = useState('all');
  const [storedSpace, setStoredSpace] = useDataSpacePreference(context);
  const [selectedApiName, setSelectedApiName] = useState<string | null>(null);
  const [exportMessage, setExportMessage] = useState('');
  const focusHandledRef = useRef(onFocusHandled);
  focusHandledRef.current = onFocusHandled;

  useEffect(() => {
    if (!focusObject || focusObject.kind !== 'transform' || !query.isSuccess) return;
    const transform = query.data?.dataTransforms.find((entry) => sameName(entry.apiName, focusObject.apiName));
    if (transform) {
      setSelectedApiName(transform.apiName);
      setSearch('');
      setType('all');
      setStoredSpace(null);
      focusHandledRef.current?.();
    } else if (!focusFamilyPending(query.data, familiesForFocusKind(focusObject.kind))) {
      setExportMessage(focusNotFoundMessage(focusObject));
      focusHandledRef.current?.();
    }
  }, [focusObject, query.isSuccess, query.data, setStoredSpace]);

  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => {
        const capability = findCapability(inventory, 'data-transforms');
        const spaceOptions = dataSpaceOptions(inventory, inventory.dataTransforms.map((transform) => transform.dataSpace));
        const activeSpace = canonicalDataSpace(spaceOptions, storedSpace);
        const transforms = filterByQuery(inventory.dataTransforms, deferredSearch, (transform) => [
          transform.label ?? '',
          transform.apiName,
          transform.status ?? '',
          transform.type ?? '',
          transform.lastRunStatus ?? '',
          transform.description ?? '',
          transform.dataSpace ?? '',
        ])
          .filter((transform) => type === 'all' || transform.type?.toLowerCase() === type)
          .filter((transform) => matchesDataSpace(transform.dataSpace, activeSpace));
        const hasFilters = deferredSearch.trim() !== '' || type !== 'all' || activeSpace !== null;
        const selected = inventory.dataTransforms.find((transform) => transform.apiName === selectedApiName) ?? null;

        const download = (format: 'csv' | 'json' | 'markdown') => {
          if (format === 'csv') {
            const contents = exportCsvTable(
              ['Transform ID', 'API name', 'Label', 'Type', 'Transform status', 'Last run status', 'Last run at', 'Data space', 'Source endpoint'],
              transforms.map((transform) => [
                transform.id,
                transform.apiName,
                transform.label,
                transform.type,
                transform.status,
                transform.lastRunStatus,
                transform.lastRunAt,
                transform.dataSpace,
                transform.provenance.sourceEndpoint,
              ]),
            );
            downloadTextFile(`dcat-transforms-${inventory.org.alias}.csv`, contents, 'text/csv');
          } else if (format === 'markdown') {
            downloadTextFile(
              `dcat-inventory-${inventory.org.alias}.md`,
              exportInventoryMarkdown(inventory),
              'text/markdown',
            );
          } else {
            downloadTextFile(
              `dcat-inventory-${inventory.org.alias}.json`,
              exportInventoryJson(inventory),
              'application/json',
            );
          }
          setExportMessage(`${format === 'markdown' ? 'Markdown' : format.toUpperCase()} export downloaded.`);
        };

        const exportItems: ExportMenuItem[] = [
          { id: 'csv', label: 'CSV', description: 'Visible transforms', icon: 'download', onSelect: () => download('csv') },
          { id: 'json', label: 'JSON', description: 'Current snapshot', icon: 'download', onSelect: () => download('json') },
          { id: 'markdown', label: 'Markdown', description: 'Complete architecture summary (full inventory)', icon: 'book', onSelect: () => download('markdown') },
        ];

        const columns: DataTableColumn<DataTransform>[] = [
          {
            key: 'transform',
            header: 'Transform',
            sortValue: (transform) => transform.label ?? transform.apiName,
            render: (transform) => (
              <div className="min-w-0">
                <p className="font-medium text-ink">{transform.label ?? transform.apiName}</p>
                <p className="mono mt-0.5 text-ink-faint">{transform.apiName}</p>
                {transform.description ? <p className="mt-1 truncate text-xs text-ink-soft">{transform.description}</p> : null}
              </div>
            ),
          },
          {
            key: 'type',
            header: 'Type',
            sortValue: (transform) => transform.type ?? null,
            render: (transform) => <Badge tone={typeTone(transform.type)}>{shown(transform.type, 'Unknown')}</Badge>,
          },
          {
            key: 'space',
            header: 'Data space',
            hideBelow: 'lg',
            sortValue: (transform) => transform.dataSpace ?? null,
            render: (transform) => (transform.dataSpace
              ? <span className="mono">{transform.dataSpace}</span>
              : <span className="text-ink-faint">—</span>),
          },
          {
            key: 'status',
            header: 'Transform status',
            hideBelow: 'sm',
            sortValue: (transform) => transform.status ?? null,
            render: (transform) => <Badge tone={statusTone(transform.status)}>{shown(transform.status, 'Unknown')}</Badge>,
          },
          {
            key: 'lastRun',
            header: 'Last run',
            hideBelow: 'md',
            sortValue: (transform) => transform.lastRunAt ?? null,
            render: (transform) => (
              <div>
                <p className="text-sm text-ink">{shown(transform.lastRunStatus, 'No run data')}</p>
                {transform.lastRunAt ? <p className="text-xs text-ink-faint">{safeDateText(transform.lastRunAt)}</p> : null}
              </div>
            ),
          },
          {
            key: 'action',
            header: <span className="sr-only">Actions</span>,
            render: (transform) => (
              <Button variant="quiet" onClick={() => setSelectedApiName(transform.apiName)} className="px-2 py-1 text-xs">
                Details
              </Button>
            ),
          },
        ];

        return (
          <>
            <ExportNotice mode={context?.mode ?? 'demo'} />
            <PageIntro
              title="Data Transform Explorer"
              description="Inspect batch and streaming transforms, their visual definitions, inputs and outputs, and available run history."
              actions={
                <>
                  <div className="w-full sm:w-64">
                    <SearchField
                      value={search}
                      onChange={setSearch}
                      placeholder="Search transforms"
                      label="Search data transforms"
                    />
                  </div>
                  <label className="w-full sm:w-44">
                    <span className="sr-only">Filter by transform type</span>
                    <select value={type} onChange={(event) => setType(event.target.value)} className="input h-9 py-1.5">
                      <option value="all">All types</option>
                      <option value="batch">Batch</option>
                      <option value="streaming">Streaming</option>
                    </select>
                  </label>
                  <DataSpaceFilter options={spaceOptions} value={activeSpace} onChange={setStoredSpace} className="w-full sm:w-44" />
                  {freshness}
                  <ExportMenu items={exportItems} />
                </>
              }
              meta={(
                <>
                  <Badge tone="brand">{shownFamilyCountLabel(inventory, 'data-transforms', transforms.length, inventory.dataTransforms.length, 'transforms')}</Badge>
                  {transformDetails && transformDetails.total > 0 ? (
                    <Badge tone={transformDetails.active ? 'brand' : 'neutral'}>
                      {`Data Transform Details ${transformDetails.completed}/${transformDetails.total} loaded`}
                      {transformDetails.failed > 0 ? ` · ${transformDetails.failed} failed` : ''}
                      {transformDetails.active || isFamilyLoading(inventory, 'data-transforms') ? ' · loading' : ''}
                    </Badge>
                  ) : null}
                </>
              )}
            />
            {exportMessage ? <p className="mb-4 text-xs text-ink-soft" role="status">{exportMessage}</p> : null}

            {capability && (capability.status === 'error' || capability.status === 'forbidden' || capability.status === 'unsupported') ? (
              <div className="mb-4 flex items-start gap-2 rounded-lg border border-warning/25 bg-warning-soft px-4 py-3 text-sm text-ink-soft" role="note">
                <Icon name="warning" size={17} className="mt-0.5 shrink-0 text-warning" />
                <span>{resourceStatusMessage(capability)} Any records below come from the inventory snapshot and are not invented by DCAT.</span>
              </div>
            ) : null}

            {transforms.length === 0 ? (
              <EmptyState
                title={capability?.status === 'forbidden' ? 'Access denied to Data Transforms' : (
                  capability?.status === 'unsupported' ? 'Data Transforms are unavailable'
                    : isFamilyLoading(inventory, 'data-transforms') ? 'Data Transforms are still loading'
                      : 'No data transforms found'
                )}
                description={isFamilyLoading(inventory, 'data-transforms')
                  ? 'Batches are still arriving; this result is not final yet.'
                  : capability && capability.status !== 'available'
                    ? resourceStatusMessage(capability)
                    : hasFilters
                      ? 'No transforms match the current search and filters.'
                      : 'No transforms were returned for this org or API version. Detail and run-history endpoints remain unavailable until metadata is present.'}
                icon="sparkles"
                action={hasFilters && !isFamilyLoading(inventory, 'data-transforms')
                  ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setSearch('');
                          setType('all');
                          setStoredSpace(null);
                        }}
                      >
                        Clear search and filters
                      </Button>
                    )
                  : undefined}
              />
            ) : (
              <>
                <div className="md:hidden">
                <PaginatedList
                  items={transforms}
                  pageSize={100}
                  getKey={transformId}
                  container={(children) => <div className="grid gap-2">{children}</div>}
                  render={(transform) => (
                    <button
                      type="button"
                      onClick={() => setSelectedApiName(transform.apiName)}
                      className="panel w-full p-4 text-left"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-semibold text-ink">{transform.label ?? transform.apiName}</p>
                          <p className="mono mt-1 truncate text-ink-faint">{transform.apiName}</p>
                        </div>
                        <Icon name="arrowRight" size={16} className="text-ink-faint" />
                      </div>
                      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
                        <Badge tone={typeTone(transform.type)}>{shown(transform.type, 'Unknown')}</Badge>
                        <Badge tone="neutral">{shown(transform.status, 'Status unknown')}</Badge>
                        {transform.dataSpace ? <Badge tone="neutral">{transform.dataSpace}</Badge> : null}
                        <span>{shown(transform.lastRunStatus, 'No run data')}</span>
                      </div>
                    </button>
                  )}
                />
                </div>
                <div className="panel hidden overflow-hidden md:block">
                  <DataTable
                    columns={columns}
                    rows={transforms}
                    getRowKey={transformId}
                    ariaLabel="Data Transform Explorer results"
                    pageSize={100}
                  />
                </div>
              </>
            )}

            {context && selected ? (
              <TransformDetail
                context={context}
                transform={selected}
                inventory={inventory}
                onClose={() => setSelectedApiName(null)}
                onFocusObject={onFocusObject}
                onNavigate={onNavigate}
              />
            ) : null}
          </>
        );
      }}
    </InventoryBoundary>
  );
}
