import {
  type ApiCapability,
  type DiscoveryProgress,
  type FamilyProgress,
  type InventorySnapshot,
  type ResourceFamily,
  type RetrievalStatus,
  type RetrievalWarning,
  ITEM_DETAILS_OMITTED_WARNING,
  MORE_ITEMS_AVAILABLE_WARNING,
  RESPONSE_CHUNKED_WARNING,
} from '@dcat/core';
import { withFamilyDefaults } from './inventory.ts';
import { streamRowKey } from './streamDetail.ts';

type MergeFamily = ResourceFamily | 'relationships';

const FAMILY_FIELDS = {
  'data-spaces': 'dataSpaces',
  dlos: 'dlos',
  dmos: 'dmos',
  mappings: 'mappings',
  'data-streams': 'dataStreams',
  'data-transforms': 'dataTransforms',
  'calculated-insights': 'calculatedInsights',
  segments: 'segments',
  activations: 'activations',
  'activation-targets': 'activationTargets',
  'identity-resolutions': 'identityResolutions',
  'data-graphs': 'dataGraphs',
  'data-actions': 'dataActions',
  'data-action-targets': 'dataActionTargets',
} as const satisfies Record<ResourceFamily, keyof InventorySnapshot>;

/**
 * A completed cursor that hit a limit, a deadline, or a failed query cannot
 * prove a missing row was deleted. Deletion is only allowed when none of these
 * warnings applies to the family being reconciled.
 */
const GAP_WARNING_CODES = new Set([
  'API_VERSION_UNAVAILABLE',
  'CONTINUATION_LOOP',
  'CONTINUATION_MISSING',
  'COUNT_PROBE_FAILED',
  'DISCOVERY_DEADLINE',
  'DISCOVERY_INTERRUPTED',
  'EXPECTED_COUNT_MISMATCH',
  'ITEMS_SKIPPED',
  ITEM_DETAILS_OMITTED_WARNING,
  MORE_ITEMS_AVAILABLE_WARNING,
  RESPONSE_CHUNKED_WARNING,
  'MAPPING_QUERY_FAILED',
  'MAPPING_QUERY_LIMIT',
  'OUTPUT_LIMIT',
  'PAGINATION_LIMIT',
  'RELATIONSHIP_ITEMS_SKIPPED',
  'RELATIONSHIP_QUERY_FAILED',
  'RELATIONSHIP_QUERY_LIMIT',
]);
// Every chunk carries this warning, including the last one. A chunk only holds
// a slice of the snapshot, so none of them can prove a row was deleted.

const fingerprints = new WeakMap<object, string>();
const rowKeys = new WeakMap<object, Map<MergeFamily, string>>();

/** Cached so an unchanged row is not serialized again on every 750 ms poll. */
function fingerprint(row: unknown): string {
  if (typeof row !== 'object' || row === null) return String(row);
  let value = fingerprints.get(row);
  if (value === undefined) {
    // Provenance (endpoint/retrieval time) differs between the overlapping
    // scopes that can deliver the same row; it is not part of row identity.
    const record = row as Record<string, unknown>;
    const { provenance: _provenance, ...withoutProvenance } = record;
    value = JSON.stringify(withoutProvenance);
    fingerprints.set(row, value);
  }
  return value;
}

/** Keys mirror the producer's `identityFor` so the same row reconciles across runs. */
function rowKey(family: MergeFamily, row: unknown): string {
  if (typeof row === 'object' && row !== null) {
    let byFamily = rowKeys.get(row);
    if (!byFamily) {
      byFamily = new Map();
      rowKeys.set(row, byFamily);
    }
    let key = byFamily.get(family);
    if (key === undefined) {
      key = computeRowKey(family, row);
      byFamily.set(family, key);
    }
    return key;
  }
  return computeRowKey(family, row);
}

/** Identity segments compare case-insensitively, like every other join. */
function identitySegment(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : String(value ?? '');
}

