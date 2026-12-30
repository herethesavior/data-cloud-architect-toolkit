import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import {
  analyzeImpact,
  buildImpactTargets,
  buildLineageGraph,
  downloadTextFile,
  exportImpactCsv,
  exportImpactJson,
  exportImpactMarkdown,
  exportImpactText,
  IMPACT_CONFIDENCE_LABELS,
  IMPACT_GROUP_LABELS,
  impactIncompleteFamilies,
  impactReviewChecklist,
  impactSnapshotComplete,
  impactSnapshotSettled,
  resolveImpactTarget,
} from '@dcat/exporters';
import type {
  ImpactAnalysis,
  ImpactDirection,
  ImpactDepth,
  ImpactGroup,
  ImpactItem,
  ImpactSort,
  ImpactTarget,
  ImpactTargetKind,
  LineageConfidence,
} from '@dcat/exporters';
import { cardinalityLabel } from '@dcat/core';
import type { InventorySnapshot } from '@dcat/core';
import { EmptyState } from '../components/DataStates.tsx';
import { ExportMenu } from '../components/ExportMenu.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { Icon } from '../components/Icon.tsx';
import { ImpactMix } from '../components/ImpactMix.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, CopyButton, PaginatedList, Panel, SearchField, SectionHeading } from '../components/ui/index.ts';
import type { BadgeTone } from '../components/ui/index.ts';
import { focusForImpactItem, focusHref, lineageFocusForImpactItem } from '../lib/focusLink.ts';
import { canonicalDataSpace, loadDataSpacePreference, useDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';
import { PAGE_TITLES, pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';

const ALL_CONFIDENCES: LineageConfidence[] = ['source', 'derived', 'missing'];
const GROUP_ORDER: ImpactGroup[] = [
  'mappings', 'transforms', 'streams', 'objects', 'relationships', 'insights',
  'audiences', 'profiles', 'actions', 'gaps',
];
const SORT_OPTIONS: { value: ImpactSort; label: string }[] = [
  { value: 'group', label: 'Review group' },
  { value: 'hop', label: 'Nearest first' },
  { value: 'label', label: 'Name A–Z' },
  { value: 'confidence', label: 'Grounding' },
];
const MAX_HOP_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'All paths (unbounded)' },
  { value: '2', label: 'Up to 2 hops' },
  { value: '3', label: 'Up to 3 hops' },
  { value: '5', label: 'Up to 5 hops' },
  { value: '10', label: 'Up to 10 hops' },
];

interface ImpactParams {
  target: string | null;
  direction: ImpactDirection;
  depth: ImpactDepth;
  maxHops: number | null;
  confidences: LineageConfidence[];
  groups: ImpactGroup[];
  exactOnly: boolean;
  dataSpace: string | null;
  sort: ImpactSort;
  query: string;
}

function readListParam<T extends string>(value: string | null, allowed: readonly T[]): T[] {
  if (value === null) return [...allowed];
  const wanted = new Set(value.split(',').map((token) => token.trim()));
  const parsed = allowed.filter((entry) => wanted.has(entry));
  return parsed.length > 0 ? parsed : [...allowed];
}

/**
 * Absent means unbounded. A present-but-invalid value clamps to the safest
 * bound (1 hop) instead of silently becoming unbounded; mount coercion
 * then rewrites the URL to the clamped canonical value.
 */
function readMaxHops(value: string | null): number | null {
  if (value === null) return null;
  if (!/^-?\d+(\.\d+)?$/.test(value)) return 1;
  return Math.min(50, Math.max(1, Math.floor(Number.parseFloat(value))));
}

function readSort(value: string | null): ImpactSort {
  const options: ImpactSort[] = ['group', 'hop', 'label', 'confidence'];
  return value !== null && (options as string[]).includes(value) ? (value as ImpactSort) : 'group';
}

function readImpactParams(): ImpactParams {
  const params = new URLSearchParams(window.location.search);
  const depth = readDepth(params.get('depth'));
  return {
    target: params.get('target'),
    direction: readDirection(params.get('direction')),
    depth,
    // A hop cap is meaningless for direct depth; drop it so it cannot
    // linger invisibly in state and reactivate later.
    maxHops: depth === 'direct' ? null : readMaxHops(params.get('hops')),
    confidences: readListParam(params.get('conf'), ALL_CONFIDENCES),
    groups: readListParam(params.get('groups'), GROUP_ORDER),
    exactOnly: params.get('exact') === '1',
    dataSpace: params.get('space')?.trim() || null,
    sort: readSort(params.get('sort')),
    query: params.get('q') ?? '',
  };
}

/** Canonical query value for a param, or null when it is the default (omitted). */
function canonicalParamValue(key: string, params: ImpactParams): string | null {
  switch (key) {
    case 'direction': return params.direction;
    case 'depth': return params.depth;
    case 'hops': return params.depth === 'direct' || params.maxHops === null ? null : String(params.maxHops);
    case 'conf': return params.confidences.length === ALL_CONFIDENCES.length ? null : params.confidences.join(',');
    case 'groups': return params.groups.length === GROUP_ORDER.length ? null : params.groups.join(',');
    case 'exact': return params.exactOnly ? '1' : null;
    case 'space': return params.dataSpace;
    case 'sort': return params.sort === 'group' ? null : params.sort;
    case 'q': return params.query ? params.query : null;
    default: return null;
  }
}

