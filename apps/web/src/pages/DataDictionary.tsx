import { useDeferredValue, useMemo, useState } from 'react';
import type { MouseEvent } from 'react';
import {
  downloadTextFile,
  exportCsvTable,
  exportInventoryJson,
} from '@dcat/exporters';
import { isFamilyLoading, shownCountLabel } from '../lib/inventoryDisplay.ts';
import { buildDictionaryRows } from '../lib/inventory.ts';
import { canonicalDataSpace, dataSpaceOptions, matchesDataSpace, useDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { DataSpaceFilter } from '../components/DataSpaceFilter.tsx';
import { EmptyState } from '../components/DataStates.tsx';
import { ExportMenu } from '../components/ExportMenu.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { Icon } from '../components/Icon.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, ColumnSortControls, DataTable, PaginatedList, Panel, SearchField, sortRowsByColumn } from '../components/ui/index.ts';
import type { DataTableColumn, DataTableSortState } from '../components/ui/index.ts';
import { useInventory } from '../lib/useInventory.ts';
import { focusHref, pageForFocus } from '../lib/focusLink.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';
import { FieldTraceLink } from '../components/fieldTrace/FieldTraceLink.tsx';
import type { WorkspaceContext } from '../lib/workspace.ts';
import type { DictionaryRow } from '../lib/inventory.ts';
import type { InventorySnapshot } from '@dcat/core';

function impactTargetId(row: DictionaryRow): string {
  return `field:${row.objectType.toLowerCase()}:${row.objectApiName}:${row.field.apiName}`;
}

function impactHref(row: DictionaryRow): string {
  return `${pagePath('change-impact')}?target=${encodeURIComponent(impactTargetId(row))}`;
}

function makeColumns(
  onNavigate?: (page: Page) => void,
  onFocusObject?: (target: FocusObject) => void,
): DataTableColumn<DictionaryRow>[] {
  return [
  {
    key: 'object',
    header: 'Object',
    sortValue: (row) => `${row.objectLabel} ${row.objectApiName}`,
    render: (row) => {
      const focus: FocusObject = {
        kind: row.objectType === 'DMO' ? 'dmo' : 'dlo',
        apiName: row.objectApiName,
      };
      return (
        <div className="min-w-0">
          <a
            href={focusHref(pageForFocus(focus), focus)}
            onClick={(event) => {
              if (!onFocusObject) return;
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onFocusObject(focus);
            }}
            className="inline-block -my-2 py-2 font-medium text-ink underline decoration-dotted underline-offset-2 transition-colors hover:text-brand"
            title={`Open ${row.objectApiName}`}
          >
            {row.objectLabel}
          </a>
          <p className="mono mt-0.5 text-ink-faint">{row.objectApiName}</p>
        </div>
      );
    },
  },
  {
    key: 'type',
    header: 'Type',
    sortValue: (row) => row.objectType,
    render: (row) => <Badge tone={row.objectType === 'DMO' ? 'brand' : 'neutral'}>{row.objectType}</Badge>,
  },
  { key: 'field', header: 'Field', sortValue: (row) => row.field.apiName, render: (row) => <span className="mono text-ink">{row.field.apiName}</span> },
  { key: 'label', header: 'Label', sortValue: (row) => row.field.label ?? null, render: (row) => row.field.label ?? '—', hideBelow: 'md' },
  { key: 'dataType', header: 'Data type', sortValue: (row) => row.field.dataType ?? null, render: (row) => <span className="mono">{row.field.dataType ?? '—'}</span> },
  {
    key: 'key',
    header: 'Key',
    sortValue: (row) => (row.field.isPrimaryKey ? 0 : 1),
    render: (row) => (row.field.isPrimaryKey ? <Badge tone="success">Primary</Badge> : <span className="text-ink-faint">—</span>),
  },
  // Rows carry '—' for a missing space (render/export share it); the sort
  // key must be null so spaceless rows sort last like every other explorer.
  { key: 'space', header: 'Data space', sortValue: (row) => (row.dataSpace === '—' ? null : row.dataSpace), render: (row) => <span className="mono">{row.dataSpace}</span>, hideBelow: 'lg' },
  {
    key: 'trace',
    header: <span className="sr-only">Trace</span>,
    render: (row) => <FieldTraceLink object={row.objectApiName} field={row.field.apiName} onNavigate={onNavigate} />,
  },
  {
    key: 'impact',
    header: <span className="sr-only">Impact</span>,
    render: (row) => {
      const href = impactHref(row);
      const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
        if (!onNavigate) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        window.history.pushState(null, '', href);
        onNavigate('change-impact');
      };
      return (
        <a href={href} onClick={onClick} className="inline-block -my-2 px-1 py-2 text-xs font-semibold text-brand underline underline-offset-2">
          Analyze impact
        </a>
      );
    },
  },
];
}