function computeRowKey(family: MergeFamily, row: unknown): string {
  const record = row as Record<string, unknown>;
  if (family === 'relationships') return `id|${identitySegment(record.id ?? fingerprint(row))}`;
  if (family === 'mappings') {
    const fields = Array.isArray(record.fieldMappings)
      ? record.fieldMappings.map((field) => JSON.stringify(field)).join('|')
      : '';
    // `apiName` is a label, not identity: two runs may name the same endpoints
    // and field map differently. Including it would duplicate the mapping.
    return `mapping|${identitySegment(record.sourceObject)}|${identitySegment(record.targetObject)}|${fields}`;
  }
  if (family === 'data-streams') {
    return `stream|${streamRowKey(row as Parameters<typeof streamRowKey>[0])
      .split('|').map((segment) => segment.trim().toLowerCase()).join('|')}`;
  }
  if (typeof record.apiName === 'string' && record.apiName) return `apiName|${identitySegment(record.apiName)}`;
  if (typeof record.developerName === 'string' && record.developerName) return `developerName|${identitySegment(record.developerName)}`;
  if (typeof record.id === 'string' && record.id) return `id|${identitySegment(record.id)}`;
  if (typeof record.rulesetId === 'string' && record.rulesetId) return `rulesetId|${identitySegment(record.rulesetId)}`;
  if (typeof record.name === 'string' && record.name) return `name|${identitySegment(record.name)}`;
  // (keys stay family-namespaced by the caller, so formats need not match the bridge)
  return `raw|${fingerprint(row)}`;
}

function familyProgress(progress: DiscoveryProgress | undefined, family: ResourceFamily): FamilyProgress | undefined {
  return progress?.families.find((entry) => entry.family === family);
}

function hasGap(warnings: readonly RetrievalWarning[], family: ResourceFamily): boolean {
  return warnings.some((warning) => {
    if (!GAP_WARNING_CODES.has(warning.code)) return false;
    if (warning.family === family) return true;
    return warning.family === 'inventory'
      && (warning.code === MORE_ITEMS_AVAILABLE_WARNING || warning.code === RESPONSE_CHUNKED_WARNING);
  });
}

/**
 * A shorter array means a real deletion only after a clean, complete pass over
 * that family. `not-started`, failed, gap-flagged, and never-fetched families
 * may be empty simply because discovery stopped before finishing them.
 */
function isAuthoritative(
  progress: DiscoveryProgress | undefined,
  warnings: readonly RetrievalWarning[],
  family: ResourceFamily,
): boolean {
  if (!progress || progress.state === 'running') return false;
  const state = familyProgress(progress, family);
  if (!state || state.status !== 'complete' || state.hasMore || hasGap(warnings, family)) return false;
  return state.pagesFetched > 0 || state.loaded > 0 || state.expectedTotal === 0;
}

/**
 * Union two pages by identity. Previous rows keep their object identity unless
 * the new snapshot actually changed them, so one updated row does not rerender
 * every row in a thousand-item inventory.
 */
function unionRows<T>(family: MergeFamily, previous: readonly T[], incoming: readonly T[], preserveRich: boolean): T[] {
  const merged = [...previous];
  const indexByKey = new Map<string, number>();
  let changed = false;
  for (let index = 0; index < merged.length; index += 1) {
    const key = rowKey(family, merged[index]);
    if (!indexByKey.has(key)) indexByKey.set(key, index);
  }
  for (const row of incoming) {
    const key = rowKey(family, row);
    const index = indexByKey.get(key);
    if (index === undefined) {
      indexByKey.set(key, merged.length);
      merged.push(row);
      changed = true;
    } else if (fingerprint(merged[index]!) !== fingerprint(row)) {
      // A compacted chunk must never erase details already loaded for the same row.
      if (!preserveRich) {
        merged[index] = row;
        changed = true;
      }
    }
  }
  // Polling re-parses every row, so an unchanged page would otherwise allocate
  // a new array and invalidate every downstream memo on each progressive poll.
  return changed ? merged : previous as T[];
}

/** True when the incoming capability explicitly reports the Settings opt-out. */
function isTurnedOff(incoming: InventorySnapshot, family: MergeFamily): boolean {
  if (family === 'relationships') return false;
  const capability = incoming.capabilities.find((entry) => entry.family === family);
  return capability?.status === 'not-started'
    && /turned off in settings/i.test(capability.message ?? '');
}

