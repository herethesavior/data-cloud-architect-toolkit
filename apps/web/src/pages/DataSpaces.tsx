import { useEffect, useRef, useState } from 'react';
import {
  downloadTextFile,
  exportCsvTable,
  exportInventoryJson,
  exportInventoryMarkdown,
} from '@dcat/exporters';
import { isFamilyLoading, shownFamilyCountLabel } from '../lib/inventoryDisplay.ts';
import { countInDataSpace, countStreamsInDataSpace, filterByQuery, sameName } from '../lib/inventory.ts';
import { ExportMenu } from '../components/ExportMenu.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { EmptyState } from '../components/DataStates.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { Icon } from '../components/Icon.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, PaginatedList, Panel, SearchField, SectionHeading } from '../components/ui/index.ts';
import { focusFamilyPending, focusHref, focusNotFoundMessage, pageForFocus } from '../lib/focusLink.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';

const formatLabels = { csv: 'CSV', json: 'JSON', markdown: 'Markdown' } as const;

export function DataSpaces({ context, focusObject, onFocusHandled, onFocusObject }: {
  context: WorkspaceContext | null;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const query = useInventory(context);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState('');
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const focusHandledRef = useRef(onFocusHandled);
  focusHandledRef.current = onFocusHandled;

  // Search and cross-links name a space directly: narrow to it and mark its
  // card so the landing spot is obvious in a long list.
  useEffect(() => {
    if (!focusObject || focusObject.kind !== 'data-space' || !query.isSuccess || !query.data) return;
    const space = query.data.dataSpaces.find((entry) => sameName(entry.apiName, focusObject.apiName)) ?? null;
    if (space) {
      setSearch(space.apiName);
      setHighlighted(space.apiName);
      setMessage('');
      focusHandledRef.current?.();
    } else if (!focusFamilyPending(query.data, ['data-spaces'])) {
      setMessage(focusNotFoundMessage(focusObject));
      focusHandledRef.current?.();
    }
  }, [focusObject, query.isSuccess, query.data]);

  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => {
        const spaces = filterByQuery(inventory.dataSpaces, search, (space) => [
          space.apiName,
          space.label ?? '',
          space.description ?? '',
        ]);

        const countsFor = (spaceApiName: string) => ({
          dlo: countInDataSpace(inventory.dlos, spaceApiName),
          dmo: countInDataSpace(inventory.dmos, spaceApiName),
          stream: countStreamsInDataSpace(inventory, spaceApiName),
        });

        const download = (format: keyof typeof formatLabels, contents: string, extension: string, mimeType: string) => {
          downloadTextFile(`dcat-data-spaces-${inventory.org.alias}.${extension}`, contents, mimeType);
          setMessage(`${formatLabels[format]} export downloaded.`);
        };

        const exportItems: ExportMenuItem[] = [
          {
            id: 'csv',
            label: 'CSV',
            description: 'Visible spaces with object counts',
            icon: 'database',
            onSelect: () => download('csv', exportCsvTable(
              ['API name', 'Label', 'Default', 'Description', 'DLOs', 'DMOs', 'Streams'],
              spaces.map((space) => {
                const counts = countsFor(space.apiName);
                return [
                  space.apiName,
                  space.label,
                  space.isDefault ? 'Yes' : 'No',
                  space.description,
                  counts.dlo,
                  counts.dmo,
                  counts.stream,
                ];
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

        return (
          <>
            <ExportNotice mode={context?.mode ?? 'demo'} />
            <PageIntro
              title="Data Spaces"
              description="Logical boundaries that group objects and define ownership in Data 360."
              actions={
                <>
                  <div className="w-full sm:w-64">
                    <SearchField value={search} onChange={(value) => { setSearch(value); if (value !== highlighted) setHighlighted(null); }} placeholder="Search spaces" label="Search data spaces" />
                  </div>
                  {freshness}
                  <ExportMenu items={exportItems} />
                </>
              }
              meta={<Badge tone="brand">{shownFamilyCountLabel(inventory, 'data-spaces', spaces.length, inventory.dataSpaces.length, 'spaces')}</Badge>}
            />
            {message ? <p className="mb-4 text-xs text-ink-soft" role="status">{message}</p> : null}

            {spaces.length === 0 ? (
              <EmptyState
                title={isFamilyLoading(inventory, 'data-spaces') ? 'Data spaces are still loading' : 'No data spaces found'}
                description={isFamilyLoading(inventory, 'data-spaces')
                  ? 'Matching results will appear here as batches arrive.'
                  : search.trim() !== ''
                    ? 'No data spaces match that search.'
                    : 'This org returned no data spaces.'}
                icon="layers"
                action={search.trim() !== '' && !isFamilyLoading(inventory, 'data-spaces')
                  ? <Button variant="secondary" onClick={() => setSearch('')}>Clear search</Button>
                  : undefined}
              />
            ) : (
              <PaginatedList
                items={spaces}
                pageSize={24}
                getKey={(space) => space.apiName}
                container={(children) => <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3 [grid-auto-rows:1fr]">{children}</div>}
                render={(space) => {
                  const counts = countsFor(space.apiName);
                  const linkedObjects = [
                    ...inventory.dlos
                      .filter((object) => sameName(object.dataSpace, space.apiName))
                      .map((object) => ({ kind: 'dlo' as const, apiName: object.apiName, label: object.label ?? object.apiName })),
                    ...inventory.dmos
                      .filter((object) => sameName(object.dataSpace, space.apiName))
                      .map((object) => ({ kind: 'dmo' as const, apiName: object.apiName, label: object.label ?? object.apiName })),
                  ];

                  // Fixed internal heights (clamped header, fixed chip viewport,
                  // reserved controls slot) keep every card the same height, so
                  // paging the linked-objects chips never shifts the grid.
                  return (
                    <Panel key={space.apiName} padded={false} className={`flex h-full flex-col overflow-hidden ${highlighted === space.apiName ? 'ring-2 ring-brand' : ''}`}>
                      <div className="px-5 pt-5 pb-4 sm:px-6 sm:pt-6 sm:pb-5">
                        <div className="flex items-start justify-between gap-3">
                          <Badge tone={space.isDefault ? 'brand' : 'neutral'} dot>
                            {space.isDefault ? 'Default space' : 'Data space'}
                          </Badge>
                          <Icon name="layers" size={18} className="shrink-0 text-brand" />
                        </div>
                        <h2 className="mt-4 truncate text-base font-semibold tracking-tight text-ink" title={space.label ?? space.apiName}>
                          {space.label ?? space.apiName}
                        </h2>
                        <p className="mono mt-1 truncate text-ink-soft" title={space.apiName}>{space.apiName}</p>
                        <p className="mt-3 line-clamp-2 min-h-10 text-sm text-ink-soft" title={space.description ?? undefined}>
                          {space.description ?? 'No description was provided by the source metadata.'}
                        </p>
                      </div>
                      <div className="grid shrink-0 grid-cols-3 divide-x divide-line border-y border-line bg-surface-alt">
                        {[
                          { label: 'DLOs', value: isFamilyLoading(inventory, 'dlos') ? '…' : counts.dlo },
                          { label: 'DMOs', value: isFamilyLoading(inventory, 'dmos') ? '…' : counts.dmo },
                          { label: 'Streams', value: isFamilyLoading(inventory, 'data-streams') ? '…' : counts.stream },
                        ].map((stat) => (
                          <div key={stat.label} className="px-4 py-3 text-center">
                            <p className="text-lg font-semibold tabular-nums text-ink">{stat.value}</p>
                            <p className="text-[11px] font-medium tracking-wide text-ink-faint uppercase">{stat.label}</p>
                          </div>
                        ))}
                      </div>
                      <div className="flex flex-1 flex-col px-5 py-4 sm:px-6 sm:py-5">
                        <SectionHeading title="Linked objects" as="h4" />
                        {linkedObjects.length === 0 ? (
                          <>
                            <div className="mt-3 flex h-[7.625rem] items-center">
                              <p className="text-sm text-ink-soft">
                                {isFamilyLoading(inventory, 'dlos') || isFamilyLoading(inventory, 'dmos')
                                  ? 'Objects are still loading for this space.'
                                  : 'No objects are assigned to this space.'}
                              </p>
                            </div>
                            <div aria-hidden="true" className="mt-3 h-[4.0625rem]" />
                          </>
                        ) : (
                          <>
                          <PaginatedList
                            items={linkedObjects}
                            pageSize={6}
                            getKey={(object) => `${object.kind}:${object.apiName}`}
                            controlsClassName="mt-3 rounded-lg border"
                            container={(children) => (
                              <div className="mt-3 flex h-[7.625rem] flex-wrap content-start gap-1.5 overflow-y-auto pr-1 [scrollbar-gutter:stable]">
                                {children}
                              </div>
                            )}
                            render={(object) => onFocusObject ? (
                              <a
                                href={focusHref(pageForFocus({ kind: object.kind, apiName: object.apiName }), { kind: object.kind, apiName: object.apiName })}
                                onClick={(event) => {
                                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                                  event.preventDefault();
                                  onFocusObject({ kind: object.kind, apiName: object.apiName });
                                }}
                                className="inline-flex max-w-44 items-center gap-1.5 rounded-md border border-line bg-surface-alt px-2 py-1 text-xs text-ink-soft transition-colors hover:border-brand hover:text-brand"
                                title={`Open ${object.apiName}`}
                              >
                                <span className="shrink-0 font-semibold text-ink-faint">{object.kind.toUpperCase()}</span>
                                <span className="truncate">{object.label}</span>
                              </a>
                            ) : (
                              <span
                                className="inline-flex max-w-44 items-center gap-1.5 rounded-md border border-line bg-surface-alt px-2 py-1 text-xs text-ink-soft"
                                title={object.label}
                              >
                                <span className="shrink-0 font-semibold text-ink-faint">{object.kind.toUpperCase()}</span>
                                <span className="truncate">{object.label}</span>
                              </span>
                            )}
                          />
                          {linkedObjects.length <= 6 ? <div aria-hidden="true" className="mt-3 h-[4.0625rem]" /> : null}
                          </>
                        )}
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
