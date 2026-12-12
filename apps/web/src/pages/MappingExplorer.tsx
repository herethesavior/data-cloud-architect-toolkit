import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { DataMapping } from '@dcat/core';
import {
  downloadTextFile,
  exportCsvTable,
  exportInventoryJson,
  exportInventoryMarkdown,
} from '@dcat/exporters';
import { isFamilyLoading, shownFamilyCountLabel } from '../lib/inventoryDisplay.ts';
import { filterByQuery, sameName } from '../lib/inventory.ts';
import {
  canonicalDataSpace,
  dataSpaceOptions,
  mappingDataSpace,
  matchesDataSpace,
  spaceByObjectApiName,
  useDataSpacePreference,
} from '../lib/dataSpaceFilter.ts';
import { DataSpaceFilter } from '../components/DataSpaceFilter.tsx';
import {
  familiesForFocusKind,
  focusFamilyPending,
  focusHref,
  focusNotFoundMessage,
  mappingFocusKey,
  mappingLegacyFocusKey,
  pageForFocus,
  sameFocusKey,
} from '../lib/focusLink.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { ExportMenu } from '../components/ExportMenu.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { EmptyState } from '../components/DataStates.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { Icon } from '../components/Icon.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, DataTable, PaginatedList, Panel, SearchField } from '../components/ui/index.ts';
import type { DataTableColumn } from '../components/ui/index.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';

type FieldMapping = DataMapping['fieldMappings'][number];

const formatLabels = { csv: 'CSV', json: 'JSON', markdown: 'Markdown' } as const;

const fieldColumns: DataTableColumn<FieldMapping>[] = [
  { key: 'source', header: 'Source field', sortValue: (field) => field.sourceField, render: (field) => <span className="mono text-ink">{field.sourceField}</span> },
  {
    key: 'target',
    header: 'Target field',
    sortValue: (field) => field.targetField,
    render: (field) => (
      <div className="flex items-center gap-2">
        <Icon name="arrowRight" size={13} className="text-ink-faint" />
        <span className="mono text-ink">{field.targetField}</span>
      </div>
    ),
  },
  {
    key: 'transform',
    header: 'Transformation',
    sortValue: (field) => field.transformation ?? null,
    render: (field) => (field.transformation ? <Badge tone="brand">{field.transformation}</Badge> : <span className="text-ink-faint">—</span>),
  },
];

