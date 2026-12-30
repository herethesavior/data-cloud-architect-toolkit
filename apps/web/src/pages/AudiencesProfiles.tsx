import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import type {
  Activation,
  ActivationTarget,
  CalculatedInsight,
  DataAction,
  DataActionTarget,
  DataGraph,
  IdentityResolution,
  InventorySnapshot,
  Segment,
} from '@dcat/core';
import {
  downloadTextFile,
  exportCsvTable,
  exportInventoryJson,
  exportInventoryMarkdown,
} from '@dcat/exporters';
import { EmptyState } from '../components/DataStates.tsx';
import { ExportMenu } from '../components/ExportMenu.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, ColumnSortControls, CopyButton, DataTable, DetailDrawer, PaginatedList, SearchField, SectionHeading, Tabs, sortRowsByColumn } from '../components/ui/index.ts';
import type { DataTableColumn, DataTableSortState, TabItem } from '../components/ui/index.ts';
import { isFamilyLoading, shownFamilyCountLabel } from '../lib/inventoryDisplay.ts';
import {
  familiesForFocusKind,
  focusFamilyPending,
  focusHref,
  focusNotFoundMessage,
} from '../lib/focusLink.ts';
import type { FocusKind, FocusObject } from '../lib/objectDetail.ts';
import { filterByQuery, sameName } from '../lib/inventory.ts';
import {
  buildDataActionTargetSpaceMap,
  canonicalDataSpace,
  dataSpaceOptions,
  useDataSpacePreference,
} from '../lib/dataSpaceFilter.ts';
import { DataSpaceFilter } from '../components/DataSpaceFilter.tsx';
import { findCapability, resourceStatusMessage } from '../lib/resourceStatus.ts';
import { statusTone } from '../lib/statusTone.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';
import { FieldTraceLink } from '../components/fieldTrace/FieldTraceLink.tsx';

interface AudiencesProfilesProps {
  context: WorkspaceContext | null;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onFocusObject?: (target: FocusObject) => void;
  onNavigate?: (page: Page) => void;
}

export type AudiencesTabId =
  | 'segments' | 'activations' | 'targets' | 'identity' | 'graphs' | 'insights' | 'actions' | 'action-targets';

const TAB_GROUPS: { id: string; label: string; tabs: AudiencesTabId[] }[] = [
  { id: 'audiences', label: 'Audiences', tabs: ['segments', 'activations', 'targets'] },
  { id: 'profiles', label: 'Profiles & insights', tabs: ['identity', 'graphs', 'insights'] },
  { id: 'actions', label: 'Data actions', tabs: ['actions', 'action-targets'] },
];

const TAB_LABELS: Record<AudiencesTabId, string> = {
  segments: 'Segments',
  activations: 'Activations',
  targets: 'Targets',
  identity: 'Identity Resolution',
  graphs: 'Data Graphs',
  insights: 'Calculated Insights',
  actions: 'Data Actions',
  'action-targets': 'Action Targets',
};

const TAB_INTROS: Record<AudiencesTabId, string> = {
  segments: 'A segment is an audience definition built on a Data Model Object. DCAT reads the rule that builds it and shows it as readable conditions, never who is in it.',
  activations: 'An activation publishes a segment to a target. DCAT reads which segment and target it names — never the data it sent.',
  targets: 'An activation target is a destination a segment is sent to, such as an email platform. DCAT reads its name, platform, and status only.',
  identity: 'Identity Resolution rules match records from source objects into one unified profile. DCAT reads the rules and object names — never profiles or counts.',
  graphs: 'A data graph connects related objects around a primary object. DCAT reads the participating object names — never graph data or field lists.',
  insights: 'A calculated insight is a computed metric over one or more Data Model Objects. DCAT reads how it is calculated (its SQL and the formula behind each field) — never the rows it produces.',
  actions: 'A data action reacts when records in a source object or data graph change, then sends something to a target. DCAT reads the names only — never trigger conditions.',
  'action-targets': 'A data action target is a destination a data action sends to. DCAT reads its name, type, and status only — never its endpoint settings. Targets carry no Data Space of their own, so this list derives each one from the data actions that use it.',
};

const TAB_FOCUS_KIND: Record<AudiencesTabId, FocusKind> = {
  segments: 'segment',
  activations: 'activation',
  targets: 'activation-target',
  identity: 'identity-resolution',
  graphs: 'data-graph',
  insights: 'insight',
  actions: 'data-action',
  'action-targets': 'data-action-target',
};

function groupForTab(tab: AudiencesTabId): (typeof TAB_GROUPS)[number] {
  return TAB_GROUPS.find((group) => group.tabs.includes(tab)) ?? TAB_GROUPS[0]!;
}

function tabFromUrl(): AudiencesTabId {
  const tab = new URLSearchParams(window.location.search).get('tab');
  return (TAB_GROUPS.flatMap((group) => group.tabs) as string[]).includes(tab ?? '')
    ? tab as AudiencesTabId
    : 'segments';
}

function text(value: string | null | undefined, fallback = 'Not provided'): string {
  return value?.trim() ? value.trim() : fallback;
}

function OverviewField({ label, value, hint, mono = false }: {
  label: string; value: string; hint?: string; mono?: boolean;
}) {
  return (
    <div className="min-w-0 rounded-lg bg-surface-alt p-3">
      <p className="label-xs">{label}</p>
      <p title={value} className={`mt-1 text-sm text-ink ${mono ? 'mono break-all' : 'break-words'}`}>{value}</p>
      {hint ? <p className="mt-1 text-xs text-ink-faint">{hint}</p> : null}
    </div>
  );
}

/** A DLO or DMO's human label when the snapshot has one, else its API name. */
function objectDisplayName(inventory: InventorySnapshot, apiName: string): string {
  const match = [...inventory.dmos, ...inventory.dlos].find((object) => sameName(object.apiName, apiName));
  return match?.label?.trim() || apiName;
}

/** A name link that only claims what the snapshot actually contains. */
function ObjectLink({ inventory, name, kind, label, onFocusObject }: {
  inventory: InventorySnapshot;
  name: string | null | undefined;
  kind: 'object' | 'segment' | 'activation' | 'graph' | 'dataaction' | 'actiontarget' | 'target' | 'identity' | 'insight';
  label?: string;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const trimmed = name?.trim();
  if (!trimmed) return <span className="text-ink-soft">Not named</span>;

  // Generic object names resolve DLO then DMO, exactly like lineage does;
  // family-specific kinds only match their own family.
  const resolve = (): FocusKind | null => {
    switch (kind) {
      case 'object':
        if (inventory.dlos.some((entry) => sameName(entry.apiName, trimmed))) return 'dlo';
        if (inventory.dmos.some((entry) => sameName(entry.apiName, trimmed))) return 'dmo';
        if ((inventory.calculatedInsights ?? []).some((entry) => sameName(entry.apiName, trimmed))) return 'insight';
        return null;
      case 'segment':
        return (inventory.segments ?? []).some((entry) => sameName(entry.apiName, trimmed)) ? 'segment' : null;
      case 'activation':
        return (inventory.activations ?? []).some((entry) =>
          sameName(entry.developerName, trimmed) || sameName(entry.id, trimmed) || sameName(entry.name, trimmed))
          ? 'activation' : null;
      case 'graph':
        return (inventory.dataGraphs ?? []).some((entry) => sameName(entry.developerName, trimmed)) ? 'data-graph' : null;
      case 'dataaction':
        return (inventory.dataActions ?? []).some((entry) => sameName(entry.developerName, trimmed)) ? 'data-action' : null;
      case 'actiontarget':
        return (inventory.dataActionTargets ?? []).some((entry) => sameName(entry.apiName, trimmed)) ? 'data-action-target' : null;
      case 'target':
        return (inventory.activationTargets ?? []).some((entry) =>
          sameName(entry.id, trimmed) || sameName(entry.name, trimmed)) ? 'activation-target' : null;
      case 'identity':
        return (inventory.identityResolutions ?? []).some((entry) =>
          sameName(entry.rulesetId, trimmed) || sameName(entry.id, trimmed) || sameName(entry.label, trimmed))
          ? 'identity-resolution' : null;
      case 'insight':
        return (inventory.calculatedInsights ?? []).some((entry) => sameName(entry.apiName, trimmed)) ? 'insight' : null;
    }
  };

  const focusKind = resolve();
  const display = label ?? trimmed;
  if (focusKind && onFocusObject) {
    const page: Page = focusKind === 'dlo' ? 'dlos'
      : focusKind === 'dmo' ? 'dmos'
        : 'audiences';
    const focus: FocusObject = { kind: focusKind, apiName: trimmed };
    return (
      <a
        href={focusHref(page, focus)}
        onClick={(event: MouseEvent) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          onFocusObject(focus);
        }}
        className="mono break-all text-left text-ink underline decoration-dotted underline-offset-2 transition-colors hover:text-brand"
      >
        {display}
      </a>
    );
  }
  return (
    <span className="min-w-0">
      <span className="mono break-all text-ink">{display}</span>
      <span className="ml-2 text-xs text-ink-faint">not in this snapshot</span>
    </span>
  );
}