type ExportFormat = 'json' | 'csv' | 'markdown';

const formatLabels: Record<ExportFormat, string> = { csv: 'CSV', markdown: 'Markdown', json: 'JSON' };

const DICTIONARY_CSV_HEADERS = [
  'Object type',
  'Object API name',
  'Object label',
  'Data space',
  'Field API name',
  'Field label',
  'Description',
  'Data type',
  'Primary key',
  'Nullable',
  'Source endpoint',
];

/**
 * CSV and Markdown export the rows currently visible (search, type, and
 * Data Space filters), matching every other explorer. Only JSON is the
 * complete inventory, which its menu label says plainly.
 */
function exportText(inventory: InventorySnapshot, rows: DictionaryRow[], totalRows: number, format: ExportFormat): { contents: string; mimeType: string; extension: string } {
  if (format === 'csv') {
    return {
      contents: exportCsvTable(
        DICTIONARY_CSV_HEADERS,
        rows.map((row) => [
          row.objectType,
          row.objectApiName,
          row.objectLabel,
          row.dataSpace,
          row.field.apiName,
          row.field.label,
          row.field.description,
          row.field.dataType,
          row.field.isPrimaryKey ? 'Yes' : 'No',
          row.field.isNullable === null || row.field.isNullable === undefined ? null : row.field.isNullable ? 'Yes' : 'No',
          row.field.provenance?.sourceEndpoint,
        ]),
      ),
      mimeType: 'text/csv',
      extension: 'csv',
    };
  }
  if (format === 'markdown') {
    const cell = (value: string | null | undefined) => (value ?? '')
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|')
      .replace(/\r\n|\r|\n/g, ' ')
      .replace(/</g, '&lt;');
    const lines = [
      '# Data Dictionary',
      '',
      `Fields matching the current filters in ${inventory.org.alias} (${rows.length} of ${totalRows}).`,
      '',
      '| Object | Type | Field | Label | Data type | Data space |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows.map((row) => `| ${cell(row.objectLabel)} (${cell(row.objectApiName)}) | ${row.objectType} | \`${cell(row.field.apiName)}\` | ${cell(row.field.label)} | ${cell(row.field.dataType)} | ${cell(row.dataSpace)} |`),
      '',
    ];
    return { contents: lines.join('\n'), mimeType: 'text/markdown', extension: 'md' };
  }
  return { contents: exportInventoryJson(inventory), mimeType: 'application/json', extension: 'json' };
}