const PARAM_KEYS = ['direction', 'depth', 'hops', 'conf', 'groups', 'exact', 'space', 'sort', 'q'] as const;

function writeImpactParams(patch: Partial<ImpactParams>, mode: 'push' | 'replace' = 'push') {
  const url = new URL(window.location.href);
  url.pathname = pagePath('change-impact');
  url.hash = '';
  if (patch.target !== undefined) {
    if (patch.target) url.searchParams.set('target', patch.target);
    else url.searchParams.delete('target');
  }
  const merged: ImpactParams = { ...readImpactParams(), ...patch };
  for (const key of Object.keys(patch) as (keyof ImpactParams)[]) {
    if (key === 'target') continue;
    const urlKey = { maxHops: 'hops', confidences: 'conf', exactOnly: 'exact', dataSpace: 'space', query: 'q' }[key as string] ?? key;
    const canonical = canonicalParamValue(urlKey, merged);
    if (canonical === null) url.searchParams.delete(urlKey);
    else url.searchParams.set(urlKey, canonical);
  }
  const next = `${url.pathname}${url.search}`;
  const current = `${window.location.pathname}${window.location.search}`;
  if (next === current) return;
  if (mode === 'replace') window.history.replaceState(null, '', next);
  else window.history.pushState(null, '', next);
}