function mergeRows<T>(
  family: MergeFamily,
  previous: readonly T[] | undefined,
  incoming: readonly T[],
  progress: DiscoveryProgress | undefined,
  warnings: readonly RetrievalWarning[],
  turnedOff = false,
): T[] {
  // An explicit opt-out wins over retained rows: the user asked for these
  // families to disappear, and the capability must not be rewritten to
  // claim rows still exist.
  if (turnedOff) return [...incoming];
  const old = previous ?? [];
  const preserveRich = warnings.some((warning) =>
    warning.code === ITEM_DETAILS_OMITTED_WARNING && warning.family === family);
  // An empty page from an unfinished family is not evidence of deletion. Keep
  // the same array reference so unchanged families do not rerender.
  if (incoming.length === 0) {
    if (isAuthoritative(progress, warnings, family === 'relationships' ? 'dmos' : family)) return [];
    return old as T[];
  }
  if (isAuthoritative(progress, warnings, family === 'relationships' ? 'dmos' : family) && !preserveRich) {
    return [...incoming];
  }
  return unionRows(family, old, incoming, preserveRich);
}

/**
 * A family can report "not started" in a new snapshot while the browser still
 * shows rows from an earlier pass. Reconcile the health metadata with the rows
 * that are actually visible so a populated family never looks unrequested.
 */
function reconcileCapabilities(
  previous: InventorySnapshot,
  incoming: InventorySnapshot,
  visibleCounts: ReadonlyMap<ResourceFamily, number>,
): ApiCapability[] {
  return incoming.capabilities.map((capability) => {
    if (capability.family === 'api-versions') return capability;
    // An explicit opt-out is authoritative: never rewrite it to claim the
    // retained rows are available.
    if (capability.status === 'not-started'
      && /turned off in settings/i.test(capability.message ?? '')) return capability;
    const visible = visibleCounts.get(capability.family) ?? 0;
    if (visible === 0) return capability;
    if (capability.status !== 'not-started' && (capability.itemCount ?? 0) >= visible) return capability;

    const previousStatus = previous.capabilities.find((entry) => entry.family === capability.family)?.status;
    // A skipped family is not a fresh failure. Inheriting a previous error or
    // forbidden result would create a new "needs attention" item without a new
    // retrieval attempt, so keep the rows but mark the retained view partial.
    const previousFailed = previousStatus === 'error' || previousStatus === 'forbidden';
    const authoritative = isAuthoritative(incoming.progress, incoming.warnings ?? [], capability.family);
    const status: RetrievalStatus = capability.status === 'not-started'
      ? previousFailed
        ? 'partial'
        : previousStatus && previousStatus !== 'not-started'
          ? previousStatus
          : authoritative ? 'available' : 'partial'
      : capability.status;
    const message = capability.status === 'not-started'
      ? `Showing ${visible} item(s) loaded earlier; this family was not requested in the latest update.${
        previousFailed ? ` Last known status: ${previousStatus}.` : ''
      }`
      : `${capability.message ?? ''} Showing ${visible} item(s) in the current view.`.trim();
    return { ...capability, status, itemCount: visible, message };
  });
}

/**
 * Union the progress families of both snapshots, newest entry wins per family.
 * A scoped refresh carries progress for its scope only; taking it wholesale
 * would erase every other family's settled/partial state, letting banners
 * claim "Inventory complete" over families that never finished and degrading
 * settled count labels to "loaded so far" until the next full refresh.
 */
