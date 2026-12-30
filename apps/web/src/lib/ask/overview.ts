import type { InventorySnapshot, ResourceFamily } from '@dcat/core';
import type { LineageGraph } from '@dcat/exporters';
import { sameName } from '../inventory.ts';
import { computeModelCoverage } from '../modelCoverage.ts';
import type { AskInventoryState } from './snapshotState.ts';
import { isListComplete, mayStillArrive } from './snapshotState.ts';

/**
 * What someone who has just inherited an org asks first: what is in here, what is broken, what is
 * not used. Both answers are computed from the snapshot, never guessed, and are small by design
 * (a model reads them, so a few lines per section, not a list of everything).
 */

const UNASSIGNED = 'No data space recorded';
const TOP = 8;

const pickTop = <T,>(entries: readonly [string, T][], size = TOP) => entries.slice(0, size);

function tally<T>(rows: readonly T[], key: (row: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** What DCAT's metadata cannot show, so an inheritor knows where else to look. Stated, not hidden. */
export const CANNOT_SEE = [
  'Run logs and error details: Data 360 Monitoring Center shows these.',
  'Who changed what, and when: Setup Audit Trail (about 180 days).',
  'Who can access what: permission sets and sharing.',
  'What is in source control and what was deployed.',
  'Record counts and the data itself: DCAT reads metadata only.',
] as const;

export interface OrgOverview {
  snapshot: { generatedAt: string; apiVersion: string | null };
  totals: Record<string, number>;
  dataSpaces: { name: string; dlos: number; dmos: number; streams: number; transforms: number; insights: number; segments: number }[];
  moreDataSpaces: number;
  sources: { source: string; streams: number }[];
  pipeline: {
    streams: number;
    dlosFedByAStream: string;
    dmosWithMappings: string;
    fieldsMapped: string;
    dmosWithoutAnyMapping: number;
    mappings: number;
  };
  transforms: { total: number; byType: Record<string, number>; byStatus: Record<string, number>; neverRun: number; lastRunProblems: number };
  audience: { insights: number; segments: number; activations: number; activationTargets: number; identityRulesets: number; dataGraphs: number };
  freshness: { oldestStreamRefresh: string | null; newestStreamRefresh: string | null; streamsWithRunStatus: number };
}

function spaceOf(value: string | null | undefined): string {
  return value?.trim() || UNASSIGNED;
}

export function buildOverview(inventory: InventorySnapshot): OrgOverview {
  const insights = inventory.calculatedInsights ?? [];
  const segments = inventory.segments ?? [];
  const activations = inventory.activations ?? [];

  const bySpace = new Map<string, OrgOverview['dataSpaces'][number]>();
  const space = (name: string) => {
    let row = bySpace.get(name);
    if (!row) {
      row = { name, dlos: 0, dmos: 0, streams: 0, transforms: 0, insights: 0, segments: 0 };
      bySpace.set(name, row);
    }
    return row;
  };
  for (const item of inventory.dlos) space(spaceOf(item.dataSpace)).dlos += 1;
  for (const item of inventory.dmos) space(spaceOf(item.dataSpace)).dmos += 1;
  for (const item of inventory.dataStreams) space(spaceOf(item.dataSpace)).streams += 1;
  for (const item of inventory.dataTransforms) space(spaceOf(item.dataSpace)).transforms += 1;
  for (const item of insights) space(spaceOf(item.dataSpace)).insights += 1;
  for (const item of segments) space(spaceOf(item.dataSpace)).segments += 1;
  const spaces = [...bySpace.values()].sort((a, b) => {
    const size = (row: typeof a) => row.dlos + row.dmos + row.streams + row.transforms + row.insights + row.segments;
    return size(b) - size(a) || a.name.localeCompare(b.name);
  });

  const sources = pickTop(tally(inventory.dataStreams, (stream) => stream.sourceConnectorLabel ?? stream.sourceConnector ?? stream.streamType ?? 'Unknown source'))
    .map(([source, streams]) => ({ source, streams }));

  const fedDlos = inventory.dlos.filter((dlo) => inventory.dataStreams.some((stream) => sameName(stream.targetDlo, dlo.apiName))).length;
  const coverage = computeModelCoverage(inventory);

  const transformsByType = Object.fromEntries(tally(inventory.dataTransforms, (transform) => transform.type ?? 'Unknown'));
  const transformsByStatus = Object.fromEntries(tally(inventory.dataTransforms, (transform) => transform.status ?? 'Unknown'));

  const refreshed = inventory.dataStreams.flatMap((stream) => (stream.lastRefreshAt && Number.isFinite(Date.parse(stream.lastRefreshAt)) ? [stream.lastRefreshAt] : []))
    .sort();

  return {
    snapshot: { generatedAt: inventory.generatedAt, apiVersion: inventory.apiVersion ?? null },
    totals: {
      dataSpaces: inventory.dataSpaces.length,
      dataStreams: inventory.dataStreams.length,
      dataLakeObjects: inventory.dlos.length,
      dataModelObjects: inventory.dmos.length,
      mappings: inventory.mappings.length,
      transforms: inventory.dataTransforms.length,
      calculatedInsights: insights.length,
      segments: segments.length,
      activations: activations.length,
    },
    dataSpaces: pickTop(spaces.map((row) => [row.name, row] as [string, typeof row])).map(([, row]) => row),
    moreDataSpaces: Math.max(0, spaces.length - TOP),
    sources,
    pipeline: {
      streams: inventory.dataStreams.length,
      dlosFedByAStream: `${fedDlos} of ${inventory.dlos.length}`,
      dmosWithMappings: `${coverage.rows.length} of ${coverage.rows.length + coverage.withoutMapping}`,
      fieldsMapped: coverage.total > 0 ? `${coverage.mapped} of ${coverage.total} fields on mapped DMOs (${Math.round((coverage.mapped / coverage.total) * 100)}%)` : 'none',
      dmosWithoutAnyMapping: coverage.withoutMapping,
      mappings: inventory.mappings.length,
    },
    transforms: {
      total: inventory.dataTransforms.length,
      byType: transformsByType,
      byStatus: transformsByStatus,
      neverRun: inventory.dataTransforms.filter((transform) => !transform.lastRunAt && hasNotRun(transform.lastRunStatus) && (transform.type ?? '').toLowerCase() !== 'streaming').length,
      lastRunProblems: inventory.dataTransforms.filter((transform) => failedRun.test(transform.lastRunStatus ?? '')).length,
    },
    audience: {
      insights: insights.length,
      segments: segments.length,
      activations: activations.length,
      activationTargets: (inventory.activationTargets ?? []).length,
      identityRulesets: (inventory.identityResolutions ?? []).length,
      dataGraphs: (inventory.dataGraphs ?? []).length,
    },
    freshness: {
      oldestStreamRefresh: refreshed[0] ?? null,
      newestStreamRefresh: refreshed.at(-1) ?? null,
      streamsWithRunStatus: inventory.dataStreams.filter((stream) => stream.lastRunStatus).length,
    },
  };
}

// ---------------------------------------------------------------------------

export interface HealthItem {
  kind: 'stream' | 'transform' | 'insight' | 'segment' | 'activation' | 'connection' | 'dlo' | 'dmo';
  apiName: string;
  label: string;
  issue: string;
}

export interface HealthReport {
  /** The plain rules used, so a reader can judge them. */
  rules: string[];
  problems: HealthItem[];
  totalProblems: number;
  stale: HealthItem[];
  totalStale: number;
  unused: HealthItem[];
  totalUnused: number;
  missingReferences: { what: string; detail: string }[];
  totalMissingReferences: number;
  /** Checks not made, and why (a type that has not finished loading, or run status that was not loaded). */
  notChecked: string[];
}

/** A stream with no successful run in this many days before the snapshot is called stale. */
export const STALE_AFTER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const failedWord = /fail|error|invalid|disconnect/i;
/**
 * A last run that ended badly, for streams and transforms alike. A run that is still going, or that was skipped, is
 * not a problem; a partial one is, because some of the data did not arrive.
 */
const failedRun = /fail|error|cancel|abort|time[d ]?-?out|invalid|partial/i;

/** Salesforce says NONE when something has not run yet; an empty value means the same. */
const hasNotRun = (status?: string | null) => !status || /^\s*none\s*$/i.test(status);

/**
 * Whether a status reads as "active" or "connected" as a whole word, so "Inactive", "Not connected" and
 * "Disconnected" are not mistaken for it by the letters they contain.
 */
function statusIs(text: string, word: 'active' | 'connected'): boolean {
  return new RegExp(`(?<![a-z])${word}(?![a-z])`, 'i').test(text) && !new RegExp(`(?<![a-z])(?:not|non|in|un|dis)[ _-]?${word}`, 'i').test(text);
}

/**
 * A stream's own status. When a list response had none, the snapshot copies the last run's outcome into
 * `status`; that copy says nothing about whether the stream is active, so it is not read as one.
 */
function streamStatus(stream: InventorySnapshot['dataStreams'][number]): string {
  return stream.status && stream.status !== stream.lastRunStatus ? stream.status.trim() : '';
}

export type HealthFocus = 'all' | 'problems' | 'stale' | 'unused';

export function buildHealth(
  inventory: InventorySnapshot,
  graph: LineageGraph,
  state: AskInventoryState,
  focus: HealthFocus = 'all',
  limit = TOP,
): HealthReport {
  const problems: HealthItem[] = [];
  const stale: HealthItem[] = [];
  const unused: HealthItem[] = [];
  const notChecked: string[] = [];
  const asOf = Date.parse(inventory.generatedAt);
  const insights = inventory.calculatedInsights ?? [];
  const segments = inventory.segments ?? [];
  const activations = inventory.activations ?? [];
  const label = (apiName: string, name?: string | null) => name?.trim() || apiName;

  // ---- problems -----------------------------------------------------------
  if (focus === 'all' || focus === 'problems') {
    const streamsHaveRunStatus = inventory.dataStreams.some((stream) => stream.lastRunStatus);
    if (inventory.dataStreams.length > 0 && !streamsHaveRunStatus) {
      notChecked.push('Stream run results: this snapshot predates them. Refresh the data streams to include whether each stream\'s last run succeeded.');
    }
    for (const stream of inventory.dataStreams) {
      const issues: string[] = [];
      const run = stream.lastRunStatus?.trim();
      const status = streamStatus(stream);
      if (run && failedRun.test(run)) issues.push(`last run ${run.toLowerCase()}`);
      if (run && /^none$/i.test(run) && statusIs(status, 'active')) issues.push('active but has never run');
      if (status && !statusIs(status, 'active')) issues.push(`status ${status.toLowerCase()}`);
      const connection = stream.sourceConnectionStatus?.trim();
      if (connection && !statusIs(connection, 'connected') && !statusIs(connection, 'active')) issues.push(`connection ${connection.toLowerCase()}`);
      if (issues.length > 0) problems.push({ kind: 'stream', apiName: stream.apiName, label: label(stream.apiName, stream.label), issue: issues.join('; ') });
    }
    for (const transform of inventory.dataTransforms) {
      const issues: string[] = [];
      if (failedRun.test(transform.lastRunStatus ?? '')) issues.push(`last run ${transform.lastRunStatus!.toLowerCase()}`);
      if (failedWord.test(transform.status ?? '')) issues.push(`status ${transform.status!.toLowerCase()}`);
      if (!transform.lastRunAt && hasNotRun(transform.lastRunStatus) && (transform.type ?? '').toLowerCase() === 'batch') issues.push('no run recorded');
      if (issues.length > 0) problems.push({ kind: 'transform', apiName: transform.apiName, label: label(transform.apiName, transform.label), issue: issues.join('; ') });
    }
    for (const insight of insights) {
      const text = [insight.lastRunStatus, insight.calculatedInsightStatus].filter(Boolean).join(' ');
      if (failedWord.test(text)) problems.push({ kind: 'insight', apiName: insight.apiName, label: label(insight.apiName, insight.label), issue: `status ${text.toLowerCase()}` });
    }
    for (const segment of segments) {
      const text = [segment.segmentStatus, segment.publishStatus].filter(Boolean).join(' ');
      if (failedWord.test(text)) problems.push({ kind: 'segment', apiName: segment.apiName, label: label(segment.apiName, segment.displayName), issue: `status ${text.toLowerCase()}` });
    }
    for (const activation of activations) {
      if (failedWord.test(activation.lastPublishStatus ?? '')) {
        const name = activation.developerName ?? activation.name ?? 'activation';
        problems.push({ kind: 'activation', apiName: name, label: label(name, activation.name), issue: `last publish ${activation.lastPublishStatus!.toLowerCase()}` });
      }
    }
  }

  // ---- stale --------------------------------------------------------------
  if (focus === 'all' || focus === 'stale') {
    if (Number.isFinite(asOf)) {
      for (const stream of inventory.dataStreams) {
        const status = streamStatus(stream);
        if (!stream.lastRefreshAt || (status && !statusIs(status, 'active'))) continue;
        const refreshed = Date.parse(stream.lastRefreshAt);
        if (!Number.isFinite(refreshed) || stream.lastRunStatus?.toUpperCase() === 'NONE') continue;
        const days = Math.floor((asOf - refreshed) / DAY_MS);
        if (days >= STALE_AFTER_DAYS) stale.push({ kind: 'stream', apiName: stream.apiName, label: label(stream.apiName, stream.label), issue: `last refreshed ${days} days before this snapshot` });
      }
      for (const transform of inventory.dataTransforms) {
        const ran = transform.lastRunAt ? Date.parse(transform.lastRunAt) : Number.NaN;
        if (!Number.isFinite(ran) || !transform.schedule) continue;
        const days = Math.floor((asOf - ran) / DAY_MS);
        if (days >= STALE_AFTER_DAYS) stale.push({ kind: 'transform', apiName: transform.apiName, label: label(transform.apiName, transform.label), issue: `scheduled, but last ran ${days} days before this snapshot` });
      }
    }
    if (inventory.dataStreams.length > 0 && !inventory.dataStreams.some((stream) => stream.lastRefreshAt || stream.refreshMetadata)) {
      notChecked.push('Freshness: this snapshot has no refresh times for the data streams.');
    }
  }

  // ---- unused (inferred from links, not from usage) ------------------------
  if (focus === 'all' || focus === 'unused') {
    const readable = (family: ResourceFamily) => family.replace(/-/g, ' ');
    const have = (families: ResourceFamily[]) => families.every((family) => isListComplete(state, family));
    const missing = (families: ResourceFamily[]) => families.filter((family) => !isListComplete(state, family));
    const need = (what: string, families: ResourceFamily[]): boolean => {
      if (have(families)) return true;
      const absent = missing(families);
      const loading = absent.filter((family) => mayStillArrive(state, family)).map(readable);
      const blocked = absent.filter((family) => !mayStillArrive(state, family)).map(readable);
      // A type this user cannot read, or that failed to load, is not on its way: saying "still loading" would have
      // the person waiting for something that cannot arrive.
      const reasons = [loading.length > 0 ? `still loading ${loading.join(', ')}` : '', blocked.length > 0 ? `${blocked.join(', ')} could not be read` : ''].filter(Boolean);
      notChecked.push(`${what}: ${reasons.join('; ')}.`);
      return false;
    };
    const transforms = inventory.dataTransforms;
    const readsObject = (name: string) => inventory.mappings.some((mapping) => sameName(mapping.sourceObject, name))
      || transforms.some((transform) => (transform.inputs ?? []).some((input) => sameName(input, name)));
    const writesObject = (name: string) => inventory.mappings.some((mapping) => sameName(mapping.targetObject, name))
      || transforms.some((transform) => (transform.outputs ?? []).some((output) => sameName(output, name)));

    if (need('Lake objects nothing loads or reads', ['dlos', 'data-streams', 'mappings', 'data-transforms'])) {
      for (const dlo of inventory.dlos) {
        const fed = inventory.dataStreams.some((stream) => sameName(stream.targetDlo, dlo.apiName)) || transforms.some((transform) => (transform.outputs ?? []).some((output) => sameName(output, dlo.apiName)));
        const read = readsObject(dlo.apiName);
        if (!fed && !read) unused.push({ kind: 'dlo', apiName: dlo.apiName, label: label(dlo.apiName, dlo.label), issue: 'no stream or transform loads it and nothing reads it' });
        else if (!read) unused.push({ kind: 'dlo', apiName: dlo.apiName, label: label(dlo.apiName, dlo.label), issue: 'loaded, but no mapping or transform reads it' });
      }
    }
    if (need('Model objects nothing fills or uses', ['dmos', 'mappings', 'data-transforms', 'calculated-insights', 'segments'])) {
      const referenced = (name: string) => inventory.relationships.some((edge) => sameName(edge.source, name) || sameName(edge.target, name))
        || readsObject(name)
        || insights.some((insight) => insight.sources.some((source) => sameName(source, name)))
        || segments.some((segment) => sameName(segment.segmentOnApiName, name));
      for (const dmo of inventory.dmos) {
        if (dmo.fields.length === 0) continue;
        const filled = writesObject(dmo.apiName);
        const used = referenced(dmo.apiName);
        if (!filled && !used) unused.push({ kind: 'dmo', apiName: dmo.apiName, label: label(dmo.apiName, dmo.label), issue: 'nothing fills it and nothing uses it' });
        else if (!filled && dmo.isEnabled !== false) unused.push({ kind: 'dmo', apiName: dmo.apiName, label: label(dmo.apiName, dmo.label), issue: 'used, but no mapping or transform fills it' });
      }
    }
    if (need('Audiences never activated', ['segments', 'activations'])) {
      for (const segment of segments) {
        const activated = activations.some((activation) => sameName(activation.segmentApiName, segment.apiName)
          || (activation.marketSegmentId && segment.marketSegmentId && activation.marketSegmentId === segment.marketSegmentId));
        if (!activated) unused.push({ kind: 'segment', apiName: segment.apiName, label: label(segment.apiName, segment.displayName), issue: 'not sent to any activation target' });
      }
    }
  }

  const gaps = graph.gaps;
  return {
    rules: [
      'A problem is a stream or transform whose last run failed, a stream that is active but has never run, a paused or disconnected stream, or an insight, segment or activation reporting a failure.',
      `Stale means a scheduled stream or transform that did not run in the ${STALE_AFTER_DAYS} days before the snapshot.`,
      'Unused is inferred from links in the metadata (nothing loads, fills, reads or activates it). It is not proof: usage itself lives in Data 360, and an object can be used by something DCAT cannot see.',
    ],
    problems: problems.slice(0, limit),
    totalProblems: problems.length,
    stale: stale.slice(0, limit),
    totalStale: stale.length,
    unused: unused.slice(0, limit),
    totalUnused: unused.length,
    missingReferences: gaps.slice(0, 5).map((gap) => ({ what: gap.label, detail: gap.detail })),
    totalMissingReferences: gaps.length,
    notChecked,
  };
}