interface ChangeImpactAnalyzerProps {
  context: WorkspaceContext | null;
  onNavigate: (page: Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}

const directionOptions: { value: ImpactDirection; label: string }[] = [
  { value: 'downstream', label: 'Downstream' },
  { value: 'upstream', label: 'Upstream' },
  { value: 'both', label: 'Both directions' },
];

const depthOptions: { value: ImpactDepth; label: string }[] = [
  { value: 'direct', label: '1 hop' },
  { value: 'all', label: 'All paths' },
];

function confidenceTone(confidence: ImpactItem['confidence']): BadgeTone {
  if (confidence === 'source') return 'success';
  if (confidence === 'derived') return 'warning';
  return 'danger';
}

function certaintyLabel(item: ImpactItem): string | null {
  if (item.certainty) return item.certainty === 'confirmed' ? 'Confirmed' : 'Inferred';
  if (item.confidence === 'derived') return 'Derived by DCAT';
  if (item.confidence === 'missing') return 'Missing reference';
  if (item.confidence === 'source') return 'Named in metadata';
  return null;
}

function targetKindLabel(target: ImpactTarget): string {
  if (target.kind === 'field') return 'Field';
  if (target.kind === 'relationship') return 'Relationship';
  return target.objectKind === 'dmo' ? 'DMO' : 'DLO';
}

function targetUrl(params: ImpactParams): string {
  // Built from scratch with only known params: inheriting the current
  // query string would leak unrelated params into copied share links.
  const search = new URLSearchParams();
  if (params.target) search.set('target', params.target);
  for (const key of PARAM_KEYS) {
    const canonical = canonicalParamValue(key, params);
    if (canonical !== null) search.set(key, canonical);
  }
  return `${pagePath('change-impact')}?${search.toString()}`;
}

function readDirection(value: string | null): ImpactDirection {
  return value === 'upstream' || value === 'both' ? value : 'downstream';
}

function readDepth(value: string | null): ImpactDepth {
  return value === 'all' ? 'all' : 'direct';
}

function groupItems(items: ImpactItem[]): { group: ImpactItem['group']; label: string; items: ImpactItem[] }[] {
  return GROUP_ORDER
    .map((group) => ({ group, label: IMPACT_GROUP_LABELS[group], items: items.filter((item) => item.group === group) }))
    .filter((entry) => entry.items.length > 0);
}

function slugForFilename(value: string, fallback = 'target'): string {
  const slug = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return slug || fallback;
}

function ResultCard({
  item,
  onNavigate,
  onFocusObject,
}: {
  item: ImpactItem;
  onNavigate: (page: Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const certainty = certaintyLabel(item);
  const explorerPage = item.explorer === 'dictionary' ? 'dictionary' : (item.explorer as Page);
  const explorerFocus = focusForImpactItem(item);
  const lineageFocus = lineageFocusForImpactItem(item);
  const openFocus = (
    event: MouseEvent<HTMLAnchorElement>,
    page: Page,
    focus: FocusObject | null,
  ) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (focus && onFocusObject) onFocusObject(focus);
    else onNavigate(page);
  };
  return (
    <li className="rounded-lg border border-line bg-surface-alt p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium text-ink">{item.label}</p>
          <p className="mt-0.5 text-xs text-ink-soft">{item.subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={confidenceTone(item.confidence)} dot>{IMPACT_CONFIDENCE_LABELS[item.confidence]}</Badge>
          {certainty && certainty !== IMPACT_CONFIDENCE_LABELS[item.confidence] ? (
            <Badge tone="neutral">{certainty}</Badge>
          ) : null}
          <Badge tone="neutral">{item.direction === 'downstream' ? 'Downstream' : 'Upstream'}</Badge>
          <Badge tone="neutral">
            {item.hop === 0 ? 'At target' : item.hop === 1 ? 'Direct' : `${item.hop} hops`}
          </Badge>
        </div>
      </div>
      {/* Walked items show the chain as numbered steps below; the prose
          chain would only repeat it. Gap items have no steps and keep why. */}
      {item.steps.length === 0 ? (
        <p className="mt-2 text-xs text-ink-soft">{item.why}</p>
      ) : null}
      {item.kind === 'relationship' && item.cardinality ? (
        <p className="mt-1 text-xs text-ink-soft">
          Cardinality:{' '}
          <span className="font-semibold">
            {item.cardinality.canonical ? item.cardinality.canonical : cardinalityLabel(item.cardinality)}
          </span>
        </p>
      ) : null}
      {item.steps.length > 0 ? (
        <ol className="mt-2 space-y-1 border-l-2 border-line pl-3">
          {item.steps.map((step) => (
            <li key={step.id} className="text-xs text-ink-soft">
              <span className="font-medium text-ink">{step.label}</span>
              {step.objectLevelOnly ? <span> · Object-level link; field continuity not recorded past this point.</span> : null}
            </li>
          ))}
        </ol>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-3">
        {item.explorer !== 'lineage' && (explorerFocus || item.explorer === 'dictionary') ? (
          <a
            href={explorerFocus ? focusHref(explorerPage, explorerFocus) : pagePath(explorerPage)}
            onClick={(event) => openFocus(event, explorerPage, explorerFocus)}
            className="text-xs font-semibold text-brand underline underline-offset-2"
          >
            Open in {PAGE_TITLES[explorerPage]}
          </a>
        ) : null}
        {lineageFocus ? (
          <a
            href={focusHref('lineage', lineageFocus)}
            onClick={(event) => openFocus(event, 'lineage', lineageFocus)}
            className="text-xs font-semibold text-brand underline underline-offset-2"
          >
            Open in Data Lineage Explorer
          </a>
        ) : null}
      </div>
    </li>
  );
}

function AnalyzerView({
  context,
  inventory,
  freshness,
  onNavigate,
  onFocusObject,
}: {
  context: WorkspaceContext | null;
  inventory: InventorySnapshot;
  freshness: ReactNode;
  onNavigate: (page: Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const [storedSpace, setStoredSpace] = useDataSpacePreference(context);
  // The URL space param wins when present (shared links stay exact); with
  // none, the shared per-workspace choice seeds this filter, and the mount
  // effect below writes it back so the shareable link matches the screen.
  const [params, setParams] = useState<ImpactParams>(() => {
    const parsed = readImpactParams();
    if (parsed.dataSpace || !context) return parsed;
    const stored = loadDataSpacePreference(context.contextId);
    return stored ? { ...parsed, dataSpace: stored } : parsed;
  });
  const [search, setSearch] = useState('');
  const [targetKind, setTargetKind] = useState<ImpactTargetKind | 'all'>('all');
  const [exportMessage, setExportMessage] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<ImpactGroup>>(new Set());
  const targets = useMemo(() => buildImpactTargets(inventory), [inventory]);
  const {
    target: selectedId, direction, depth, maxHops, confidences, groups: groupFilter,
    exactOnly, dataSpace, sort, query: resultQuery,
  } = params;
  const selected = useMemo(() => resolveImpactTarget(inventory, selectedId), [inventory, selectedId]);

  useEffect(() => {
    const sync = () => {
      setParams(readImpactParams());
      setExportMessage('');
    };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  // A shared link with mistyped values is coerced for display; rewrite those
  // values in place so the address bar matches what is on screen (and the
  // page's own shareable link) instead of keeping the bogus values. Missing
  // params stay missing, and defaults stay omitted.
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search);
    const patch: Partial<ImpactParams> = {};
    // A space seeded from the shared preference is not in the URL yet;
    // write it back so the copied link reopens the same filtered review.
    if (params.dataSpace && !raw.has('space')) patch.dataSpace = params.dataSpace;
    for (const key of PARAM_KEYS) {
      const rawValues = raw.getAll(key);
      if (rawValues.length === 0) continue;
      // Duplicated params collapse to the single canonical value as well.
      if (rawValues.length === 1 && rawValues[0] === canonicalParamValue(key, params)) continue;
      switch (key) {
        case 'direction': patch.direction = params.direction; break;
        case 'depth': patch.depth = params.depth; break;
        case 'hops': patch.maxHops = params.maxHops; break;
        case 'conf': patch.confidences = params.confidences; break;
        case 'groups': patch.groups = params.groups; break;
        case 'exact': patch.exactOnly = params.exactOnly; break;
        case 'space': patch.dataSpace = params.dataSpace; break;
        case 'sort': patch.sort = params.sort; break;
        case 'q': patch.query = params.query; break;
      }
    }
    if (Object.keys(patch).length > 0) writeImpactParams(patch, 'replace');
    // Run once on mount; the coerced values are already in state.
  }, []);

  const kindCounts = useMemo(() => {
    const counts: Record<ImpactTargetKind, number> = { object: 0, field: 0, relationship: 0 };
    for (const target of targets) counts[target.kind] += 1;
    return counts;
  }, [targets]);

  const filteredTargets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return targets.filter((target) => {
      if (targetKind !== 'all' && target.kind !== targetKind) return false;
      if (!q) return true;
      return [target.label, target.anchorLabel, target.subtitle, target.apiName]
        .some((value) => value.toLowerCase().includes(q));
    });
  }, [targets, search, targetKind]);

  useEffect(() => {
    if (!selectedId || selected) return;
    // A progressive snapshot may simply not have delivered the target yet;
    // only drop the id once loading has settled. A permanently failed
    // family counts as settled here (unlike completeness), so a stale id
    // is not kept alive forever waiting for rows that will never arrive.
    if (!impactSnapshotSettled(inventory)) return;
    // Drop a stale target id so the page does not claim impact for an object that is no longer in the snapshot.
    writeImpactParams({ target: null }, 'replace');
    setParams(readImpactParams());
  }, [selectedId, selected, inventory]);

  const baseGraph = useMemo(() => buildLineageGraph(inventory), [inventory]);
  // The lineage graph already dedupes spaces case-insensitively across
  // inventory spaces and every node's space — reuse that list verbatim.
  // The stored/URL casing may differ, so resolve to the canonical option
  // (matching itself is case-insensitive either way).
  const dataSpaceOptions = useMemo(() => baseGraph.dataSpaces, [baseGraph]);
  const activeDataSpace = canonicalDataSpace(dataSpaceOptions, dataSpace) ?? dataSpace;

  // Typing in the results search updates the URL/input urgently; the
  // analysis itself catches up as a deferred transition.
  const deferredResultQuery = useDeferredValue(resultQuery);
  const analysis: ImpactAnalysis | null = useMemo(() => {
    if (!selected) return null;
    return analyzeImpact(inventory, selected, {
      direction,
      depth,
      maxHops,
      confidences,
      groups: groupFilter,
      exactFieldOnly: exactOnly,
      dataSpace: activeDataSpace,
      sort,
      query: deferredResultQuery,
      graph: baseGraph,
    });
  }, [inventory, selected, direction, depth, maxHops, confidences, groupFilter, exactOnly, activeDataSpace, sort, deferredResultQuery, baseGraph]);

  // Chip counts come from the same analysis's pre-filter scope counts, so
  // toggling a group or grounding off does not zero its own chip and make
  // it impossible to toggle back on — without a second traversal.
  const scopeCounts = analysis?.summary.scope ?? null;
  const checklistLines = useMemo(
    () => (analysis ? impactReviewChecklist(analysis) : []),
    [analysis],
  );
  const copySummaryText = useMemo(
    () => (analysis ? exportImpactText(analysis) : ''),
    [analysis],
  );

  useEffect(() => {
    setCollapsedGroups(new Set());
  }, [selected?.id]);

  // Exact-only is a field-target filter; clear it rather than letting it
  // linger invisibly in the URL for object/relationship targets.
  useEffect(() => {
    if (selected && selected.kind !== 'field' && exactOnly) {
      writeImpactParams({ exactOnly: false }, 'replace');
      setParams((current) => ({ ...current, exactOnly: false }));
    }
  }, [selected, exactOnly]);

  const updateParams = (patch: Partial<ImpactParams>, mode: 'push' | 'replace' = 'push') => {
    setExportMessage('');
    // The Data Space select is an editor of the shared choice, like every
    // other explorer's filter — changing or clearing it here updates it there.
    if (patch.dataSpace !== undefined) setStoredSpace(patch.dataSpace);
    const effective = patch.depth === 'direct' && patch.maxHops === undefined
      ? { ...patch, maxHops: null }
      : patch;
    writeImpactParams(effective, mode);
    setParams((current) => ({ ...current, ...effective }));
  };

  const toggleInList = <T extends string>(list: T[], value: T): T[] => {
    if (list.includes(value)) {
      // Keep at least one active so the view never collapses to an
      // unrepresentable empty selection.
      return list.length > 1 ? list.filter((entry) => entry !== value) : list;
    }
    return [...list, value];
  };

  // Filter-state derivations read the deferred query (the one the analysis
  // actually used) so counts, the empty-state branch, and exports can
  // never disagree with each other mid-typing; while the deferred value
  // lags the input, export/copy actions are disabled instead of acting on
  // the previous query.
  const searchPending = deferredResultQuery !== resultQuery;
  const hasActiveFilters = Boolean(
    confidences.length < ALL_CONFIDENCES.length
    || groupFilter.length < GROUP_ORDER.length
    || (exactOnly && selected?.kind === 'field')
    || dataSpace
    || maxHops !== null
    || deferredResultQuery.trim(),
  );

  const hiddenGroupLabels = analysis
    ? GROUP_ORDER
      .filter((group) => (scopeCounts?.byGroup[group] ?? 0) === 0 && !groupFilter.includes(group))
      .map((group) => IMPACT_GROUP_LABELS[group])
    : [];

  const clearFilters = () => {
    updateParams({
      confidences: [...ALL_CONFIDENCES],
      groups: [...GROUP_ORDER],
      exactOnly: false,
      dataSpace: null,
      maxHops: null,
      query: '',
    });
  };

  const incompleteFamilies = useMemo(() => impactIncompleteFamilies(inventory), [inventory]);
  const groups = analysis ? groupItems(analysis.items) : [];
  const complete = impactSnapshotComplete(inventory);

  const download = (
    format: string,
    contents: string,
    extension: string,
    mimeType: string,
  ) => {
    if (!selected) return;
    const stem = `dcat-impact-${slugForFilename(selected.anchorLabel)}-${slugForFilename(inventory.org.alias, 'org')}`
      .slice(0, 140);
    downloadTextFile(`${stem}.${extension}`, contents, mimeType);
    setExportMessage(`${format} export downloaded.`);
  };

  const exportItems: ExportMenuItem[] = analysis ? [
    {
      id: 'markdown',
      label: 'Markdown report',
      description: `Review checklist and ${analysis.totalCount} visible items`,
      icon: 'book',
      onSelect: () => download('Markdown', exportImpactMarkdown(analysis), 'md', 'text/markdown'),
    },
    {
      id: 'csv',
      label: 'CSV',
      description: `${analysis.totalCount} visible items`,
      icon: 'download',
      onSelect: () => download('CSV', exportImpactCsv(analysis), 'csv', 'text/csv'),
    },
    {
      id: 'json',
      label: 'JSON',
      description: 'Structured analysis with evidence chains',
      icon: 'layers',
      onSelect: () => download('JSON', exportImpactJson(analysis), 'json', 'application/json'),
    },
    {
      id: 'text',
      label: 'Plain text',
      description: 'Paste into a change ticket or PR',
      icon: 'copy',
      onSelect: () => download('Plain text', exportImpactText(analysis), 'txt', 'text/plain'),
    },
  ] : [];

  const targetEmptyMessage = (() => {
    const running = inventory.progress?.state === 'running';
    const kindText = targetKind === 'all' ? null : targetKind === 'object' ? 'Object' : targetKind === 'field' ? 'Field' : 'Relationship';
    if (running) {
      if (search) return `No targets match “${search}” yet — inventory is still loading.`;
      return kindText
        ? `No ${kindText.toLowerCase()} targets are available yet — inventory is still loading.`
        : 'No targets are available yet — inventory is still loading.';
    }
    if (search) return `No targets match “${search}”.`;
    if (kindText) return `No ${kindText.toLowerCase()} targets are available in this snapshot.`;
    return 'No targets are available in this snapshot.';
  })();

  return (
    <>
      <ExportNotice mode={inventory.mode} />
      <PageIntro
        title="Change Impact Analyzer"
        description="Select a Data Lake Object (DLO), Data Model Object (DMO), field, or relationship and see its upstream and downstream dependencies. Results are grounded in the current snapshot: direct and all-path counts are separate, inferred links stay labelled, and missing references appear as gaps. Filter by grounding, group, data space, and hop depth, then export a review report."
        actions={(
          <>
            {freshness}
            <ExportMenu items={exportItems} disabled={!analysis || searchPending} />
          </>
        )}
        meta={selected && analysis ? (
          <>
            <Badge tone="brand">{analysis.totalCount} reviewed</Badge>
            <Badge tone="neutral">{analysis.directCount} direct</Badge>
            <Badge tone={analysis.exactFieldMatchCount > 0 ? 'success' : 'neutral'}>
              {analysis.exactFieldMatchCount} exact field link{analysis.exactFieldMatchCount === 1 ? '' : 's'}
            </Badge>
          </>
        ) : (
          <Badge tone="neutral">
            {targets.length} selectable targets{complete ? '' : ' so far'}
          </Badge>
        )}
      />

      {exportMessage ? <p className="mb-4 text-xs text-ink-soft" role="status">{exportMessage}</p> : null}

      {!complete ? (
        <Panel className="mb-4 border-warning/25 bg-warning-soft">
          <p className="text-sm text-ink-soft">
            <strong className="text-ink">Partial snapshot.</strong> One or more metadata families this analysis depends on are unavailable or incomplete. Review the gaps and discovery status before treating the result as exhaustive.
            {incompleteFamilies.length > 0 ? (
              <> Unavailable or still loading: <span className="mono">{incompleteFamilies.join(', ')}</span>.</>
            ) : null}
          </p>
        </Panel>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[minmax(280px,360px)_minmax(0,1fr)]">
        <Panel className="flex max-h-[calc(100vh-7rem)] flex-col gap-3 xl:sticky xl:top-24 xl:self-start">
          <SectionHeading title="Choose a target" description="Pick an object, field, or relationship from the current snapshot." />
          <SearchField
            value={search}
            onChange={setSearch}
            label="Search impact targets"
            placeholder="Search objects, fields, relationships"
          />
          <div className="flex flex-wrap gap-2" role="group" aria-label="Target kind">
            {([
              { value: 'all' as const, label: 'All kinds', count: targets.length },
              { value: 'object' as const, label: 'Objects', count: kindCounts.object },
              { value: 'field' as const, label: 'Fields', count: kindCounts.field },
              { value: 'relationship' as const, label: 'Relationships', count: kindCounts.relationship },
            ]).map((option) => (
              <button
                key={option.value}
                type="button"
                className={`btn-quiet px-2.5 text-xs ${targetKind === option.value ? 'text-brand' : ''}`}
                aria-pressed={targetKind === option.value}
                onClick={() => setTargetKind(option.value)}
              >
                {option.label} ({option.count})
              </button>
            ))}
          </div>
          <p className="label-xs">Analysis scope</p>
          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-line bg-surface p-1" role="group" aria-label="Impact direction">
            {directionOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={direction === option.value}
                onClick={() => updateParams({ direction: option.value })}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${direction === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'}`}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-line bg-surface p-1" role="group" aria-label="Impact depth">
            {depthOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={depth === option.value}
                onClick={() => updateParams({ depth: option.value })}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${depth === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'}`}
              >
                {option.label}
              </button>
            ))}
          </div>
          {depth === 'all' ? (
            <div className="flex min-w-0 items-center gap-2">
              <label htmlFor="impact-max-hops" className="whitespace-nowrap text-xs font-medium text-ink-soft">Path length</label>
              <select
                id="impact-max-hops"
                className="input h-9 min-w-0 flex-1 py-0 text-xs"
                value={maxHops === null ? '' : String(maxHops)}
                onChange={(event) => updateParams({ maxHops: event.target.value ? Number.parseInt(event.target.value, 10) : null })}
              >
                {MAX_HOP_OPTIONS.map((option) => (
                  <option key={option.label} value={option.value}>{option.label}</option>
                ))}
                {maxHops !== null && !MAX_HOP_OPTIONS.some((option) => option.value === String(maxHops)) ? (
                  <option value={String(maxHops)}>Up to {maxHops} hop{maxHops === 1 ? '' : 's'}</option>
                ) : null}
              </select>
            </div>
          ) : null}
          {dataSpaceOptions.length > 0 || activeDataSpace ? (
            <div className="flex min-w-0 items-center gap-2">
              <label htmlFor="impact-data-space" className="whitespace-nowrap text-xs font-medium text-ink-soft">Data Space</label>
              <select
                id="impact-data-space"
                className="input h-9 min-w-0 flex-1 py-0 text-xs"
                value={activeDataSpace ?? ''}
                onChange={(event) => updateParams({ dataSpace: event.target.value || null })}
              >
                <option value="">All data spaces</option>
                {dataSpaceOptions.map((space) => <option key={space} value={space}>{space}</option>)}
                {activeDataSpace && !dataSpaceOptions.includes(activeDataSpace) ? (
                  <option value={activeDataSpace}>{activeDataSpace}</option>
                ) : null}
              </select>
            </div>
          ) : null}
          <PaginatedList
            items={filteredTargets}
            pageSize={25}
            getKey={(target) => target.id}
            container={(children) => (
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" aria-label="Impact targets">
                {children}
              </div>
            )}
            emptyMessage={targetEmptyMessage}
            render={(target) => (
              <button
                type="button"
                onClick={() => updateParams({ target: target.id })}
                className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  selected?.id === target.id ? 'border-brand bg-brand-soft' : 'border-line bg-surface-alt hover:border-brand'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-ink">{target.label}</span>
                  <Badge tone="neutral">{targetKindLabel(target)}</Badge>
                </div>
                <p className="mono mt-1 truncate text-xs text-ink-faint">{target.anchorLabel}</p>
                <p className="mt-1 text-xs text-ink-soft">{target.subtitle}</p>
              </button>
            )}
          />
        </Panel>

        <div className="space-y-4">
          {!selected ? (
            <Panel>
              <SectionHeading title="Review impact before you change it" description="Choose a target to see what DCAT can identify from the current snapshot." />
              <p className="text-sm text-ink-soft">
                Ask: <span className="font-medium text-ink">“What could be affected if I change this field?”</span> DCAT could identify related mappings, transforms, and downstream objects that need review. It will not infer field mappings from names or types, and it will keep gaps visible.
              </p>
            </Panel>
          ) : analysis ? (
            <>
              <Panel>
                <SectionHeading title={selected.label} description={selected.anchorLabel} />
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="brand">{targetKindLabel(selected)}</Badge>
                  <Badge tone="neutral">{directionOptions.find((option) => option.value === direction)?.label}</Badge>
                  <Badge tone="neutral">
                    {depth === 'direct' ? '1 hop' : analysis.maxHops === null ? 'All paths' : `Up to ${analysis.maxHops} hop${analysis.maxHops === 1 ? '' : 's'}`}
                  </Badge>
                  {selected.dataSpace ? <Badge tone="neutral">{selected.dataSpace}</Badge> : null}
                  {!analysis.snapshotComplete ? <Badge tone="warning">Partial snapshot</Badge> : null}
                </div>
                <dl className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div className="rounded-lg border border-line bg-surface-alt px-3 py-2">
                    <dt className="text-xs text-ink-soft">Direct dependencies</dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-ink">{analysis.directCount}</dd>
                  </div>
                  <div className="rounded-lg border border-line bg-surface-alt px-3 py-2">
                    <dt className="text-xs text-ink-soft">{depth === 'direct' ? 'Items reviewed' : maxHops !== null ? 'Paths within hop cap' : 'All reviewed paths'}</dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-ink">{analysis.totalCount}</dd>
                  </div>
                  <div className="rounded-lg border border-line bg-surface-alt px-3 py-2">
                    <dt className="text-xs text-ink-soft">Downstream / Upstream</dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-ink">{analysis.downstreamCount} / {analysis.upstreamCount}</dd>
                  </div>
                  <div className="rounded-lg border border-line bg-surface-alt px-3 py-2">
                    <dt className="text-xs text-ink-soft">Exact field links</dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-ink">{analysis.exactFieldMatchCount}</dd>
                  </div>
                  <div className="rounded-lg border border-line bg-surface-alt px-3 py-2">
                    <dt className="text-xs text-ink-soft">Missing links</dt>
                    <dd className={`mt-1 flex items-center gap-1.5 text-lg font-semibold tabular-nums ${analysis.summary.gapCount > 0 ? 'text-danger' : 'text-ink'}`}>
                      {/* A number in red is not enough on its own: the icon and the words carry it too. */}
                      {analysis.summary.gapCount > 0 ? <Icon name="warning" size={16} /> : null}
                      {analysis.summary.gapCount}
                      {analysis.summary.gapCount > 0 ? <span className="sr-only"> need attention</span> : null}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-line bg-surface-alt px-3 py-2">
                    <dt className="text-xs text-ink-soft">Longest path</dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-ink">
                      {analysis.summary.maxHop === 0 ? '—' : `${analysis.summary.maxHop} hop${analysis.summary.maxHop === 1 ? '' : 's'}`}
                    </dd>
                  </div>
                </dl>
                <p className="mt-3 text-xs text-ink-soft">
                  Grounding in view: {ALL_CONFIDENCES.map((confidence) => (
                    <span key={confidence} className="mr-3">
                      {IMPACT_CONFIDENCE_LABELS[confidence]}: <span className="font-semibold tabular-nums text-ink">{analysis.summary.byConfidence[confidence]}</span>
                    </span>
                  ))}
                </p>
                <ImpactMix counts={analysis.summary.byGroup} order={GROUP_ORDER} />
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <p className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-ink-soft">
                    <span className="shrink-0">Shareable link:</span>
                    <span className="mono min-w-0 flex-1 truncate" title={targetUrl(params)}>{targetUrl(params)}</span>
                  </p>
                  <CopyButton value={`${window.location.origin}${targetUrl(params)}`} label="Copy link" disabled={searchPending} />
                  <CopyButton value={copySummaryText} label="Copy summary" disabled={searchPending} />
                </div>
              </Panel>

              <Panel>
                <SectionHeading title="Before you change" description="Derived from the items currently in view." />
                <ul className="space-y-1.5">
                  {checklistLines.map((line, index) => (
                    <li key={`${index}:${line}`} className="flex gap-2 text-sm text-ink-soft">
                      <span aria-hidden="true" className="mt-0.5 text-brand">•</span>
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </Panel>

              <Panel id="impact-filters" tabIndex={-1} aria-busy={searchPending || undefined} className="space-y-3">
                <span id="impact-chip-hint" className="sr-only">At least one must remain selected.</span>
                <SectionHeading
                  title="Filter and order results"
                  description={`${analysis.totalCount} item${analysis.totalCount === 1 ? '' : 's'} in view — exports use this same view.`}
                  action={(
                    <button
                      type="button"
                      className="btn-quiet px-2.5 text-xs disabled:opacity-40"
                      disabled={!hasActiveFilters}
                      onClick={() => {
                        clearFilters();
                        document.getElementById('impact-filters')?.focus();
                      }}
                    >
                      Clear filters
                    </button>
                  )}
                />
                <div className="flex flex-wrap items-end gap-2">
                  <SearchField
                    value={resultQuery}
                    onChange={(value) => updateParams({ query: value }, 'replace')}
                    label="Search impact results"
                    placeholder="Search label, evidence, data space"
                    className="flex-[1_1_14rem]"
                  />
                  <div className="min-w-0 flex-[1_1_9rem] sm:max-w-40">
                    <label htmlFor="impact-sort" className="label-xs mb-1 block">Order</label>
                    <select
                      id="impact-sort"
                      className="input h-9 w-full py-0 text-xs"
                      value={sort}
                      onChange={(event) => updateParams({ sort: event.target.value as ImpactSort })}
                    >
                      {SORT_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by grounding">
                  <span className="text-xs font-medium text-ink-soft">Grounding</span>
                  {ALL_CONFIDENCES.map((confidence) => {
                    const active = confidences.includes(confidence);
                    const soleActive = active && confidences.length === 1;
                    return (
                      <button
                        key={confidence}
                        type="button"
                        aria-disabled={soleActive || undefined}
                        aria-describedby={soleActive ? 'impact-chip-hint' : undefined}
                        title={soleActive ? 'At least one grounding must remain selected' : undefined}
                        className={`btn-quiet px-2.5 text-xs ${soleActive ? 'opacity-40' : ''} ${active ? 'text-brand' : ''}`}
                        aria-pressed={active}
                        onClick={() => {
                          if (soleActive) return;
                          updateParams({ confidences: toggleInList(confidences, confidence) });
                        }}
                      >
                        {IMPACT_CONFIDENCE_LABELS[confidence]} ({scopeCounts?.byConfidence[confidence] ?? 0})
                      </button>
                    );
                  })}
                  {selected.kind === 'field' ? (
                    <button
                      type="button"
                      className={`btn-quiet px-2.5 text-xs ${exactOnly ? 'text-brand' : ''}`}
                      aria-pressed={exactOnly}
                      onClick={() => updateParams({ exactOnly: !exactOnly })}
                    >
                      Exact field links only
                    </button>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by review group">
                  <span className="text-xs font-medium text-ink-soft">Groups</span>
                  {GROUP_ORDER.map((group) => {
                    const count = scopeCounts?.byGroup[group] ?? 0;
                    const active = groupFilter.includes(group);
                    // Groups with nothing in scope are hidden instead of
                    // taking chip space (an active zero-count group from a
                    // deep link stays visible so it can be toggled off).
                    if (count === 0 && !active) return null;
                    const soleActive = active && groupFilter.length === 1;
                    // A sole-active chip is disabled with an explanation
                    // instead of silently doing nothing when clicked.
                    return (
                      <button
                        key={group}
                        type="button"
                        aria-disabled={soleActive || undefined}
                        aria-describedby={soleActive ? 'impact-chip-hint' : undefined}
                        title={soleActive ? 'At least one group must remain selected' : undefined}
                        className={`btn-quiet px-2.5 text-xs ${soleActive ? 'opacity-40' : ''} ${active ? 'text-brand' : ''}`}
                        aria-pressed={active}
                        onClick={() => {
                          if (soleActive) return;
                          updateParams({ groups: toggleInList(groupFilter, group) });
                        }}
                      >
                        {IMPACT_GROUP_LABELS[group]} ({count})
                      </button>
                    );
                  })}
                  {hiddenGroupLabels.length > 0 ? (
                    <span className="sr-only">
                      Groups with no items in this scope are hidden: {hiddenGroupLabels.join(', ')}.
                    </span>
                  ) : null}
                </div>
                <p className="text-xs text-ink-faint">
                  Direction, depth, path length, and Data Space (set with the target picker) bound the traversal; the other filters narrow this list.
                </p>
              </Panel>

              {groups.length === 0 ? (
                hasActiveFilters ? (
                  <Panel>
                    <SectionHeading title="No items match the current filters" description="The traversal found dependencies, but the active grounding, group, exact-link, data-space, hop-depth, or search filters exclude all of them." />
                    <button
                      type="button"
                      className="btn-secondary px-3 py-2 text-xs"
                      onClick={() => {
                        clearFilters();
                        document.getElementById('impact-filters')?.focus();
                      }}
                    >
                      Show all items
                    </button>
                  </Panel>
                ) : (
                  <EmptyState
                    title="No grounded dependencies found"
                    description="No grounded dependencies were found in the current snapshot for this selection and scope. This can mean the object is isolated, the direction/depth excludes relevant paths, or the snapshot does not record the linkage."
                    icon="route"
                  />
                )
              ) : groups.map((group) => {
                const collapsed = collapsedGroups.has(group.group);
                return (
                  <Panel key={group.group} id={`impact-group-${group.group}`}>
                    <SectionHeading
                      title={group.label}
                      description={`${group.items.length} item${group.items.length === 1 ? '' : 's'} to review`}
                      action={(
                        <button
                          type="button"
                          className="btn-quiet px-2.5 text-xs"
                          aria-expanded={!collapsed}
                          aria-controls={`impact-group-${group.group}`}
                          aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${group.label}`}
                          onClick={() => setCollapsedGroups((current) => {
                            const next = new Set(current);
                            if (next.has(group.group)) next.delete(group.group);
                            else next.add(group.group);
                            return next;
                          })}
                        >
                          {collapsed ? 'Expand' : 'Collapse'}
                        </button>
                      )}
                    />
                    {!collapsed ? (
                      <PaginatedList
                        items={group.items}
                        pageSize={25}
                        getKey={(item) => `${item.group}:${item.id}:${item.direction}`}
                        container={(children) => <ul className="space-y-3">{children}</ul>}
                        render={(item) => (
                          <ResultCard item={item} onNavigate={onNavigate} onFocusObject={onFocusObject} />
                        )}
                      />
                    ) : null}
                  </Panel>
                );
              })}
            </>
          ) : null}
        </div>
      </div>

      <p className="mt-3 text-xs text-ink-faint">
        Impact is computed from the current inventory snapshot in this browser. It shows metadata DCAT can identify; it does not scan code, run-time behavior, or unrecorded field logic.
      </p>
    </>
  );
}

export function ChangeImpactAnalyzer({ context, onNavigate, onFocusObject }: ChangeImpactAnalyzerProps) {
  const query = useInventory(context);
  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => (
        <AnalyzerView
          context={context}
          inventory={inventory}
          freshness={freshness}
          onNavigate={onNavigate}
          onFocusObject={onFocusObject}
        />
      )}
    </InventoryBoundary>
  );
}