function LineageLink({ inventory, nodeId, label, onFocusObject }: {
  inventory: InventorySnapshot;
  nodeId: string;
  label: string;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const focus: FocusObject = { kind: 'lineage-node', apiName: nodeId };
  if (!onFocusObject) return <span className="text-sm text-ink">{label}</span>;
  return (
    <a
      href={`${pagePath('lineage')}?focus=${encodeURIComponent(`lineage-node:${nodeId}`)}`}
      onClick={(event: MouseEvent) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        onFocusObject(focus);
      }}
      className="text-left text-sm text-ink underline decoration-dotted underline-offset-2 transition-colors hover:text-brand"
    >
      {label}
    </a>
  );
}

interface UnavailableCopy { title: string; description: string }

function unavailableCopy(
  inventory: InventorySnapshot,
  family: Parameters<typeof findCapability>[1],
  label: string,
): UnavailableCopy | null {
  const capability = findCapability(inventory, family);
  if (!capability) return null;
  if (capability.status === 'unsupported') {
    const tooOld = /bridge is too old/i.test(capability.message ?? '');
    return tooOld
      ? { title: `${label} are not available yet`, description: 'Your bridge is too old to read them. Update the bridge, then refresh to enable this list.' }
      : { title: `${label} are not available in this org`, description: 'This org or API version does not expose these definitions. DCAT shows this neutrally — it is not an error in the rest of the inventory.' };
  }
  if (capability.status === 'forbidden') {
    return { title: `${label} are not available in this org`, description: 'The connected user cannot read these definitions. DCAT asks for nothing more and shows the rest of the inventory normally.' };
  }
  if (capability.status === 'not-started' && /Turned off in Settings/i.test(capability.message ?? '')) {
    return { title: 'Turned off in Settings', description: 'Audience and profile definitions are disabled in Settings. Turn the setting back on, then refresh, to load this list.' };
  }
  if (capability.status === 'not-started'
    && inventory.warnings.some((warning) => warning.family === family && warning.code === 'OPTIONAL_FAMILIES_NOT_LOADED')) {
    return { title: `${label} were not loaded in this pass`, description: 'Loading stopped before these definitions were read. Refresh to load them.' };
  }
  return null;
}

function FamilyNotice({ inventory, family, label }: {
  inventory: InventorySnapshot;
  family: Parameters<typeof findCapability>[1];
  label: string;
}) {
  const copy = unavailableCopy(inventory, family, label);
  if (!copy) return null;
  return (
    <div className="mb-4 rounded-lg border border-line bg-surface-alt px-4 py-3 text-sm text-ink-soft" role="note">
      <p className="font-medium text-ink">{copy.title}</p>
      <p className="mt-1">{copy.description}</p>
      {/bridge is too old|not available/i.test(copy.description) ? (
        <p className="mt-1 text-xs text-ink-faint">Check Settings &amp; Diagnostics or Org Connections for bridge status.</p>
      ) : null}
    </div>
  );
}

function SummaryStrip({ items, spaces, statuses }: {
  items: number; spaces: string[]; statuses: string[];
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
      <Badge tone="brand">{items} loaded</Badge>
      <span>{spaces.length} data space{spaces.length === 1 ? '' : 's'}: {spaces.join(', ') || 'none recorded'}</span>
      {statuses.length > 0 ? <span>Statuses: {statuses.join(', ')}</span> : null}
    </div>
  );
}

function FilterSelect({ label, value, onChange, options }: {
  label: string; value: string; onChange: (value: string) => void; options: string[];
}) {
  return (
    <label className="w-full sm:w-44">
      <span className="sr-only">{label}</span>
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} className="input h-9 py-1.5">
        <option value="all">All</option>
        {options.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>
  );
}

function uniqueSorted(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))]
    .sort((left, right) => left.localeCompare(right));
}

function TechnicalDetails({ provenance }: { provenance: Segment['provenance'] }) {
  return (
    <details className="rounded-lg border border-line p-4">
      <summary className="cursor-pointer text-sm font-medium text-ink">Technical details</summary>
      <dl className="mt-3 grid gap-2 text-xs text-ink-soft">
        <div className="flex min-w-0 justify-between gap-3"><dt>Endpoint</dt><dd className="mono min-w-0 break-all text-right">{provenance.sourceEndpoint}</dd></div>
        <div className="flex justify-between gap-3"><dt>API version</dt><dd>{provenance.apiVersion}</dd></div>
        <div className="flex justify-between gap-3"><dt>Confidence</dt><dd>{provenance.confidence}</dd></div>
        <div className="flex justify-between gap-3"><dt>Retrieved</dt><dd className="break-all text-right">{provenance.retrievedAt}</dd></div>
      </dl>
    </details>
  );
}

function DrawerShell({ title, subtitle, onClose, children }: {
  title: string; subtitle: string; onClose: () => void; children: React.ReactNode;
}) {
  return (
    <DetailDrawer
      open
      title={title}
      subtitle={subtitle}
      breadcrumbs={`Audiences & Profiles / ${title}`}
      headerActions={<><Badge tone="neutral">Read-only</Badge><CopyButton value={subtitle} label="Copy API name" /></>}
      onClose={onClose}
    >
      <div className="space-y-5">{children}</div>
    </DetailDrawer>
  );
}

/**
 * One generic tab body: search + space/status filters + sortable table + drawer.
 * Contract: columns[0] is the title button that opens the drawer — the phone
 * card reuses its render verbatim, so a tab that reorders columns must keep
 * the title button first.
 */