export function MappingExplorer({ context, focusObject, onFocusHandled, onFocusObject }: {
  context: WorkspaceContext | null;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const query = useInventory(context);
  const [storedSpace, setStoredSpace] = useDataSpacePreference(context);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  // Per-snapshot endpoint space maps: a mapping's Data Space is derived
  // from its target DMO (fetched per DMO), falling back to its source DLO.
  const mappingData = useMemo(() => {
    if (!query.data) return null;
    const snapshot = query.data;
    const dmoSpaces = spaceByObjectApiName(snapshot.dmos);
    const dloSpaces = spaceByObjectApiName(snapshot.dlos);
    const spaceOf = (mapping: DataMapping) => mappingDataSpace(mapping, dmoSpaces, dloSpaces);
    return {
      dmoSpaces,
      dloSpaces,
      spaceOf,
      options: dataSpaceOptions(snapshot, snapshot.mappings.map(spaceOf)),
    };
  // Keyed on the consumed family arrays (see ObjectExplorer).
  }, [query.data?.dlos, query.data?.dmos, query.data?.mappings, query.data?.dataSpaces]);
  const [message, setMessage] = useState('');
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const focusHandledRef = useRef(onFocusHandled);
  focusHandledRef.current = onFocusHandled;

  useEffect(() => {
    if (!focusObject || focusObject.kind !== 'mapping' || !query.isSuccess) return;
    const mapping = query.data?.mappings.find((entry) => sameFocusKey(mappingFocusKey(entry), focusObject.apiName))
      // Lineage/impact edge ids only carry the legacy endpoint-only key for
      // unnamed mappings; fall back to it so those links still resolve.
      ?? query.data?.mappings.find((entry) => !entry.apiName?.trim()
        && sameFocusKey(mappingLegacyFocusKey(entry), focusObject.apiName));
    if (mapping) {
      const key = mappingFocusKey(mapping);
      setFocusedKey(key);
      setExpanded((current) => new Set(current).add(key));
      setSearch('');
      setStoredSpace(null);
      focusHandledRef.current?.();
    } else if (!focusFamilyPending(query.data, familiesForFocusKind(focusObject.kind))) {
      // Settled snapshot without the mapping: say so instead of landing silently.
      setMessage(focusNotFoundMessage(focusObject));
      focusHandledRef.current?.();
    }
  }, [focusObject, query.isSuccess, query.data, setStoredSpace]);

  // Retry until the focused row actually renders: the focus effect above
  // clears the search urgently, but the list filters with the deferred
  // value, so the row may only appear a render later.
  const scrolledForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusedKey || scrolledForRef.current === focusedKey) return;
    const element = document.querySelector('[data-focused="true"]');
    if (!element) return;
    element.scrollIntoView?.({ block: 'center' });
    scrolledForRef.current = focusedKey;
  }, [focusedKey, deferredSearch]);

  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => {
        const useMemoized = inventory === query.data && mappingData !== null;
        const dmoSpaces = useMemoized ? mappingData.dmoSpaces : spaceByObjectApiName(inventory.dmos);
        const dloSpaces = useMemoized ? mappingData.dloSpaces : spaceByObjectApiName(inventory.dlos);
        const spaceOfMapping = (mapping: DataMapping) =>
          (useMemoized ? mappingData.spaceOf(mapping) : mappingDataSpace(mapping, dmoSpaces, dloSpaces));
        const spaceOptions = useMemoized
          ? mappingData.options
          : dataSpaceOptions(inventory, inventory.mappings.map((mapping) => mappingDataSpace(mapping, dmoSpaces, dloSpaces)));
        const activeSpace = canonicalDataSpace(spaceOptions, storedSpace);
        const hasFilters = deferredSearch.trim() !== '' || activeSpace !== null;
        const mappings = filterByQuery(inventory.mappings, deferredSearch, (mapping) => [
          mapping.apiName ?? '',
          mapping.sourceObject,
          mapping.targetObject,
          spaceOfMapping(mapping) ?? '',
          ...mapping.fieldMappings.flatMap((field) => [field.sourceField, field.targetField, field.transformation ?? '']),
        ]).filter((mapping) => matchesDataSpace(spaceOfMapping(mapping), activeSpace));

        const download = (format: keyof typeof formatLabels, contents: string, extension: string, mimeType: string) => {
          downloadTextFile(`dcat-mappings-${inventory.org.alias}.${extension}`, contents, mimeType);
          setMessage(`${formatLabels[format]} export downloaded.`);
        };

        const exportItems: ExportMenuItem[] = [
          {
            id: 'csv',
            label: 'CSV',
            description: 'Visible mappings and field mappings',
            icon: 'route',
            onSelect: () => download('csv', exportCsvTable(
              ['Mapping', 'Source object', 'Target object', 'Data space', 'Source field', 'Target field', 'Transformation'],
              mappings.flatMap((mapping) => {
                const fields = mapping.fieldMappings.length > 0 ? mapping.fieldMappings : [null];
                return fields.map((field) => [
                  mapping.apiName,
                  mapping.sourceObject,
                  mapping.targetObject,
                  spaceOfMapping(mapping),
                  field?.sourceField,
                  field?.targetField,
                  field?.transformation,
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

        const ObjectName = ({ kind, value }: { kind: 'dlo' | 'dmo'; value: string }) => {
          // Mapping metadata can name an object this snapshot has not loaded yet.
          const target = (kind === 'dlo' ? inventory.dlos : inventory.dmos)
            .find((object) => sameName(object.apiName, value));
          if (!onFocusObject || !target) {
            return <p className="mono mt-1 truncate text-ink" title={value}>{value}</p>;
          }
          const focus: FocusObject = { kind, apiName: target.apiName };
          return (
            <a
              href={focusHref(pageForFocus(focus), focus)}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                onFocusObject(focus);
              }}
              className="mono mt-1 block w-full truncate text-left text-ink underline decoration-dotted underline-offset-2 transition-colors hover:text-brand"
              title={`Open ${target.apiName}`}
            >
              {value}
            </a>
          );
        };

        return (
          <>
            <ExportNotice mode={context?.mode ?? 'demo'} />
            <PageIntro
              title="Mapping Explorer"
              description="Follow lineage from Data Lake Objects to the Data Model Objects they populate."
              actions={
                <>
                  <div className="w-full sm:w-72">
                    <SearchField value={search} onChange={setSearch} placeholder="Search mappings or fields" label="Search mappings" />
                  </div>
                  <DataSpaceFilter options={spaceOptions} value={activeSpace} onChange={setStoredSpace} className="w-full sm:w-44" />
                  {freshness}
                  <ExportMenu items={exportItems} />
                </>
              }
              meta={<Badge tone="brand">{shownFamilyCountLabel(inventory, 'mappings', mappings.length, inventory.mappings.length, 'mappings')}</Badge>}
            />
            {message ? <p className="mb-4 text-xs text-ink-soft" role="status">{message}</p> : null}

            {mappings.length === 0 ? (
              <EmptyState
                title={isFamilyLoading(inventory, 'mappings') ? 'Mappings are still loading' : 'No mappings found'}
                description={isFamilyLoading(inventory, 'mappings')
                  ? 'Matching results will appear here as batches arrive.'
                  : hasFilters
                    ? 'No mappings match the current search and filters.'
                    : 'This org returned no mappings.'}
                icon="route"
                action={hasFilters && !isFamilyLoading(inventory, 'mappings')
                  ? (
                    <Button
                      variant="secondary"
                      onClick={() => { setSearch(''); setStoredSpace(null); }}
                    >
                      Clear search and filters
                    </Button>
                  )
                  : undefined}
              />
            ) : (
              <PaginatedList
                items={mappings}
                pageSize={50}
                getKey={(mapping) => mappingFocusKey(mapping)}
                focusKey={focusedKey}
                container={(children) => <div className="grid gap-4 xl:grid-cols-2">{children}</div>}
                render={(mapping) => {
                  const key = mappingFocusKey(mapping);
                  const isFocused = sameFocusKey(key, focusedKey);
                  return (
                    <Panel
                      padded={false}
                      className={isFocused ? 'border-brand ring-1 ring-brand/30' : ''}
                      data-focused={isFocused ? 'true' : undefined}
                    >
                      <div className="p-5 sm:p-6">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Badge tone="neutral">Mapping</Badge>
                            {isFocused ? <Badge tone="brand">Opened from link</Badge> : null}
                          </div>
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="mono truncate text-ink-faint">{mapping.apiName ?? 'unnamed mapping'}</span>
                            {spaceOfMapping(mapping) ? <span className="mono shrink-0 text-xs text-ink-soft">{spaceOfMapping(mapping)}</span> : null}
                          </span>
                        </div>

                        <div className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto_1fr] sm:items-center">
                          <div className="rounded-lg bg-surface-alt px-3 py-2.5">
                            <p className="label-xs">Source</p>
                            <ObjectName kind="dlo" value={mapping.sourceObject} />
                          </div>
                          <Icon name="arrowRight" size={18} className="mx-auto rotate-90 text-brand sm:rotate-0" />
                          <div className="rounded-lg bg-surface-alt px-3 py-2.5">
                            <p className="label-xs">Target</p>
                            <ObjectName kind="dmo" value={mapping.targetObject} />
                          </div>
                        </div>

                        <details
                          className="group mt-4"
                          open={expanded.has(key)}
                          onToggle={(event) => {
                            const isOpen = event.currentTarget.open;
                            setExpanded((current) => {
                              const next = new Set(current);
                              if (isOpen) next.add(key);
                              else next.delete(key);
                              return next;
                            });
                          }}
                        >
                          <summary className="flex cursor-pointer list-none items-center justify-between rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink hover:bg-surface-alt [&::-webkit-details-marker]:hidden">
                            <span>{mapping.fieldMappings.length} field mappings</span>
                            <Icon name="chevronDown" size={16} className="text-ink-soft transition-transform group-open:rotate-180" />
                          </summary>
                          <div className="mt-3 overflow-x-auto rounded-lg border border-line">
                            <DataTable
                              columns={fieldColumns}
                              rows={mapping.fieldMappings}
                              getRowKey={(field) => `${field.sourceField}-${field.targetField}`}
                              ariaLabel="Field mappings"
                              pageSize={50}
                            />
                          </div>
                        </details>
                      </div>
                    </Panel>
                  );
                }}
              />
            )}
          </>
        );
      }}
    </InventoryBoundary>
  );
}