function mergeProgress(
  previous: DiscoveryProgress | undefined,
  incoming: DiscoveryProgress | undefined,
): DiscoveryProgress | undefined {
  if (!incoming) return undefined;
  if (!previous) return incoming;
  // A full snapshot (every relay chunk, every full refresh) already carries
  // each family; only a scoped refresh drops families, and only then is the
  // union needed. Wholesale incoming also preserves progress identity for
  // unchanged-family merges.
  const incomingNames = new Set(incoming.families.map((family) => family.family));
  if (previous.families.every((family) => incomingNames.has(family.family))) return incoming;
  const incomingByFamily = new Map(incoming.families.map((family) => [family.family, family]));
  // A terminal scoped snapshot from a NEW generation supersedes the previous
  // run: its still-running/not-started entries will never be updated again,
  // so freeze them as partial instead of leaving "still loading" claims
  // (isFamilyLoading reads hasMore) pinned to families nothing is loading.
  const sameGeneration = incoming.generation != null && incoming.generation === previous.generation;
  const terminalizeStale = incoming.state !== 'running' && !sameGeneration;
  const families = previous.families.map((family) => {
    const incomingFamily = incomingByFamily.get(family.family);
    if (incomingFamily) return incomingFamily;
    if (terminalizeStale && (family.status === 'running' || family.status === 'not-started')) {
      return { ...family, status: 'partial' as const, hasMore: false };
    }
    return family;
  });
  const known = new Set(previous.families.map((family) => family.family));
  for (const family of incoming.families) {
    if (!known.has(family.family)) families.push(family);
  }
  const totals = families.map((family) =>
    family.expectedTotal ?? (family.total !== null && (!family.hasMore || family.total > family.loaded)
      ? family.total
      : null));
  const allComplete = families.every((family) => family.status === 'complete' && !family.hasMore);
  // A scoped refresh runs a new server generation; unscopped entries still
  // marked running in the previous snapshot then belong to a superseded run
  // that will never update them again, so they must not resurrect a running
  // state (perpetual spinner). Within the same generation they are genuinely
  // still in flight and running stays truthful.
  const anyActive = families.some((family) => family.hasMore || family.status === 'running');
  return {
    ...incoming,
    families,
    loaded: families.reduce((sum, family) => sum + family.loaded, 0),
    total: totals.every((total): total is number => total !== null)
      ? totals.reduce((sum, total) => sum + total, 0)
      : null,
    state: incoming.state === 'running' || (sameGeneration && anyActive)
      ? 'running'
      : allComplete
        ? 'complete'
        : previous.state === 'failed' ? 'failed' : 'partial',
  };
}

/**
 * Keep everything the user can see while a new discovery runs, reconcile rows
 * by identity as each page arrives, and only trust a clean terminal pass to
 * remove rows. Metadata always comes from the newest snapshot, except where the
 * newest capability would contradict rows the browser is still displaying.
 */
export function mergeInventorySnapshot(previous: InventorySnapshot | undefined, incoming: InventorySnapshot): InventorySnapshot {
  const filledIncoming = withFamilyDefaults(incoming);
  if (!previous) return filledIncoming;
  previous = withFamilyDefaults(previous);
  incoming = filledIncoming;
  // One chunked sequence partitions its warnings across chunks; union them
  // (same generation only, so a later load still replaces stale warnings).
  const sameChunkSequence = Boolean(previous.progress?.generation)
    && previous.progress!.generation === incoming.progress?.generation
    && (incoming.warnings ?? []).some((warning) => warning.code === RESPONSE_CHUNKED_WARNING);
  const warnings = sameChunkSequence
    ? [...new Map(
      [...(previous.warnings ?? []), ...(incoming.warnings ?? [])]
        .map((warning) => [JSON.stringify([warning.family, warning.code, warning.message, warning.severity]), warning] as const),
    ).values()]
    : incoming.warnings ?? [];
  const merged: Record<string, unknown> = { ...incoming, warnings };
  const visibleCounts = new Map<ResourceFamily, number>();

  for (const family of Object.keys(FAMILY_FIELDS) as ResourceFamily[]) {
    const field = FAMILY_FIELDS[family];
    const rows = mergeRows(
      family,
      previous[field] as readonly unknown[],
      incoming[field] as readonly unknown[],
      incoming.progress,
      warnings,
      isTurnedOff(incoming, family),
    );
    merged[field] = rows;
    visibleCounts.set(family, rows.length);
  }
  merged.relationships = mergeRows(
    'relationships',
    previous.relationships,
    incoming.relationships,
    incoming.progress,
    warnings,
  );
  merged.capabilities = reconcileCapabilities(previous, incoming, visibleCounts);
  const progress = mergeProgress(previous.progress, incoming.progress);
  if (progress) merged.progress = progress;
  else delete merged.progress;
  return merged as unknown as InventorySnapshot;
}