function FamilyTab<T>(props: {
  inventory: InventorySnapshot;
  family: Parameters<typeof findCapability>[1];
  label: string;
  items: T[];
  getKey: (item: T) => string;
  getLabel: (item: T) => string;
  getIdentity: (item: T) => string;
  getDataSpace: (item: T) => string | null | undefined;
  /** Multi-space attribution where one row can belong to several spaces (defaults to the single getDataSpace). */
  getDataSpaces?: (item: T) => Array<string | null | undefined>;
  /** The shared per-workspace Data Space choice, owned by the page so every tab filters alike. */
  dataSpaceValue: string | null;
  onDataSpaceChange: (value: string | null) => void;
  getStatus: (item: T) => string | null | undefined;
  searchValues: (item: T) => Array<string | null | undefined>;
  columns: (onOpen: (item: T) => void) => DataTableColumn<T>[];
  renderDrawer: (item: T, onClose: () => void) => React.ReactNode;
  csvHeaders: string[];
  csvRow: (item: T) => Array<string | number | boolean | null | undefined>;
  csvName: string;
  selectedKey: string | null;
  onSelect: (item: T) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [statusFilter, setStatusFilter] = useState('all');
  const [exportMessage, setExportMessage] = useState('');
  // Lifted so the phone sort controls and desktop headers share one sort.
  const [sort, setSort] = useState<DataTableSortState | null>(null);

  const spacesOf = (item: T): Array<string | null | undefined> =>
    props.getDataSpaces ? props.getDataSpaces(item) : [props.getDataSpace(item)];
  const spacesText = (item: T): string =>
    spacesOf(item).filter((value): value is string => Boolean(value?.trim())).join(', ');
  const itemSpaces = useMemo(
    () => props.items.flatMap((item) => spacesOf(item)),
    // Inline getters recreate per render; the items identity is the real input.
    [props.items, props.getDataSpace, props.getDataSpaces],
  );
  const spaceOptions = useMemo(
    () => dataSpaceOptions(props.inventory, itemSpaces),
    [props.inventory, itemSpaces],
  );
  const familySpaces = useMemo(() => dataSpaceOptions(undefined, itemSpaces), [itemSpaces]);
  const statusOptions = useMemo(() => uniqueSorted(props.items.map(props.getStatus)), [props.items, props.getStatus]);
  const activeSpace = canonicalDataSpace(spaceOptions, props.dataSpaceValue);
  const activeStatus = statusOptions.includes(statusFilter) ? statusFilter : 'all';
  const hasFilters = deferredSearch.trim() !== '' || activeSpace !== null || activeStatus !== 'all';

  const visible = filterByQuery(props.items, deferredSearch, (item) =>
    props.searchValues(item).filter((value): value is string => Boolean(value)))
    .filter((item) => activeSpace === null || spacesOf(item).some((space) => sameName(space, activeSpace)))
    .filter((item) => activeStatus === 'all' || (props.getStatus(item) ?? '') === activeStatus);

  const selected = props.selectedKey
    ? props.items.find((item) => props.getKey(item) === props.selectedKey) ?? null
    : null;

  const capability = findCapability(props.inventory, props.family);
  const loading = isFamilyLoading(props.inventory, props.family);
  const unavailable = unavailableCopy(props.inventory, props.family, props.label);

  const download = (format: 'csv' | 'json' | 'markdown') => {
    if (format === 'csv') {
      downloadTextFile(
        `dcat-${props.csvName}-${props.inventory.org.alias}.csv`,
        exportCsvTable(props.csvHeaders, visible.map(props.csvRow)),
        'text/csv',
      );
    } else if (format === 'markdown') {
      downloadTextFile(
        `dcat-inventory-${props.inventory.org.alias}.md`,
        exportInventoryMarkdown(props.inventory),
        'text/markdown',
      );
    } else {
      downloadTextFile(
        `dcat-inventory-${props.inventory.org.alias}.json`,
        exportInventoryJson({...props.inventory} as InventorySnapshot),
        'application/json',
      );
    }
    setExportMessage(`${format === 'markdown' ? 'Markdown' : format.toUpperCase()} export downloaded.`);
  };

  const exportItems: ExportMenuItem[] = [
    { id: 'csv', label: 'CSV', description: `Visible ${props.label.toLowerCase()}`, icon: 'download', onSelect: () => download('csv') },
    { id: 'json', label: 'JSON', description: 'Complete machine-readable inventory', icon: 'layers', onSelect: () => download('json') },
    { id: 'markdown', label: 'Markdown', description: 'Complete architecture documentation (full inventory)', icon: 'book', onSelect: () => download('markdown') },
  ];

  const columns = props.columns(props.onSelect);

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="w-full sm:w-64">
          <SearchField value={search} onChange={setSearch} placeholder={`Search ${props.label.toLowerCase()}`} label={`Search ${props.label.toLowerCase()}`} />
        </div>
        {spaceOptions.length > 0 ? (
          <DataSpaceFilter options={spaceOptions} value={activeSpace} onChange={props.onDataSpaceChange} className="w-full sm:w-44" />
        ) : null}
        {statusOptions.length > 0 ? (
          <FilterSelect label="Filter by status" value={activeStatus} onChange={setStatusFilter} options={statusOptions} />
        ) : null}
        <Badge tone="brand">{shownFamilyCountLabel(props.inventory, props.family, visible.length, props.items.length, props.label.toLowerCase())}</Badge>
        <div className="ml-auto"><ExportMenu items={exportItems} /></div>
      </div>
      {exportMessage ? <p className="mb-3 text-xs text-ink-soft" role="status">{exportMessage}</p> : null}
      <FamilyNotice inventory={props.inventory} family={props.family} label={props.label} />
      <SummaryStrip
        items={props.items.length}
        spaces={familySpaces}
        statuses={statusOptions}
      />
      {visible.length === 0 ? (
        <EmptyState
          title={unavailable
            ? unavailable.title
            : loading
              ? `${props.label} are still loading`
              : capability && capability.status !== 'available' && capability.status !== 'not-started'
                ? `${props.label} could not be fully loaded`
                : hasFilters
                  ? `No ${props.label.toLowerCase()} match these filters`
                  : `None in this org`}
          description={unavailable
            ? unavailable.description
            : loading
              ? 'Batches are still arriving; this list is not final yet.'
              : capability && capability.status !== 'available' && capability.status !== 'not-started'
                ? resourceStatusMessage(capability)
                : hasFilters
                  ? 'Try a different search or clear the filters.'
                  : `This org returned no ${props.label.toLowerCase()}.`}
          icon="layers"
          action={hasFilters ? (
            <Button
              variant="secondary"
              onClick={() => { setSearch(''); props.onDataSpaceChange(null); setStatusFilter('all'); }}
            >
              Clear search and filters
            </Button>
          ) : undefined}
        />
      ) : (
        <>
          {/* Same wrapper rule as the other explorers: hide the whole
              mobile list (cards, sort controls, pagination) on desktop. */}
          <div className="md:hidden">
            <ColumnSortControls columns={columns} sort={sort} onSortChange={setSort} />
            <PaginatedList
              items={sortRowsByColumn(visible, columns, sort)}
              pageSize={100}
              resetSignal={`${sort?.key ?? ''}:${sort?.direction ?? ''}`}
              getKey={props.getKey}
              container={(children) => <div className="grid gap-2">{children}</div>}
              render={(item) => (
                <div className="panel w-full p-4">
                  {columns[0]?.render(item)}
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
                    <Badge tone={statusTone(props.getStatus(item))}>{text(props.getStatus(item), 'Status unknown')}</Badge>
                    {spacesText(item) ? <span className="mono">{spacesText(item)}</span> : null}
                  </div>
                  <dl className="mt-3 space-y-1.5 text-xs text-ink-soft">
                    {columns.slice(1)
                      .filter((column) => column.key !== 'status' && column.key !== 'space')
                      .map((column) => (
                        <div key={column.key} className="flex items-baseline justify-between gap-3">
                          <dt className="shrink-0 text-ink-faint">{typeof column.header === 'string' ? column.header : column.key}</dt>
                          <dd className="min-w-0 text-right">{column.render(item)}</dd>
                        </div>
                      ))}
                  </dl>
                </div>
              )}
            />
          </div>
          <div className="panel hidden overflow-hidden md:block">
            <DataTable
              columns={columns}
              rows={visible}
              getRowKey={props.getKey}
              ariaLabel={`${props.label} results`}
              pageSize={100}
              sort={sort}
              onSortChange={setSort}
            />
          </div>
        </>
      )}
      {selected ? props.renderDrawer(selected, props.onClose) : null}
    </>
  );
}

