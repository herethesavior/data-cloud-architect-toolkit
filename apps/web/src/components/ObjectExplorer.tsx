import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { cardinalityLabel, normalizeCardinality } from '@dcat/core';
import type { DataField } from '@dcat/core';
import {
  downloadTextFile,
  exportCsvTable,
  exportInventoryJson,
  exportInventoryMarkdown,
} from '@dcat/exporters';
import {
  familiesForFocusKind,
  focusFamilyPending,
  focusHref,
  focusNotFoundMessage,
  mappingFocusKey,
  pageForFocus,
} from '../lib/focusLink.ts';
import { isFamilyLoading, shownFamilyCountLabel } from '../lib/inventoryDisplay.ts';
import { filterByQuery, safeDateText, sameName } from '../lib/inventory.ts';
import { canonicalDataSpace, dataSpaceOptions, matchesDataSpace, useDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { DataSpaceFilter } from './DataSpaceFilter.tsx';
import { objectCategory, objectLinks, objectMarkdown } from '../lib/objectDetail.ts';
import type { ExplorerObject, FocusObject } from '../lib/objectDetail.ts';
import { findCapability, resourceStatusMessage } from '../lib/resourceStatus.ts';
import { findStreamForFocus, streamRowKey } from '../lib/streamDetail.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';
import { EmptyState } from './DataStates.tsx';
import { ExportMenu } from './ExportMenu.tsx';
import type { ExportMenuItem } from './ExportMenu.tsx';
import { ExportNotice } from './ExportNotice.tsx';
import { InventoryBoundary } from './InventoryBoundary.tsx';
import { Icon } from './Icon.tsx';
import { PageIntro } from './PageIntro.tsx';
import { navigateFromLink } from './AppShell.tsx';
import { pageHref, pagePath } from '../navigation.ts';
import { FieldTraceLink } from './fieldTrace/FieldTraceLink.tsx';
import { Badge, Button, CopyButton, DataTable, DetailDrawer, PaginatedList, SearchField, Tabs } from './ui/index.ts';
import type { DataTableColumn, TabItem } from './ui/index.ts';

interface ObjectExplorerProps {
  context: WorkspaceContext | null;
  kind: 'dlo' | 'dmo';
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onNavigate?: (page: import('../navigation.ts').Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}

const formatLabels = { csv: 'CSV', json: 'JSON', markdown: 'Markdown' } as const;

/** Normalized cardinality fact for a relationship row; the raw spelling stays in exports. */
function cardinalityText(raw: string | null | undefined): string {
  const normalized = normalizeCardinality(raw);
  return normalized.canonical ? `Cardinality: ${normalized.canonical}` : cardinalityLabel(normalized);
}

const fieldColumns: DataTableColumn<DataField>[] = [
  {
    key: 'field',
    header: 'Field',
    sortValue: (field) => field.apiName,
    render: (field) => (
      <div className="min-w-0">
        <p className="mono font-medium text-ink">{field.apiName}</p>
        {field.description ? <p className="mt-0.5 text-xs text-ink-soft">{field.description}</p> : null}
      </div>
    ),
  },
  { key: 'label', header: 'Label', sortValue: (field) => field.label ?? null, render: (field) => field.label ?? '—' },
  { key: 'type', header: 'Type', sortValue: (field) => field.dataType ?? null, render: (field) => <span className="mono">{field.dataType ?? '—'}</span> },
  {
    key: 'key',
    header: 'Key',
    sortValue: (field) => (field.isPrimaryKey ? 0 : 1),
    render: (field) => (field.isPrimaryKey ? <Badge tone="brand">Primary</Badge> : <span className="text-ink-faint">—</span>),
  },
];

function objectSummary(object: ExplorerObject): string {
  return [
    object.apiName,
    object.label ?? '',
    object.category ?? '',
    object.dataSpace ?? '',
    ...object.fields.flatMap((field) => [field.apiName, field.label ?? '', field.description ?? '']),
  ].join(' ');
}

export function ObjectExplorer({ context, kind, focusObject, onFocusHandled, onNavigate, onFocusObject }: ObjectExplorerProps) {
  const query = useInventory(context);
  const [search, setSearch] = useState('');
  const [storedSpace, setStoredSpace] = useDataSpacePreference(context);
  // Store the selection key, not the object: deriving from the live snapshot
  // keeps the drawer current as progressive batches and refreshes arrive.
  const [selectedApiName, setSelectedApiName] = useState<string | null>(null);
  // Last opened object, kept so the closing drawer renders its content
  // during the exit animation instead of going blank the moment the
  // selection clears (DetailDrawer's presence contract).
  const [frozenApiName, setFrozenApiName] = useState<string | null>(null);
  useEffect(() => {
    if (selectedApiName) setFrozenApiName(selectedApiName);
  }, [selectedApiName]);
  // Remember which tab was opened per object so a new selection always starts on Overview.
  const [detailTab, setDetailTab] = useState<{ apiName: string; tab: string } | null>(null);
  const [message, setMessage] = useState('');
  const focusHandledRef = useRef(onFocusHandled);
  focusHandledRef.current = onFocusHandled;

  // Global search can ask this explorer to open a drawer after navigation. Wait
  // for the scoped inventory so the object is matched only in the active context.
  useEffect(() => {
    if (!focusObject || focusObject.kind !== kind || !query.isSuccess) return;
    const objects = kind === 'dlo' ? query.data?.dlos ?? [] : query.data?.dmos ?? [];
    // Cross-family links come from mapping metadata, whose casing can differ.
    const object = objects.find((entry) => sameName(entry.apiName, focusObject.apiName)) ?? null;
    if (object) {
      setSelectedApiName(object.apiName);
      setSearch('');
      // Following a link to a specific object clears the shared space
      // choice (as it cleared this page's filter before sharing), so the
      // object is never hidden behind another space's filter.
      setStoredSpace(null);
      focusHandledRef.current?.();
    } else if (!focusFamilyPending(query.data, familiesForFocusKind(focusObject.kind))) {
      setMessage(focusNotFoundMessage(focusObject));
      focusHandledRef.current?.();
    }
  }, [focusObject, kind, query.isSuccess, query.data, setStoredSpace]);

  const isDlo = kind === 'dlo';
  // Deferred filtering: typing stays responsive while the (potentially
  // thousands-of-objects) filter catches up as a transition.
  const deferredSearch = useDeferredValue(search);
  // Per-snapshot derivations the render prop used to rebuild on every
  // render (every keystroke, every progressive batch): lowercase search
  // haystacks (objectSummary over all fields), the mapped-name set, and
  // the deduped data-space list. Keyed on the snapshot identity; the
  // render prop only uses these when it receives that same snapshot
  // (InventoryBoundary passes query.data itself), falling back to the
  // inline computation otherwise.
  const explorerData = useMemo(() => {
    if (!query.data) return null;
    const objects = isDlo ? query.data.dlos : query.data.dmos;
    const haystacks = new Map<ExplorerObject, string>();
    for (const object of objects) haystacks.set(object, objectSummary(object).toLowerCase());
    const spacesByLowercase = new Map<string, string>();
    for (const object of objects) {
      const value = object.dataSpace?.trim();
      if (value && !spacesByLowercase.has(value.toLowerCase())) spacesByLowercase.set(value.toLowerCase(), value);
    }
    return {
      haystacks,
      spaces: [...spacesByLowercase.values()].sort(),
      linkedNames: new Set(query.data.mappings.flatMap((mapping) => [
        mapping.sourceObject.trim().toLowerCase(),
        mapping.targetObject.trim().toLowerCase(),
      ])),
    };
    // Keyed on the consumed family arrays: snapshot merges preserve array
    // identity for untouched families, so unrelated batches don't rebuild.
  }, [query.data?.dlos, query.data?.dmos, query.data?.mappings, isDlo]);
  const title = isDlo ? 'DLO Explorer' : 'DMO Explorer';
  const description = isDlo
    ? 'Search Data Lake Objects and inspect the fields ingested into Data 360.'
    : 'Search Data Model Objects and inspect the unified fields available to your team.';

  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => {
        const objects: ExplorerObject[] = isDlo ? inventory.dlos : inventory.dmos;
        const capability = findCapability(inventory, isDlo ? 'dlos' : 'dmos');
        const selected = selectedApiName
          ? objects.find((object) => object.apiName === selectedApiName) ?? null
          : null;
        const linksFor = (object: ExplorerObject) => objectLinks(inventory, object);
        const useMemoized = inventory === query.data && explorerData !== null;
        // One option per space, deduped case-insensitively over the org's
        // Data Spaces plus this family's own stamps: the same space stamped
        // 'DEFAULT' and 'default' is one filter, not two halves.
        const spaces = dataSpaceOptions(inventory, useMemoized ? explorerData.spaces : objects.map((object) => object.dataSpace));
        const activeSpace = canonicalDataSpace(spaces, storedSpace);
        const hasFilters = deferredSearch.trim() !== '' || activeSpace !== null;
        const filtered = (useMemoized
          ? filterByQuery(objects, deferredSearch, (object) => [explorerData.haystacks.get(object) ?? objectSummary(object).toLowerCase()])
          : filterByQuery(objects, deferredSearch, (object) => [objectSummary(object)])
        ).filter(
          (object) => matchesDataSpace(object.dataSpace, activeSpace),
        );
        // Counts come from the snapshot, not per-row link filtering, so a large
        // inventory stays linear. Either side counts as mapped, matching
        // the drawer's link counts.
        const linkedNames = useMemoized ? explorerData.linkedNames : new Set(inventory.mappings.flatMap((mapping) => [
          mapping.sourceObject.trim().toLowerCase(),
          mapping.targetObject.trim().toLowerCase(),
        ]));
        const mappedCount = filtered.filter((object) => linkedNames.has(object.apiName.trim().toLowerCase())).length;
        const mappingsLoading = isFamilyLoading(inventory, 'mappings');
        const objectsLoading = isFamilyLoading(inventory, isDlo ? 'dlos' : 'dmos');
        const summaryStats = [
          // Same honesty rule as Fields/Mapped: counts over objects that have
          // not arrived yet must not settle as finished numbers.
          { label: 'Objects', value: objectsLoading ? '—' : filtered.length.toLocaleString() },
          { label: 'Data spaces', value: objectsLoading ? '—' : new Set(filtered.map((object) => object.dataSpace?.trim().toLowerCase()).filter(Boolean)).size.toLocaleString() },
          // Same honesty rule as Mapped below: a field total over objects
          // that have not arrived yet would settle as a finished count.
          { label: 'Fields', value: objectsLoading ? '—' : filtered.reduce((total, object) => total + object.fields.length, 0).toLocaleString() },
          // A mapping count over a still-loading family would settle as
          // "0 mapped" objects that simply have not arrived yet.
          { label: 'Mapped', value: mappingsLoading ? '—' : `${mappedCount.toLocaleString()} of ${filtered.length.toLocaleString()}` },
        ];

        const download = (format: keyof typeof formatLabels, contents: string, extension: string, mimeType: string) => {
          downloadTextFile(`dcat-${isDlo ? 'dlos' : 'dmos'}-${inventory.org.alias}.${extension}`, contents, mimeType);
          setMessage(`${formatLabels[format]} export downloaded.`);
        };

        const exportItems: ExportMenuItem[] = [
          {
            id: 'csv',
            label: 'CSV',
            description: 'Visible objects and fields',
            icon: 'database',
            onSelect: () => download('csv', exportCsvTable(
              ['Object type', 'Object API name', 'Object label', 'Data space', 'Category / source', 'Field API name', 'Field label', 'Description', 'Data type', 'Primary key'],
              filtered.flatMap((object) => {
                const fields = object.fields.length > 0 ? object.fields : [null];
                return fields.map((field) => [
                  isDlo ? 'DLO' : 'DMO',
                  object.apiName,
                  object.label ?? object.apiName,
                  object.dataSpace,
                  objectCategory(object, kind),
                  field?.apiName,
                  field?.label,
                  field?.description,
                  field?.dataType,
                  field ? (field.isPrimaryKey ? 'Yes' : 'No') : null,
                ]);
              }),
            ), 'csv', 'text/csv'),
          },
          {
            id: 'json',
            label: 'JSON',
            description: 'Complete machine-readable inventory',
            icon: 'layers',
            onSelect: () => download('json', exportInventoryJson(inventory), 'json', 'application/json'),
          },
          {
            id: 'markdown',
            label: 'Markdown',
            description: 'Complete architecture documentation (full inventory)',
            icon: 'book',
            onSelect: () => download('markdown', exportInventoryMarkdown(inventory), 'md', 'text/markdown'),
          },
        ];

        const selectedLinks = selected ? linksFor(selected) : null;
        const drawerSelected = selected
          ?? (frozenApiName ? objects.find((object) => object.apiName === frozenApiName) ?? null : null);
        const drawerLinks = drawerSelected === selected ? selectedLinks : drawerSelected ? linksFor(drawerSelected) : null;
        const activeDetailTab = selected && detailTab?.apiName === selected.apiName ? detailTab.tab : 'overview';
        const openDetailTab = (tab: string) => {
          if (selected) setDetailTab({ apiName: selected.apiName, tab });
        };
        /** Cross-family jump; canonicalises case-different names from mapping metadata. */
        const objectTarget = (targetKind: 'dlo' | 'dmo', apiName: string) => {
          const list = targetKind === 'dlo' ? inventory.dlos : inventory.dmos;
          return list.find((entry) => sameName(entry.apiName, apiName))?.apiName ?? apiName;
        };
        /** Only link targets the current snapshot can actually open. */
        const focusTargetExists = (targetKind: FocusObject['kind'], apiName: string) => {
          if (targetKind === 'dlo') return inventory.dlos.some((entry) => sameName(entry.apiName, apiName));
          if (targetKind === 'dmo') return inventory.dmos.some((entry) => sameName(entry.apiName, apiName));
          if (targetKind === 'stream') return findStreamForFocus(inventory.dataStreams, apiName) !== null;
          return inventory.dataTransforms.some((entry) => sameName(entry.apiName, apiName));
        };
        const ObjectLink = ({ targetKind, apiName, label, className = 'mono' }: {
          targetKind: FocusObject['kind'];
          apiName: string;
          label?: string;
          className?: string;
        }) => {
          const text = label ?? apiName;
          if (!onFocusObject || !focusTargetExists(targetKind, apiName)) {
            return <span className={`${className} text-ink`}>{text}</span>;
          }
          const focus: FocusObject = { kind: targetKind, apiName };
          return (
            <a
              href={focusHref(pageForFocus(focus), focus)}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                onFocusObject(focus);
              }}
              className={`break-all text-left text-ink underline decoration-dotted underline-offset-2 transition-colors hover:text-brand ${className}`}
              title={`Open ${text}`}
            >
              {text}
            </a>
          );
        };
        const impactHref = (targetId: string) => `${pagePath('change-impact')}?target=${encodeURIComponent(targetId)}`;

        const ImpactLink = ({ targetId, label = 'Analyze impact', compact = false }: { targetId: string; label?: string; compact?: boolean }) => {
          const href = impactHref(targetId);
          return (
            <a
              href={href}
              onClick={(event) => {
                if (!onNavigate) return;
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                window.history.pushState(null, '', href);
                onNavigate('change-impact');
              }}
              className={compact ? 'text-xs font-semibold text-brand underline underline-offset-2' : 'btn-quiet px-2 py-1 text-xs'}
              aria-label={label}
            >
              {label}
            </a>
          );
        };

        const linkBadges = (object: ExplorerObject) => {
          // A disabled DMO is expected to have no mappings; that is a state, not a gap.
          if (!isDlo && 'isEnabled' in object && object.isEnabled === false) {
            return (
              <div className="mt-2 flex flex-wrap gap-1">
                <Badge tone="neutral">Not enabled</Badge>
              </div>
            );
          }
          // Only exceptions earn a badge in a list; "has mapping" would repeat
          // on nearly every row and stop carrying information. Reuse the
          // snapshot-wide lookup so a page of rows stays linear. While the
          // mappings family is still loading, absence is not evidence.
          if (mappingsLoading) return null;
          if (linkedNames.has(object.apiName.trim().toLowerCase())) return null;
          return (
            <div className="mt-2 flex flex-wrap gap-1">
              <Badge tone="neutral">No mapping found</Badge>
            </div>
          );
        };

        const detailTabs: TabItem[] = drawerSelected && drawerLinks
          ? [
              {
                id: 'overview',
                label: 'Overview',
                content: (
                  <div className="space-y-5">
                    <div>
                      <p className="label-xs">Connections in this snapshot</p>
                      <div className="mt-2 grid gap-2 sm:grid-cols-2">
                        {[
                          ...(isDlo ? [{ id: 'streams', label: 'Streams', count: drawerLinks.streams.length }] : []),
                          { id: 'mappings', label: 'Mappings', count: drawerLinks.mappings.length },
                          ...(isDlo ? [] : [{ id: 'relationships', label: 'Relationships', count: drawerLinks.relationships.length }]),
                        ].map((connection) => (
                          <button
                            key={connection.id}
                            type="button"
                            onClick={() => openDetailTab(connection.id)}
                            className="flex min-h-20 flex-col justify-between rounded-lg border border-line-strong bg-surface px-3 py-2.5 text-left transition-colors hover:border-brand hover:bg-surface-alt"
                          >
                            <span className="text-xs font-medium text-ink-soft">{connection.label}</span>
                            <span className="mt-1 flex items-baseline justify-between gap-2">
                              <span className="text-xl font-semibold tabular-nums text-ink">{connection.count}</span>
                              <Icon name="arrowRight" size={14} className="text-ink-faint" />
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="rounded-lg bg-surface-alt p-3">
                        <p className="label-xs">Data space</p>
                        <p className="mono mt-1 text-ink">{drawerSelected.dataSpace ?? '—'}</p>
                      </div>
                      <div className="rounded-lg bg-surface-alt p-3">
                        <p className="label-xs">Category</p>
                        <p className="mt-1 text-sm text-ink">{drawerSelected.category ?? '—'}</p>
                      </div>
                      <div className="rounded-lg bg-surface-alt p-3">
                        <p className="label-xs">{isDlo ? 'Source' : 'Object type'}</p>
                        <p className="mt-1 text-sm text-ink">{objectCategory(drawerSelected, kind)}</p>
                      </div>
                      <div className="rounded-lg bg-surface-alt p-3">
                        <p className="label-xs">Fields</p>
                        <p className="mt-1 text-sm font-semibold tabular-nums text-ink">{drawerSelected.fields.length}</p>
                      </div>
                    </div>
                    <details className="rounded-lg border border-line bg-surface-alt px-4 py-3">
                      <summary className="cursor-pointer text-xs font-semibold text-ink-soft">
                        Technical details
                      </summary>
                      <dl className="mt-3 grid gap-2 text-xs text-ink-soft">
                        <div className="flex justify-between gap-3"><dt>Endpoint</dt><dd className="mono truncate">{drawerSelected.provenance.sourceEndpoint}</dd></div>
                        <div className="flex justify-between gap-3"><dt>Confidence</dt><dd>{drawerSelected.provenance.confidence}</dd></div>
                        <div className="flex justify-between gap-3"><dt>Retrieved</dt><dd>{safeDateText(drawerSelected.provenance.retrievedAt)}</dd></div>
                      </dl>
                    </details>
                  </div>
                ),
              },
              {
                id: 'fields',
                label: `Fields (${drawerSelected.fields.length})`,
                content: (
                  <div className="overflow-x-auto rounded-lg border border-line">
                    <DataTable
                      pageSize={50}
                      columns={[
                        ...fieldColumns,
                        {
                          key: 'trace',
                          header: <span className="sr-only">Trace</span>,
                          render: (field) => (
                            <FieldTraceLink object={drawerSelected.apiName} field={field.apiName} onNavigate={onNavigate} />
                          ),
                        },
                        {
                          key: 'impact',
                          header: <span className="sr-only">Impact</span>,
                          render: (field) => (
                            <ImpactLink
                              targetId={`field:${kind}:${drawerSelected.apiName}:${field.apiName}`}
                              label="Analyze impact"
                              compact
                            />
                          ),
                        },
                      ]}
                      rows={drawerSelected.fields}
                      getRowKey={(field) => field.apiName}
                      ariaLabel="Object fields"
                    />
                  </div>
                ),
              },
              {
                id: 'relationships',
                label: `Relationships (${drawerLinks.relationships.length})`,
                content: drawerLinks.relationships.length === 0 ? (
                  <p className="text-sm text-ink-soft">
                    {inventory.progress?.state === 'running'
                      ? 'Relationships are still being built — none have arrived for this object yet.'
                      : 'No relationships are recorded for this object.'}
                  </p>
                ) : (
                  <PaginatedList
                    items={drawerLinks.relationships}
                    pageSize={25}
                    getKey={(edge) => edge.id}
                    container={(children) => <ul className="space-y-2">{children}</ul>}
                    render={(edge) => (
                      <li className="rounded-lg border border-line bg-surface-alt px-3 py-2.5 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <ObjectLink targetKind="dmo" apiName={objectTarget('dmo', edge.source)} />
                            <Icon name="arrowRight" size={14} className="text-ink-faint" />
                            <ObjectLink targetKind="dmo" apiName={objectTarget('dmo', edge.target)} />
                          </div>
                          <ImpactLink targetId={`relationship:${edge.id}`} label="Analyze impact" compact />
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
                          <Badge tone={edge.certainty === 'confirmed' ? 'success' : 'warning'} dot>{edge.certainty}</Badge>
                          {edge.status ? <Badge tone="neutral" dot>{edge.status}</Badge> : null}
                          <span>{cardinalityText(edge.cardinality)}</span>
                          {edge.label ? <span className="mono">{edge.label}</span> : null}
                          {edge.targetField && edge.targetField !== edge.label ? (
                            <span className="mono">→ {edge.targetField}</span>
                          ) : null}
                        </div>
                      </li>
                    )}
                  />
                ),
              },
              {
                id: 'mappings',
                label: `Mappings (${drawerLinks.mappings.length})`,
                content: drawerLinks.mappings.length === 0 ? (
                  <p className="text-sm text-ink-soft">
                    {mappingsLoading
                      ? 'Mappings are still loading — none have arrived for this object yet.'
                      : 'No mapping records reference this object.'}
                  </p>
                ) : (
                  <PaginatedList
                    items={drawerLinks.mappings}
                    pageSize={25}
                    getKey={(mapping) => mappingFocusKey(mapping)}
                    container={(children) => <ul className="space-y-2">{children}</ul>}
                    render={(mapping) => (
                      <li className="rounded-lg border border-line bg-surface-alt px-3 py-2.5 text-sm">
                        <div className="flex flex-wrap items-center gap-2 font-medium text-ink">
                          <ObjectLink targetKind="dlo" apiName={objectTarget('dlo', mapping.sourceObject)} />
                          <Icon name="arrowRight" size={14} className="text-ink-faint" />
                          <ObjectLink targetKind="dmo" apiName={objectTarget('dmo', mapping.targetObject)} />
                        </div>
                        <p className="mt-1 text-xs text-ink-soft">{mapping.fieldMappings.length} field mappings</p>
                        {onFocusObject ? (
                          <a
                            href={focusHref('mappings', { kind: 'mapping', apiName: mappingFocusKey(mapping) })}
                            onClick={(event) => {
                              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                              event.preventDefault();
                              onFocusObject({ kind: 'mapping', apiName: mappingFocusKey(mapping) });
                            }}
                            className="mt-1 inline-block text-xs font-semibold text-brand underline underline-offset-2"
                          >
                            Open mapping
                          </a>
                        ) : null}
                      </li>
                    )}
                  />
                ),
              },
              {
                id: 'streams',
                label: `Streams (${drawerLinks.streams.length})`,
                content: (
                  <div className="space-y-3">
                    {drawerLinks.streams.length === 0 ? (
                      <p className="text-sm text-ink-soft">
                        {isFamilyLoading(inventory, 'data-streams')
                          ? 'Data streams are still loading — none have arrived for this object yet.'
                          : 'No data streams record this object as their target.'}
                      </p>
                    ) : (
                      <PaginatedList
                        items={drawerLinks.streams}
                        pageSize={25}
                        getKey={(stream) => streamRowKey(stream)}
                        container={(children) => <ul className="space-y-2">{children}</ul>}
                        render={(stream) => (
                          <li className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-alt px-3 py-2.5 text-sm">
                            <ObjectLink targetKind="stream" apiName={streamRowKey(stream)} label={stream.label ?? stream.apiName} className="font-medium" />
                            <Badge tone="neutral">{stream.status ?? 'Status unknown'}</Badge>
                            {stream.refreshMetadata ? <span className="text-xs text-ink-soft">{stream.refreshMetadata}</span> : null}
                          </li>
                        )}
                      />
                    )}
                    <p className="text-xs text-ink-soft">
                      Streams only show how data is loaded into a DLO. To see which transforms read or write it, open the Data Transform Explorer or trace a field from the Fields tab.
                    </p>
                  </div>
                ),
              },
              {
                id: 'raw',
                label: 'Raw Metadata',
                content: (
                  <pre className="overflow-x-auto rounded-lg border border-line bg-surface-alt p-3 text-xs text-ink-soft">
                    {JSON.stringify(drawerSelected, null, 2)}
                  </pre>
                ),
              },
            ].filter((tab) => tab.id === 'relationships' ? !isDlo : tab.id === 'streams' ? isDlo : true)
          : [];

        const columns: DataTableColumn<ExplorerObject>[] = [
          {
            key: 'object',
            header: 'Object',
            sortValue: (object) => object.label ?? object.apiName,
            render: (object) => (
              <div className="min-w-0">
                <p className="font-medium text-ink">{object.label ?? object.apiName}</p>
                <p className="mono mt-0.5 text-ink-faint">{object.apiName}</p>
                {linkBadges(object)}
              </div>
            ),
          },
          {
            key: 'space',
            header: 'Data space',
            sortValue: (object) => object.dataSpace ?? null,
            render: (object) => object.dataSpace ? <span className="mono">{object.dataSpace}</span> : <span className="text-ink-faint">—</span>,
          },
          {
            key: 'category',
            header: 'Category / source',
            hideBelow: 'md',
            sortValue: (object) => objectCategory(object, kind),
            render: (object) => objectCategory(object, kind),
          },
          {
            key: 'fields',
            header: 'Fields',
            align: 'end',
            sortValue: (object) => object.fields.length,
            render: (object) => <span className="font-medium text-ink">{object.fields.length}</span>,
          },
          {
            key: 'action',
            header: <span className="sr-only">Actions</span>,
            render: (object) => (
              <Button variant="quiet" onClick={() => setSelectedApiName(object.apiName)} className="px-2 py-1 text-xs">
                Details
              </Button>
            ),
          },
        ];

        return (
          <>
            <ExportNotice mode={context?.mode ?? 'demo'} />
            <PageIntro
              title={title}
              description={description}
              actions={
                <>
                  <div className="w-full sm:w-64">
                    <SearchField
                      value={search}
                      onChange={setSearch}
                      placeholder={isDlo ? 'Search DLOs or fields' : 'Search DMOs or fields'}
                      label={`Search ${title}`}
                    />
                  </div>
                  <DataSpaceFilter options={spaces} value={activeSpace} onChange={setStoredSpace} />
                  {freshness}
                  <ExportMenu items={exportItems} />
                </>
              }
              meta={<Badge tone="brand">{shownFamilyCountLabel(inventory, isDlo ? 'dlos' : 'dmos', filtered.length, objects.length, 'objects')}</Badge>}
            />
            <dl data-testid="inventory-summary" className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {summaryStats.map((stat) => (
                <div key={stat.label} className="rounded-lg border border-line bg-surface px-4 py-3">
                  <dt className="text-[11px] font-medium tracking-wide text-ink-faint uppercase">{stat.label}</dt>
                  <dd className="mt-0.5 text-lg font-semibold tabular-nums text-ink">{stat.value}</dd>
                </div>
              ))}
            </dl>
            {/* Rendered only when present — reserving this line taxed every load with 32px of dead space above the results. */}
            {message ? <p className="mb-4 text-xs text-ink-soft" role="status">{message}</p> : null}

            {capability && capability.status !== 'available' && capability.status !== 'not-started' ? (
              <div className="mb-4 flex items-start gap-2 rounded-lg border border-warning/25 bg-warning-soft px-4 py-3 text-sm text-ink-soft" role="note">
                <Icon name="warning" size={17} className="mt-0.5 shrink-0 text-warning" />
                <span className="min-w-0 break-words">
                  {resourceStatusMessage(capability)} Any objects below come from the inventory snapshot and are not invented by DCAT.
                </span>
              </div>
            ) : null}

            {filtered.length === 0 ? (
              <EmptyState
                title={
                  capability?.status === 'forbidden' ? `Access denied to ${isDlo ? 'DLOs' : 'DMOs'}`
                    : capability?.status === 'unsupported' ? `${isDlo ? 'DLOs' : 'DMOs'} are unavailable`
                      : capability?.status === 'error' ? `Could not load ${isDlo ? 'DLOs' : 'DMOs'}`
                        : capability?.status === 'partial' ? `Some ${isDlo ? 'DLOs' : 'DMOs'} may be missing`
                          : isFamilyLoading(inventory, isDlo ? 'dlos' : 'dmos')
                            ? `${isDlo ? 'DLOs' : 'DMOs'} are still loading`
                            : 'No objects found'
                }
                description={isFamilyLoading(inventory, isDlo ? 'dlos' : 'dmos')
                  ? 'Batches are still arriving; this result is not final yet.'
                  : capability && capability.status !== 'available' && capability.status !== 'not-started'
                    ? resourceStatusMessage(capability)
                    : hasFilters
                      ? 'Try a different search term or clear the data space filter.'
                      : `This org returned no ${isDlo ? 'DLOs' : 'DMOs'} for this family.`}
                action={hasFilters && !isFamilyLoading(inventory, isDlo ? 'dlos' : 'dmos')
                  ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setSearch('');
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
                {/* The wrapper hides the whole mobile list — cards and their
                    pagination controls — on desktop; hiding only the card
                    container would orphan a second, keyboard-focusable
                    pagination bar above the desktop table. */}
                <div className="md:hidden">
                <PaginatedList
                  items={filtered}
                  pageSize={100}
                  getKey={(object) => object.apiName}
                  container={(children) => <div className="grid gap-2">{children}</div>}
                  render={(object) => (
                    <button
                      type="button"
                      onClick={() => setSelectedApiName(object.apiName)}
                      className="panel w-full p-4 text-left"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-semibold text-ink">{object.label ?? object.apiName}</p>
                          <p className="mono mt-1 truncate text-ink-faint">{object.apiName}</p>
                        </div>
                        <Icon name="arrowRight" size={16} className="text-ink-faint" />
                      </div>
                      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
                        <Badge tone="neutral">{object.dataSpace ?? 'No space'}</Badge>
                        <span>{object.fields.length} fields</span>
                      </div>
                      {linkBadges(object)}
                    </button>
                  )}
                />
                </div>
                <div className="panel hidden overflow-hidden md:block">
                  <DataTable
                    columns={columns}
                    rows={filtered}
                    getRowKey={(object) => object.apiName}
                    ariaLabel={`${title} results`}
                    pageSize={100}
                  />
                </div>
              </>
            )}

            <DetailDrawer
              open={selected !== null}
              title={drawerSelected?.label ?? drawerSelected?.apiName ?? ''}
              subtitle={drawerSelected?.apiName}
              breadcrumbs={drawerSelected ? `${title} / ${drawerSelected.label ?? drawerSelected.apiName}` : undefined}
              headerActions={drawerSelected && drawerLinks ? (
                <>
                  <ImpactLink targetId={`${kind}:${drawerSelected.apiName}`} label="Analyze impact" />
                  <CopyButton value={drawerSelected.apiName} label="Copy API name" />
                  <CopyButton value={drawerSelected.provenance.sourceEndpoint} label="Copy endpoint" icon="route" />
                  <CopyButton
                    value={objectMarkdown(drawerSelected, kind, drawerLinks)}
                    label="Copy summary"
                    icon="book"
                  />
                </>
              ) : undefined}
              onClose={() => {
                setSelectedApiName(null);
                setDetailTab(null);
              }}
            >
              {drawerSelected && detailTabs.length > 0 ? (
                <Tabs
                  key={drawerSelected.apiName}
                  items={detailTabs}
                  label={`${title} detail sections`}
                  activeId={activeDetailTab}
                  onActiveChange={openDetailTab}
                />
              ) : null}
            </DetailDrawer>
          </>
        );
      }}
    </InventoryBoundary>
  );
}

interface FocusableExplorerProps {
  context: WorkspaceContext | null;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onNavigate?: (page: import('../navigation.ts').Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}

export function DloExplorer({ context, focusObject, onFocusHandled, onNavigate, onFocusObject }: FocusableExplorerProps) {
  return <ObjectExplorer context={context} kind="dlo" focusObject={focusObject} onFocusHandled={onFocusHandled} onNavigate={onNavigate} onFocusObject={onFocusObject} />;
}

export function DmoExplorer({ context, focusObject, onFocusHandled, onNavigate, onFocusObject }: FocusableExplorerProps) {
  return <ObjectExplorer context={context} kind="dmo" focusObject={focusObject} onFocusHandled={onFocusHandled} onNavigate={onNavigate} onFocusObject={onFocusObject} />;
}