export function DataDictionary({ context, onNavigate, onFocusObject }: {
  context: WorkspaceContext | null;
  onNavigate?: (page: Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const query = useInventory(context);
  const [search, setSearch] = useState('');
  // Deferred filtering: typing stays responsive while the (potentially
  // 100k-row) filter catches up as a transition instead of blocking input.
  const deferredSearch = useDeferredValue(search);
  const [type, setType] = useState<'all' | 'DLO' | 'DMO'>('all');
  const [storedSpace, setStoredSpace] = useDataSpacePreference(context);
  const [message, setMessage] = useState('');
  // Lifted so the phone sort controls and the desktop table headers drive
  // one shared sort (the table is hidden on phones, cards on desktop).
  const [sort, setSort] = useState<DataTableSortState | null>(null);
  const columns = makeColumns(onNavigate, onFocusObject);
  // Build the row set and its lowercase search haystacks once per snapshot
  // identity, not per render/keystroke. InventoryBoundary passes
  // query.data itself to the render prop, so this stays in sync with the
  // inventory the rows below render against.
  const dictionaryData = useMemo(() => {
    const rows = query.data ? buildDictionaryRows(query.data) : [];
    const haystacks = rows.map((row) => [
      row.objectType,
      row.objectApiName,
      row.objectLabel,
      row.dataSpace,
      row.field.apiName,
      row.field.label ?? '',
      row.field.dataType ?? '',
      row.field.description ?? '',
    ].join(' ').toLowerCase());
    const spaces = query.data
      ? dataSpaceOptions(query.data, [
        ...query.data.dlos.map((object) => object.dataSpace),
        ...query.data.dmos.map((object) => object.dataSpace),
      ])
      : [];
    return { rows, haystacks, spaces };
  // Keyed on the consumed family arrays (see ObjectExplorer): merges that
  // preserve array identity do not rebuild the row set.
  }, [query.data?.dlos, query.data?.dmos, query.data?.dataSpaces]);

  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => {
        const useMemoized = inventory === query.data;
        const allRows = useMemoized ? dictionaryData.rows : buildDictionaryRows(inventory);
        const haystacks = useMemoized ? dictionaryData.haystacks : null;
        const spaceOptions = useMemoized
          ? dictionaryData.spaces
          : dataSpaceOptions(inventory, [
            ...inventory.dlos.map((object) => object.dataSpace),
            ...inventory.dmos.map((object) => object.dataSpace),
          ]);
        const activeSpace = canonicalDataSpace(spaceOptions, storedSpace);
        const hasFilters = deferredSearch.trim() !== '' || type !== 'all' || activeSpace !== null;
        const terms = deferredSearch.toLowerCase().trim().split(/\s+/).filter(Boolean);
        const rows = allRows.filter((row, index) => {
          if (type !== 'all' && row.objectType !== type) return false;
          // Rows for objects with no recorded space carry '—' and never
          // match a named space (the strict list rule, as elsewhere).
          if (!matchesDataSpace(row.dataSpace, activeSpace)) return false;
          if (terms.length === 0) return true;
          const haystack = haystacks?.[index] ?? [
            row.objectType,
            row.objectApiName,
            row.objectLabel,
            row.dataSpace,
            row.field.apiName,
            row.field.label ?? '',
            row.field.dataType ?? '',
            row.field.description ?? '',
          ].join(' ').toLowerCase();
          return terms.every((term) => haystack.includes(term));
        });

        const download = (format: ExportFormat) => {
          const output = exportText(inventory, rows, allRows.length, format);
          downloadTextFile(`dcat-inventory-${inventory.org.alias}.${output.extension}`, output.contents, output.mimeType);
          setMessage(`${formatLabels[format]} export downloaded.`);
        };

        const exportItems: ExportMenuItem[] = [
          { id: 'csv', label: 'CSV', description: `Visible fields (${rows.length})`, icon: 'database', onSelect: () => download('csv') },
          { id: 'markdown', label: 'Markdown', description: `Visible fields (${rows.length})`, icon: 'book', onSelect: () => download('markdown') },
          { id: 'json', label: 'JSON', description: 'Complete machine-readable inventory', icon: 'layers', onSelect: () => download('json') },
        ];

        return (
          <>
            <ExportNotice mode={context?.mode ?? 'demo'} />
            <PageIntro
              title="Data Dictionary"
              description="A searchable field reference across Data Lake Objects (DLOs) and Data Model Objects (DMOs), with local exports for architecture reviews."
              actions={
                <>
                  <div className="w-full sm:w-64">
                    <SearchField
                      value={search}
                      onChange={setSearch}
                      placeholder="Search fields or objects"
                      label="Search data dictionary"
                    />
                  </div>
                  <label className="w-full sm:w-36">
                    <span className="sr-only">Filter by object type</span>
                    <select value={type} onChange={(event) => setType(event.target.value as 'all' | 'DLO' | 'DMO')} className="input h-9 py-1.5">
                      <option value="all">All objects</option>
                      <option value="DLO">DLO fields</option>
                      <option value="DMO">DMO fields</option>
                    </select>
                  </label>
                  <DataSpaceFilter options={spaceOptions} value={activeSpace} onChange={setStoredSpace} className="w-full sm:w-44" />
                  {freshness}
                  <ExportMenu items={exportItems} />
                </>
              }
              meta={<Badge tone="brand">{inventory.progress
                ? shownCountLabel(
                  rows.length,
                  allRows.length,
                  null,
                  isFamilyLoading(inventory, 'dlos') || isFamilyLoading(inventory, 'dmos'),
                  'fields',
                )
                : `${rows.length} of ${allRows.length} fields`}</Badge>}
            />

            <Panel className="mb-5 flex flex-wrap items-center gap-3 border-warning/20 bg-warning-soft">
              <Icon name="warning" size={18} className="text-warning" />
              <p className="min-w-0 flex-1 text-sm text-warning">
                <strong>Review before sharing.</strong> Exported metadata can reveal internal architecture and naming conventions. It contains no customer records.
              </p>
            </Panel>
            {message ? <p className="mb-4 text-xs text-ink-soft" role="status">{message}</p> : null}

            {rows.length === 0 ? (
              <EmptyState
                title={isFamilyLoading(inventory, 'dlos') || isFamilyLoading(inventory, 'dmos')
                  ? 'Fields are still loading'
                  : 'No fields found'}
                description={isFamilyLoading(inventory, 'dlos') || isFamilyLoading(inventory, 'dmos')
                  ? 'Fields are still loading; this result is not final yet.'
                  : hasFilters
                    ? 'No fields match the current filters. Try a different search term, object type, or data space.'
                    : 'This org returned no DLO or DMO fields.'}
                action={hasFilters
                  ? (
                    <Button
                      variant="secondary"
                      onClick={() => { setSearch(''); setType('all'); setStoredSpace(null); }}
                    >
                      Clear search and filters
                    </Button>
                  )
                  : undefined}
              />
            ) : (
              <>
                {/* The wrapper hides the whole mobile list — cards, sort
                    controls, and pagination — on desktop; hiding only the
                    card container would orphan extra focusable controls
                    above the desktop table. */}
                <div className="md:hidden">
                  <ColumnSortControls columns={columns} sort={sort} onSortChange={setSort} />
                  <PaginatedList
                    items={sortRowsByColumn(rows, columns, sort)}
                    pageSize={100}
                    resetSignal={`${sort?.key ?? ''}:${sort?.direction ?? ''}`}
                    getKey={(row) => row.key}
                    container={(children) => <div className="grid gap-2">{children}</div>}
                    render={(row) => {
                      const byKey = new Map(columns.map((column) => [column.key, column]));
                      const fact = (key: string) => {
                        const column = byKey.get(key);
                        if (!column) return null;
                        return (
                          <div className="flex items-baseline justify-between gap-3">
                            <dt className="shrink-0 text-ink-faint">{typeof column.header === 'string' ? column.header : key}</dt>
                            <dd className="min-w-0 text-right">{column.render(row)}</dd>
                          </div>
                        );
                      };
                      return (
                        <div className="panel w-full p-4">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">{byKey.get('object')?.render(row)}</div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              {byKey.get('type')?.render(row)}
                              {row.field.isPrimaryKey ? byKey.get('key')?.render(row) : null}
                            </div>
                          </div>
                          <dl className="mt-3 space-y-1.5 text-xs text-ink-soft">
                            {fact('field')}
                            {fact('label')}
                            {fact('dataType')}
                            {fact('space')}
                          </dl>
                          <div className="mt-3">{byKey.get('impact')?.render(row)}</div>
                        </div>
                      );
                    }}
                  />
                </div>
                <Panel padded={false} className="hidden overflow-hidden md:block">
                  <DataTable
                    columns={columns}
                    rows={rows}
                    getRowKey={(row) => row.key}
                    ariaLabel="Data dictionary fields"
                    pageSize={100}
                    emptyMessage="No fields match the current filters."
                    sort={sort}
                    onSortChange={setSort}
                  />
                </Panel>
              </>
            )}
          </>
        );
      }}
    </InventoryBoundary>
  );
}