export function AudiencesProfiles({ context, focusObject, onFocusHandled, onFocusObject, onNavigate }: AudiencesProfilesProps) {
  const query = useInventory(context);
  const [storedSpace, setStoredSpace] = useDataSpacePreference(context);
  // Derived once per snapshot, not per render of every tab's content.
  const targetSpaces = useMemo(
    () => buildDataActionTargetSpaceMap({ dataActions: query.data?.dataActions ?? [] }),
    [query.data?.dataActions],
  );
  const [activeTab, setActiveTab] = useState<AudiencesTabId>(() => tabFromUrl());
  const [selectedByTab, setSelectedByTab] = useState<Partial<Record<AudiencesTabId, string>>>({});
  const [focusMessage, setFocusMessage] = useState('');
  const [focusNonce, setFocusNonce] = useState(0);
  const [lastTabByGroup, setLastTabByGroup] = useState<Partial<Record<string, AudiencesTabId>>>({});
  const focusHandledRef = useRef(onFocusHandled);
  focusHandledRef.current = onFocusHandled;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const selectedByTabRef = useRef(selectedByTab);
  selectedByTabRef.current = selectedByTab;
  // Progressive snapshots re-run the focus effect with the same focus object
  // until the App clears it; handle each target once so the tab remount and
  // URL writes below happen exactly once per link.
  const handledFocusRef = useRef<FocusObject | null>(null);

  useEffect(() => {
    const syncTab = () => {
      const next = tabFromUrl();
      // Same-tab history entries (skip-link hash noise) are not navigation:
      // leave the tab and any open drawer exactly as they are.
      if (next === activeTabRef.current) return;
      setActiveTab(next);
      // History navigation is explicit: a drawer left open on another tab
      // must not remount (and steal focus to its Close button) when Back or
      // Forward returns to that tab. Closing it unmounts the focused Close
      // button, so rescue focus to the page main region once unmounts land.
      if (Object.keys(selectedByTabRef.current).length === 0) return;
      setSelectedByTab({});
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          document.getElementById('main-content')?.focus({ preventScroll: true });
        }
      });
    };
    window.addEventListener('popstate', syncTab);
    return () => window.removeEventListener('popstate', syncTab);
  }, []);

  const changeTab = (tab: AudiencesTabId) => {
    // Re-clicking the active tab must not push a duplicate history entry
    // (the first Back press would visibly do nothing).
    if (tab === activeTab) return;
    setLastTabByGroup((current) => ({ ...current, [groupForTab(tab).id]: tab }));
    setActiveTab(tab);
    const url = new URL(window.location.href);
    if (tab === 'segments') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    url.pathname = pagePath('audiences');
    url.hash = '';
    window.history.pushState(null, '', `${url.pathname}${url.search}`);
  };

  useEffect(() => {
    if (!focusObject || !query.isSuccess || !query.data) return;
    if (handledFocusRef.current === focusObject) return;
    const inventory = query.data;
    const tabForKind = (kind: FocusKind): AudiencesTabId | null => {
      const entry = (Object.entries(TAB_FOCUS_KIND) as Array<[AudiencesTabId, FocusKind]>)
        .find(([, focusKind]) => focusKind === kind);
      return entry?.[0] ?? null;
    };
    const tab = tabForKind(focusObject.kind);
    if (!tab) return;
    const keyFor = (candidateTab: AudiencesTabId, name: string): string | null => {
      const matches = (value: string | null | undefined) => sameName(value, name);
      switch (candidateTab) {
        case 'segments': return (inventory.segments ?? []).find((s) => matches(s.apiName))?.apiName ?? null;
        case 'activations': {
          const hit = (inventory.activations ?? []).find((a) => matches(a.developerName) || matches(a.id) || matches(a.name));
          return hit ? (hit.developerName ?? hit.id ?? hit.name ?? null) : null;
        }
        case 'targets': {
          const hit = (inventory.activationTargets ?? []).find((t) => matches(t.id) || matches(t.name));
          return hit ? (hit.id ?? hit.name ?? null) : null;
        }
        case 'identity': {
          const hit = (inventory.identityResolutions ?? []).find((r) => matches(r.rulesetId) || matches(r.id) || matches(r.label));
          return hit ? (hit.rulesetId ?? hit.id ?? hit.label ?? null) : null;
        }
        case 'graphs': return (inventory.dataGraphs ?? []).find((g) => matches(g.developerName))?.developerName ?? null;
        case 'insights': return (inventory.calculatedInsights ?? []).find((i) => matches(i.apiName))?.apiName ?? null;
        case 'actions': return (inventory.dataActions ?? []).find((a) => matches(a.developerName))?.developerName ?? null;
        case 'action-targets': return (inventory.dataActionTargets ?? []).find((t) => matches(t.apiName))?.apiName ?? null;
      }
    };
    const key = keyFor(tab, focusObject.apiName);
    if (key) {
      handledFocusRef.current = focusObject;
      // A focus link names one record: clear the shared space choice so
      // the record's row is visible in the remounted tab below.
      setStoredSpace(null);
      setActiveTab(tab);
      // A focus link selects exactly this record. Keeping other tabs'
      // selections would resurrect their drawers on a later tab visit.
      setSelectedByTab({ [tab]: key });
      // Remount the tab body so a search/filter typed before the link was
      // followed cannot hide the very record it opened.
      setFocusNonce((nonce) => nonce + 1);
      setFocusMessage('');
      // Keep the address bar in agreement with the tab this focus opened;
      // the App-level handled cleanup then drops the focus param itself.
      const url = new URL(window.location.href);
      if (tab === 'segments') url.searchParams.delete('tab');
      else url.searchParams.set('tab', tab);
      url.pathname = pagePath('audiences');
      url.hash = '';
      window.history.replaceState(null, '', `${url.pathname}${url.search}`);
      focusHandledRef.current?.();
    } else if (!focusFamilyPending(inventory, familiesForFocusKind(focusObject.kind))) {
      handledFocusRef.current = focusObject;
      setFocusMessage(focusNotFoundMessage(focusObject));
      focusHandledRef.current?.();
    }
  }, [focusObject, query.isSuccess, query.data, setStoredSpace]);

  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => {
        const group = groupForTab(activeTab);
        const select = (tab: AudiencesTabId) => (itemKey: string) =>
          setSelectedByTab((current) => ({ ...current, [tab]: itemKey }));

        const tabItems: TabItem[] = TAB_GROUPS.flatMap((tabGroup) =>
          tabGroup.tabs.map((tab) => ({
            id: tab,
            label: TAB_LABELS[tab],
            content: (
              <div key={focusNonce}>
                <p className="mb-4 max-w-3xl text-sm leading-6 text-ink-soft">{TAB_INTROS[tab]}</p>
                {renderTab(tab, inventory, selectedByTab[tab] ?? null, select(tab), () =>
                  setSelectedByTab((current) => {
                    const next = { ...current };
                    delete next[tab];
                    return next;
                  }),
                onFocusObject, storedSpace, setStoredSpace, targetSpaces, onNavigate)}
              </div>
            ),
          })),
        );

        return (
          <>
            <ExportNotice mode={context?.mode ?? 'demo'} />
            <PageIntro
              title="Audiences & Profiles"
              description="Audience, profile, insight, and data-action definitions in this org — definitions only, never the people or records behind them."
              actions={<>{freshness}</>}
            />
            {focusMessage ? <p className="mb-4 text-xs text-ink-soft" role="status">{focusMessage}</p> : null}

            <div className="mb-4 inline-flex flex-wrap gap-1 rounded-lg border border-line bg-surface-alt p-1" role="group" aria-label="Audience page group">
              {TAB_GROUPS.map((tabGroup) => (
                <button
                  key={tabGroup.id}
                  type="button"
                  aria-pressed={group.id === tabGroup.id}
                  onClick={() => {
                    // Re-clicking the active group is a no-op; switching groups
                    // returns to the sub-tab last used there, not its first.
                    if (group.id === tabGroup.id) return;
                    changeTab(lastTabByGroup[tabGroup.id] ?? tabGroup.tabs[0]!);
                  }}
                  className={`inline-flex min-h-9 min-w-6 items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                    group.id === tabGroup.id ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface hover:text-ink'
                  }`}
                >
                  {tabGroup.label}
                </button>
              ))}
            </div>

            <Tabs
              items={tabItems.filter((item) => group.tabs.includes(item.id as AudiencesTabId))}
              label={`${group.label} definitions`}
              activeId={activeTab}
              onActiveChange={(id) => changeTab(id as AudiencesTabId)}
            />
          </>
        );
      }}
    </InventoryBoundary>
  );
}

function renderTab(
  tab: AudiencesTabId,
  inventory: InventorySnapshot,
  selectedKey: string | null,
  onSelect: (key: string) => void,
  onClose: () => void,
  onFocusObject: ((target: FocusObject) => void) | undefined,
  dataSpaceValue: string | null,
  onDataSpaceChange: (value: string | null) => void,
  targetSpaces: ReadonlyMap<string, string[]>,
  onNavigate?: (page: Page) => void,
): React.ReactNode {
  switch (tab) {
    case 'segments':
      return (
        <FamilyTab<Segment>
          inventory={inventory}
          family="segments"
          label="Segments"
          items={inventory.segments ?? []}
          getKey={(segment) => segment.apiName}
          getLabel={(segment) => text(segment.displayName, segment.apiName)}
          getIdentity={(segment) => segment.apiName}
          getDataSpace={(segment) => segment.dataSpace}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(segment) => segment.segmentStatus}
          searchValues={(segment) => [segment.apiName, segment.displayName, segment.description, segment.segmentOnApiName, segment.dataSpace]}
          columns={(_onOpen) => [
            {
              key: 'segment', header: 'Segment',
              sortValue: (s) => s.displayName ?? s.apiName,
              render: (s) => (
                <button type="button" onClick={() => onSelect(s.apiName)} className="min-w-0 text-left">
                  <p className="break-words font-medium text-ink">{text(s.displayName, s.apiName)}</p>
                  <p className="mono mt-0.5 break-all text-ink-faint">{s.apiName}</p>
                </button>
              ),
            },
            { key: 'source', header: 'Built on', sortValue: (s) => s.segmentOnApiName ?? null, render: (s) => <ObjectLink inventory={inventory} name={s.segmentOnApiName} kind="object" onFocusObject={onFocusObject} /> },
            { key: 'status', header: 'Status', sortValue: (s) => s.segmentStatus ?? null, render: (s) => <Badge tone={statusTone(s.segmentStatus)}>{text(s.segmentStatus, 'Status unknown')}</Badge> },
            { key: 'space', header: 'Data space', hideBelow: 'md', sortValue: (s) => s.dataSpace ?? null, render: (s) => <span className="text-sm text-ink-soft">{text(s.dataSpace)}</span> },
          ]}
          renderDrawer={(segment, close) => (
            <DrawerShell title={text(segment.displayName, segment.apiName)} subtitle={segment.apiName} onClose={close}>
              <div>
                <SectionHeading title="Overview" />
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <OverviewField label="Status" value={text(segment.segmentStatus, 'Status unknown')} />
                  <OverviewField label="Publish status" value={text(segment.publishStatus)} />
                  <OverviewField label="Description" value={text(segment.description)} />
                  <OverviewField label="Data space" value={text(segment.dataSpace)} />
                  <OverviewField label="API name" value={segment.apiName} mono />
                </div>
              </div>
              <div>
                <SectionHeading title="Links" />
                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                  <span className="text-ink-soft">Built on</span>
                  <ObjectLink inventory={inventory} name={segment.segmentOnApiName} kind="object" onFocusObject={onFocusObject} />
                  <LineageLink inventory={inventory} nodeId={`segment:${segment.apiName}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                </div>
                {segment.segmentMembershipTable ? (
                  <p className="mt-2 text-xs text-ink-faint">Membership table (plain text): <span className="mono">{segment.segmentMembershipTable}</span></p>
                ) : null}
              </div>
              <div>
                <SectionHeading title="Who is included" />
                {segment.criteriaText ? (
                  <>
                    <p className="mt-3 rounded-lg bg-surface-alt px-3.5 py-3 text-sm text-ink">{segment.criteriaText}</p>
                    {(segment.criteriaFields ?? []).length > 0 ? (
                      <ul className="mt-3 space-y-1.5" aria-label="Fields this rule reads">
                        {(segment.criteriaFields ?? []).map((reference) => (
                          <li key={`${reference.object}.${reference.field}`} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                            <span className="break-all text-xs text-ink-soft" title={`${reference.object}.${reference.field}`}>{objectDisplayName(inventory, reference.object)} · <span className="mono">{reference.field}</span></span>
                            <FieldTraceLink object={reference.object} field={reference.field} direction="upstream" onNavigate={onNavigate} />
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </>
                ) : (
                  <p className="mt-3 text-sm text-ink-soft">
                    No readable filter rule was returned for this segment. Segments defined another way (for example with SQL) do not expose a filter tree, so DCAT shows nothing rather than guessing.
                  </p>
                )}
              </div>
              <TechnicalDetails provenance={segment.provenance} />
            </DrawerShell>
          )}
          csvHeaders={['API name', 'Label', 'Data space', 'Status', 'Publish status', 'Built on', 'Membership table', 'Source endpoint']}
          csvRow={(s) => [s.apiName, s.displayName, s.dataSpace, s.segmentStatus, s.publishStatus, s.segmentOnApiName, s.segmentMembershipTable, s.provenance.sourceEndpoint]}
          csvName="segments"
          selectedKey={selectedKey}
          onSelect={(segment) => onSelect(segment.apiName)}
          onClose={onClose}
        />
      );
    case 'activations':
      return (
        <FamilyTab<Activation>
          inventory={inventory}
          family="activations"
          label="Activations"
          items={inventory.activations ?? []}
          getKey={(a) => a.developerName ?? a.id ?? a.name ?? 'activation'}
          getLabel={(a) => text(a.name, a.developerName ?? a.id ?? 'Activation')}
          getIdentity={(a) => a.developerName ?? a.id ?? a.name ?? 'activation'}
          getDataSpace={(a) => a.dataSpaceName}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(a) => a.status}
          searchValues={(a) => [a.name, a.developerName, a.segmentApiName, a.activationTargetName, a.dataSpaceName]}
          columns={(_onOpen) => [
            {
              key: 'activation', header: 'Activation',
              sortValue: (a) => a.name ?? a.developerName ?? null,
              render: (a) => {
                const key = a.developerName ?? a.id ?? a.name ?? 'activation';
                return (
                  <button type="button" onClick={() => onSelect(key)} className="min-w-0 text-left">
                    <p className="break-words font-medium text-ink">{text(a.name, key)}</p>
                    <p className="mono mt-0.5 break-all text-ink-faint">{key}</p>
                  </button>
                );
              },
            },
            { key: 'segment', header: 'Segment', sortValue: (a) => a.segmentApiName ?? null, render: (a) => <ObjectLink inventory={inventory} name={a.segmentApiName} kind="segment" onFocusObject={onFocusObject} /> },
            { key: 'target', header: 'Target', hideBelow: 'md', sortValue: (a) => a.activationTargetName ?? null, render: (a) => <ObjectLink inventory={inventory} name={a.activationTargetName ?? a.activationTargetId} kind="target" onFocusObject={onFocusObject} /> },
            { key: 'status', header: 'Status', sortValue: (a) => a.status ?? null, render: (a) => <Badge tone={statusTone(a.status)}>{text(a.status, 'Status unknown')}</Badge> },
          ]}
          renderDrawer={(activation, close) => {
            const identity = activation.developerName ?? activation.id ?? activation.name ?? 'activation';
            return (
              <DrawerShell title={text(activation.name, identity)} subtitle={identity} onClose={close}>
                <div>
                  <SectionHeading title="Overview" />
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <OverviewField label="Status" value={text(activation.status, 'Status unknown')} />
                    <OverviewField label="Type" value={text(activation.activationType)} />
                    <OverviewField label="Last publish" value={text(activation.lastPublishStatus)} />
                    <OverviewField label="Data space" value={text(activation.dataSpaceName)} />
                  </div>
                </div>
                <div>
                  <SectionHeading title="Links" />
                  <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                    <span className="text-ink-soft">Segment</span>
                    <ObjectLink inventory={inventory} name={activation.segmentApiName} kind="segment" onFocusObject={onFocusObject} />
                    <span className="text-ink-soft">Target</span>
                    <ObjectLink inventory={inventory} name={activation.activationTargetName ?? activation.activationTargetId} kind="target" onFocusObject={onFocusObject} />
                    <LineageLink inventory={inventory} nodeId={`activation:${identity}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                  </div>
                </div>
                <TechnicalDetails provenance={activation.provenance} />
              </DrawerShell>
            );
          }}
          csvHeaders={['Name', 'Developer name', 'Data space', 'Status', 'Segment', 'Target', 'Source endpoint']}
          csvRow={(a) => [a.name, a.developerName, a.dataSpaceName, a.status, a.segmentApiName, a.activationTargetName, a.provenance.sourceEndpoint]}
          csvName="activations"
          selectedKey={selectedKey}
          onSelect={(a) => onSelect(a.developerName ?? a.id ?? a.name ?? 'activation')}
          onClose={onClose}
        />
      );
    case 'targets':
      return (
        <FamilyTab<ActivationTarget>
          inventory={inventory}
          family="activation-targets"
          label="Activation Targets"
          items={inventory.activationTargets ?? []}
          getKey={(t) => t.id ?? t.name ?? 'target'}
          getLabel={(t) => text(t.name, t.id ?? 'Target')}
          getIdentity={(t) => t.id ?? t.name ?? 'target'}
          getDataSpace={(t) => t.dataSpaceName}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(t) => t.status}
          searchValues={(t) => [t.name, t.platformName, t.platformType, t.description]}
          columns={(_onOpen) => [
            {
              key: 'target', header: 'Target',
              sortValue: (t) => t.name ?? t.id ?? null,
              render: (t) => {
                const key = t.id ?? t.name ?? 'target';
                return (
                  <button type="button" onClick={() => onSelect(key)} className="min-w-0 text-left">
                    <p className="break-words font-medium text-ink">{text(t.name, key)}</p>
                    <p className="mono mt-0.5 break-all text-ink-faint">{key}</p>
                  </button>
                );
              },
            },
            { key: 'platform', header: 'Platform', sortValue: (t) => t.platformName ?? null, render: (t) => <span className="text-sm text-ink-soft">{text(t.platformName)}</span> },
            { key: 'status', header: 'Status', sortValue: (t) => t.status ?? null, render: (t) => <Badge tone={statusTone(t.status)}>{text(t.status, 'Status unknown')}</Badge> },
          ]}
          renderDrawer={(target, close) => {
            const identity = target.id ?? target.name ?? 'target';
            return (
              <DrawerShell title={text(target.name, identity)} subtitle={identity} onClose={close}>
                <div>
                  <SectionHeading title="Overview" />
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <OverviewField label="Status" value={text(target.status, 'Status unknown')} />
                    <OverviewField label="Platform" value={text(target.platformName)} />
                    <OverviewField label="Platform type" value={text(target.platformType)} />
                    <OverviewField label="Data space" value={text(target.dataSpaceName)} />
                    <OverviewField label="Description" value={text(target.description)} />
                  </div>
                </div>
                <div>
                  <SectionHeading title="Links" />
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                    <LineageLink inventory={inventory} nodeId={`target:${identity}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                  </div>
                </div>
                <TechnicalDetails provenance={target.provenance} />
              </DrawerShell>
            );
          }}
          csvHeaders={['Name', 'ID', 'Platform', 'Type', 'Data space', 'Status', 'Source endpoint']}
          csvRow={(t) => [t.name, t.id, t.platformName, t.platformType, t.dataSpaceName, t.status, t.provenance.sourceEndpoint]}
          csvName="activation-targets"
          selectedKey={selectedKey}
          onSelect={(t) => onSelect(t.id ?? t.name ?? 'target')}
          onClose={onClose}
        />
      );
    case 'identity':
      return (
        <FamilyTab<IdentityResolution>
          inventory={inventory}
          family="identity-resolutions"
          label="Identity Resolution"
          items={inventory.identityResolutions ?? []}
          getKey={(r) => r.rulesetId ?? r.id ?? r.label ?? 'identity-resolution'}
          getLabel={(r) => text(r.label, r.rulesetId ?? r.id ?? 'Identity Resolution')}
          getIdentity={(r) => r.rulesetId ?? r.id ?? r.label ?? 'identity-resolution'}
          getDataSpace={(r) => r.dataSpaceName}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(r) => r.rulesetStatus}
          searchValues={(r) => [
            r.label, r.objectApiName, r.secondaryDmo,
            ...(r.reconciliationRules ?? []).flatMap((rule) => [rule.unifiedDmoName, rule.linkDmoName, ...(rule.sourceNames ?? [])]),
          ]}
          columns={(_onOpen) => [
            {
              key: 'ruleset', header: 'Ruleset',
              sortValue: (r) => r.label ?? r.rulesetId ?? null,
              render: (r) => {
                const key = r.rulesetId ?? r.id ?? r.label ?? 'identity-resolution';
                return (
                  <button type="button" onClick={() => onSelect(key)} className="min-w-0 text-left">
                    <p className="break-words font-medium text-ink">{text(r.label, key)}</p>
                    <p className="mono mt-0.5 break-all text-ink-faint">{key}</p>
                  </button>
                );
              },
            },
            { key: 'object', header: 'Primary object', sortValue: (r) => r.objectApiName ?? null, render: (r) => <ObjectLink inventory={inventory} name={r.objectApiName} kind="object" onFocusObject={onFocusObject} /> },
            { key: 'status', header: 'Status', sortValue: (r) => r.rulesetStatus ?? null, render: (r) => <Badge tone={statusTone(r.rulesetStatus)}>{text(r.rulesetStatus, 'Status unknown')}</Badge> },
          ]}
          renderDrawer={(ruleset, close) => {
            const identity = ruleset.rulesetId ?? ruleset.id ?? ruleset.label ?? 'identity-resolution';
            return (
              <DrawerShell title={text(ruleset.label, identity)} subtitle={identity} onClose={close}>
                <div>
                  <SectionHeading title="Overview" />
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <OverviewField label="Status" value={text(ruleset.rulesetStatus, 'Status unknown')} />
                    <OverviewField label="Last job" value={text(ruleset.lastJobStatus)} />
                    <OverviewField label="Configuration" value={text(ruleset.configurationType)} />
                    <OverviewField label="Data space" value={text(ruleset.dataSpaceName)} />
                  </div>
                </div>
                <div>
                  <SectionHeading title="Links" />
                  <div className="mt-3 space-y-2 text-sm">
                    <p><span className="text-ink-soft">Primary object: </span><ObjectLink inventory={inventory} name={ruleset.objectApiName} kind="object" onFocusObject={onFocusObject} /></p>
                    <p><span className="text-ink-soft">Secondary DMO: </span><ObjectLink inventory={inventory} name={ruleset.secondaryDmo} kind="object" onFocusObject={onFocusObject} /></p>
                    {(ruleset.reconciliationRules ?? []).map((rule, index) => (
                      <p key={index}>
                        <span className="text-ink-soft">Unified DMO: </span>
                        <ObjectLink inventory={inventory} name={rule.unifiedDmoName} kind="object" onFocusObject={onFocusObject} />
                        {rule.linkDmoName ? (<><span className="text-ink-soft"> · Link DMO: </span><ObjectLink inventory={inventory} name={rule.linkDmoName} kind="object" onFocusObject={onFocusObject} /></>) : null}
                        {(rule.sourceNames ?? []).map((sourceName) => (
                          <span key={sourceName} className="ml-2">
                            <span className="text-ink-soft">Source: </span>
                            <ObjectLink inventory={inventory} name={sourceName} kind="object" onFocusObject={onFocusObject} />
                          </span>
                        ))}
                      </p>
                    ))}
                    {(ruleset.matchRules ?? []).flatMap((rule) => rule.criteria ?? []).map((criterion, index) => criterion.entityName ? (
                      <p key={index}>
                        <span className="text-ink-soft">Match entity: </span>
                        <ObjectLink inventory={inventory} name={criterion.entityName} kind="object" onFocusObject={onFocusObject} />
                        {criterion.fieldName ? <span className="mono text-ink-faint">.{criterion.fieldName}</span> : null}
                      </p>
                    ) : null)}
                    <LineageLink inventory={inventory} nodeId={`identity:${identity}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                  </div>
                </div>
                <TechnicalDetails provenance={ruleset.provenance} />
              </DrawerShell>
            );
          }}
          csvHeaders={['Ruleset', 'Label', 'Data space', 'Status', 'Primary object', 'Secondary DMO', 'Unified DMOs', 'Source endpoint']}
          csvRow={(r) => [r.rulesetId ?? r.id, r.label, r.dataSpaceName, r.rulesetStatus, r.objectApiName, r.secondaryDmo, (r.reconciliationRules ?? []).map((rule) => rule.unifiedDmoName).filter(Boolean).join(', '), r.provenance.sourceEndpoint]}
          csvName="identity-resolutions"
          selectedKey={selectedKey}
          onSelect={(r) => onSelect(r.rulesetId ?? r.id ?? r.label ?? 'identity-resolution')}
          onClose={onClose}
        />
      );
    case 'graphs':
      return (
        <FamilyTab<DataGraph>
          inventory={inventory}
          family="data-graphs"
          label="Data Graphs"
          items={inventory.dataGraphs ?? []}
          getKey={(g) => g.developerName}
          getLabel={(g) => g.developerName}
          getIdentity={(g) => g.developerName}
          getDataSpace={(g) => g.dataspaceName}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(g) => g.status}
          searchValues={(g) => [g.developerName, g.description, g.primaryObjectName, g.memberDmoName, ...(g.relatedObjectNames ?? [])]}
          columns={(_onOpen) => [
            {
              key: 'graph', header: 'Data Graph',
              sortValue: (g) => g.developerName,
              render: (g) => (
                <button type="button" onClick={() => onSelect(g.developerName)} className="min-w-0 text-left">
                  <p className="mono break-all font-medium text-ink">{g.developerName}</p>
                </button>
              ),
            },
            { key: 'primary', header: 'Primary object', sortValue: (g) => g.primaryObjectName ?? null, render: (g) => <ObjectLink inventory={inventory} name={g.primaryObjectName} kind="object" onFocusObject={onFocusObject} /> },
            { key: 'status', header: 'Status', sortValue: (g) => g.status ?? null, render: (g) => <Badge tone={statusTone(g.status)}>{text(g.status, 'Status unknown')}</Badge> },
          ]}
          renderDrawer={(graph, close) => (
            <DrawerShell title={graph.developerName} subtitle={graph.developerName} onClose={close}>
              <div>
                <SectionHeading title="Overview" />
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <OverviewField label="Status" value={text(graph.status, 'Status unknown')} />
                  <OverviewField label="Version" value={text(graph.version)} />
                  <OverviewField label="Description" value={text(graph.description)} />
                  <OverviewField label="Data space" value={text(graph.dataspaceName)} />
                </div>
              </div>
              <div>
                <SectionHeading title="Links" />
                <div className="mt-3 space-y-2 text-sm">
                  <p><span className="text-ink-soft">Primary object: </span><ObjectLink inventory={inventory} name={graph.primaryObjectName} kind="object" onFocusObject={onFocusObject} /></p>
                  <p><span className="text-ink-soft">Member DMO: </span><ObjectLink inventory={inventory} name={graph.memberDmoName} kind="object" onFocusObject={onFocusObject} /></p>
                  {(graph.relatedObjectNames ?? []).map((name) => (
                    <p key={name}><span className="text-ink-soft">Related: </span><ObjectLink inventory={inventory} name={name} kind="object" onFocusObject={onFocusObject} /></p>
                  ))}
                  <LineageLink inventory={inventory} nodeId={`graph:${graph.developerName}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                </div>
                <p className="mt-2 text-xs text-ink-faint">
                  Generated tables (plain text): <span className="mono">{text(graph.idDmoName)}</span> · <span className="mono">{text(graph.valuesDmoName)}</span>
                </p>
              </div>
              <TechnicalDetails provenance={graph.provenance} />
            </DrawerShell>
          )}
          csvHeaders={['Developer name', 'Data space', 'Status', 'Primary object', 'Member DMO', 'Related objects', 'Source endpoint']}
          csvRow={(g) => [g.developerName, g.dataspaceName, g.status, g.primaryObjectName, g.memberDmoName, (g.relatedObjectNames ?? []).join(', '), g.provenance.sourceEndpoint]}
          csvName="data-graphs"
          selectedKey={selectedKey}
          onSelect={(g) => onSelect(g.developerName)}
          onClose={onClose}
        />
      );
    case 'insights':
      return (
        <FamilyTab<CalculatedInsight>
          inventory={inventory}
          family="calculated-insights"
          label="Calculated Insights"
          items={inventory.calculatedInsights ?? []}
          getKey={(i) => i.apiName}
          getLabel={(i) => text(i.label, i.apiName)}
          getIdentity={(i) => i.apiName}
          getDataSpace={(i) => i.dataSpace}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(i) => i.calculatedInsightStatus}
          searchValues={(i) => [i.apiName, i.label, ...(i.sources ?? [])]}
          columns={(_onOpen) => [
            {
              key: 'insight', header: 'Calculated Insight',
              sortValue: (i) => i.label ?? i.apiName,
              render: (i) => (
                <button type="button" onClick={() => onSelect(i.apiName)} className="min-w-0 text-left">
                  <p className="break-words font-medium text-ink">{text(i.label, i.apiName)}</p>
                  <p className="mono mt-0.5 break-all text-ink-faint">{i.apiName}</p>
                </button>
              ),
            },
            { key: 'sources', header: 'Sources', sortValue: (i) => (i.sources ?? []).join(', '), render: (i) => <span className="mono break-all text-sm text-ink-soft">{(i.sources ?? []).join(', ') || '—'}</span> },
            { key: 'status', header: 'Status', sortValue: (i) => i.calculatedInsightStatus ?? null, render: (i) => <Badge tone={statusTone(i.calculatedInsightStatus)}>{text(i.calculatedInsightStatus, 'Status unknown')}</Badge> },
          ]}
          renderDrawer={(insight, close) => (
            <DrawerShell title={text(insight.label, insight.apiName)} subtitle={insight.apiName} onClose={close}>
              <div>
                <SectionHeading title="Overview" />
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <OverviewField label="Status" value={text(insight.calculatedInsightStatus, 'Status unknown')} />
                  <OverviewField label="Last run" value={text(insight.lastRunStatus)} />
                  <OverviewField label="Data space" value={text(insight.dataSpace)} />
                  <OverviewField label="API name" value={insight.apiName} mono />
                </div>
              </div>
              <div>
                <SectionHeading title="Links" />
                <div className="mt-3 space-y-2 text-sm">
                  {(insight.sources ?? []).map((name) => (
                    <p key={name}><span className="text-ink-soft">Source: </span><ObjectLink inventory={inventory} name={name} kind="object" onFocusObject={onFocusObject} /></p>
                  ))}
                  <LineageLink inventory={inventory} nodeId={`insight:${insight.apiName}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                </div>
              </div>
              <div>
                <SectionHeading title="How it is calculated" />
                {(insight.fields ?? []).length > 0 ? (
                  <ul className="mt-3 space-y-2" aria-label="Insight fields">
                    {(insight.fields ?? []).map((field) => (
                      <li key={`${field.role}-${field.apiName}`} className="rounded-lg border border-line px-3.5 py-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={field.role === 'measure' ? 'brand' : 'neutral'}>{field.role === 'measure' ? 'Measure' : 'Dimension'}</Badge>
                          <span className="text-sm font-medium text-ink">{text(field.label, field.apiName)}</span>
                          <span className="mono text-xs text-ink-faint">{field.apiName}</span>
                        </div>
                        {field.formula ? <code className="mono mt-1.5 block break-words text-xs text-ink-soft">{field.formula}</code> : null}
                        {field.references.length > 0 ? (
                          <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                            {field.references.map((reference) => (
                              <FieldTraceLink key={`${reference.object}.${reference.field}`} object={reference.object} field={reference.field} label={`Trace ${reference.field}`} onNavigate={onNavigate} />
                            ))}
                          </p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-3 text-sm text-ink-soft">This org did not return field-level formulas for this insight.</p>
                )}
                {insight.expression ? (
                  <details className="mt-3">
                    <summary className="cursor-pointer text-xs font-medium text-brand">Show the SQL</summary>
                    <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg border border-line bg-surface-alt p-3 text-xs text-ink-soft">{insight.expression}</pre>
                  </details>
                ) : null}
              </div>
              <TechnicalDetails provenance={insight.provenance} />
            </DrawerShell>
          )}
          csvHeaders={['API name', 'Label', 'Data space', 'Status', 'Last run', 'Sources', 'Source endpoint']}
          csvRow={(i) => [i.apiName, i.label, i.dataSpace, i.calculatedInsightStatus, i.lastRunStatus, (i.sources ?? []).join(', '), i.provenance.sourceEndpoint]}
          csvName="calculated-insights"
          selectedKey={selectedKey}
          onSelect={(i) => onSelect(i.apiName)}
          onClose={onClose}
        />
      );
    case 'actions':
      return (
        <FamilyTab<DataAction>
          inventory={inventory}
          family="data-actions"
          label="Data Actions"
          items={inventory.dataActions ?? []}
          getKey={(a) => a.developerName}
          getLabel={(a) => text(a.label, a.developerName)}
          getIdentity={(a) => a.developerName}
          getDataSpace={(a) => a.dataSpace}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(a) => a.dataActionStatus}
          searchValues={(a) => [a.developerName, a.label, ...(a.sources ?? []).map((s) => s.objectName), ...(a.dataGraphNames ?? []), ...(a.targetNames ?? [])]}
          columns={(_onOpen) => [
            {
              key: 'action', header: 'Data Action',
              sortValue: (a) => a.label ?? a.developerName,
              render: (a) => (
                <button type="button" onClick={() => onSelect(a.developerName)} className="min-w-0 text-left">
                  <p className="break-words font-medium text-ink">{text(a.label, a.developerName)}</p>
                  <p className="mono mt-0.5 break-all text-ink-faint">{a.developerName}</p>
                </button>
              ),
            },
            { key: 'sources', header: 'Sources', sortValue: (a) => (a.sources ?? []).map((s) => s.objectName).join(', '), render: (a) => <span className="mono break-all text-sm text-ink-soft">{(a.sources ?? []).map((s) => s.objectName).filter(Boolean).join(', ') || '—'}</span> },
            { key: 'status', header: 'Status', sortValue: (a) => a.dataActionStatus ?? null, render: (a) => <Badge tone={statusTone(a.dataActionStatus)}>{text(a.dataActionStatus, 'Status unknown')}</Badge> },
          ]}
          renderDrawer={(action, close) => (
            <DrawerShell title={text(action.label, action.developerName)} subtitle={action.developerName} onClose={close}>
              <div>
                <SectionHeading title="Overview" />
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <OverviewField label="Status" value={text(action.dataActionStatus, 'Status unknown')} />
                  <OverviewField label="Description" value={text(action.description)} />
                  <OverviewField label="Data space" value={text(action.dataSpace)} />
                  <OverviewField label="Real-time" value={action.isRealTimeAction === null || action.isRealTimeAction === undefined ? 'Not provided' : action.isRealTimeAction ? 'Yes' : 'No'} />
                </div>
              </div>
              <div>
                <SectionHeading title="Links" />
                <div className="mt-3 space-y-2 text-sm">
                  {(action.sources ?? []).map((source, index) => (
                    <p key={`${source.objectName}-${index}`}><span className="text-ink-soft">Source: </span><ObjectLink inventory={inventory} name={source.objectName} kind="object" onFocusObject={onFocusObject} /></p>
                  ))}
                  {(action.dataGraphNames ?? []).map((name) => (
                    <p key={name}><span className="text-ink-soft">Data graph: </span><ObjectLink inventory={inventory} name={name} kind="graph" onFocusObject={onFocusObject} /></p>
                  ))}
                  {(action.targetNames ?? []).map((name) => (
                    <p key={name}><span className="text-ink-soft">Target: </span><ObjectLink inventory={inventory} name={name} kind="actiontarget" onFocusObject={onFocusObject} /></p>
                  ))}
                  <LineageLink inventory={inventory} nodeId={`dataaction:${action.developerName}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                </div>
              </div>
              <TechnicalDetails provenance={action.provenance} />
            </DrawerShell>
          )}
          csvHeaders={['Developer name', 'Label', 'Data space', 'Status', 'Sources', 'Data graphs', 'Targets', 'Source endpoint']}
          csvRow={(a) => [a.developerName, a.label, a.dataSpace, a.dataActionStatus, (a.sources ?? []).map((s) => s.objectName).filter(Boolean).join(', '), (a.dataGraphNames ?? []).join(', '), (a.targetNames ?? []).join(', '), a.provenance.sourceEndpoint]}
          csvName="data-actions"
          selectedKey={selectedKey}
          onSelect={(a) => onSelect(a.developerName)}
          onClose={onClose}
        />
      );
    case 'action-targets': {
      return (
        <FamilyTab<DataActionTarget>
          inventory={inventory}
          family="data-action-targets"
          label="Data Action Targets"
          items={inventory.dataActionTargets ?? []}
          getKey={(t) => t.apiName}
          getLabel={(t) => text(t.label, t.apiName)}
          getIdentity={(t) => t.apiName}
          getDataSpace={() => null}
          getDataSpaces={(t) => targetSpaces.get(t.apiName.trim().toLowerCase()) ?? []}
          dataSpaceValue={dataSpaceValue}
          onDataSpaceChange={onDataSpaceChange}
          getStatus={(t) => t.status}
          searchValues={(t) => [t.apiName, t.label, t.type]}
          columns={(_onOpen) => [
            {
              key: 'target', header: 'Data Action Target',
              sortValue: (t) => t.label ?? t.apiName,
              render: (t) => (
                <button type="button" onClick={() => onSelect(t.apiName)} className="min-w-0 text-left">
                  <p className="break-words font-medium text-ink">{text(t.label, t.apiName)}</p>
                  <p className="mono mt-0.5 break-all text-ink-faint">{t.apiName}</p>
                </button>
              ),
            },
            { key: 'type', header: 'Type', sortValue: (t) => t.type ?? null, render: (t) => <span className="text-sm text-ink-soft">{text(t.type)}</span> },
            { key: 'status', header: 'Status', sortValue: (t) => t.status ?? null, render: (t) => <Badge tone={statusTone(t.status)}>{text(t.status, 'Status unknown')}</Badge> },
          ]}
          renderDrawer={(target, close) => {
            const spaces = targetSpaces.get(target.apiName.trim().toLowerCase()) ?? [];
            return (
            <DrawerShell title={text(target.label, target.apiName)} subtitle={target.apiName} onClose={close}>
              <div>
                <SectionHeading title="Overview" />
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <OverviewField label="Status" value={text(target.status, 'Status unknown')} />
                  <OverviewField label="Type" value={text(target.type)} />
                  <OverviewField label="Data space" value={spaces.join(', ') || 'Not recorded'} hint="Derived from the data actions that use this target" />
                  <OverviewField label="API name" value={target.apiName} mono />
                </div>
                <p className="mt-3 text-xs text-ink-faint">
                  DCAT stores only the name, type, and status for this target. Endpoint settings are never read into inventory.
                </p>
              </div>
              <div>
                <SectionHeading title="Links" />
                <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                  <LineageLink inventory={inventory} nodeId={`actiontarget:${target.apiName}`} label="Open in Lineage" onFocusObject={onFocusObject} />
                </div>
              </div>
              <TechnicalDetails provenance={target.provenance} />
            </DrawerShell>
            );
          }}
          csvHeaders={['API name', 'Label', 'Data spaces', 'Type', 'Status', 'Source endpoint']}
          csvRow={(t) => [t.apiName, t.label, (targetSpaces.get(t.apiName.trim().toLowerCase()) ?? []).join(', '), t.type, t.status, t.provenance.sourceEndpoint]}
          csvName="data-action-targets"
          selectedKey={selectedKey}
          onSelect={(t) => onSelect(t.apiName)}
          onClose={onClose}
        />
      );
    }
  }
}
