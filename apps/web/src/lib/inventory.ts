import {
  OPTIONAL_FAMILIES,
  RESOURCE_FAMILIES,
  isOptionalFamily,
  type ApiCapability,
  type DataField,
  type InventorySnapshot,
  type ResourceFamily,
} from '@dcat/core';
import { data360NotEnabled, isUnsupportedWarning } from './resourceStatus.ts';

export type DictionaryObjectType = 'DLO' | 'DMO';

export interface DictionaryRow {
  key: string;
  objectType: DictionaryObjectType;
  objectApiName: string;
  objectLabel: string;
  dataSpace: string;
  field: DataField;
}

export interface DiscoverySummary {
  available: number;
  partial: number;
  unsupported: number;
  /** Unsupported count within the scored set (excludes quiet optional families). */
  scoredUnsupported: number;
  issues: number;
  total: number;
  score: number;
  label: 'Complete' | 'Mostly complete' | 'Partial' | 'Limited' | 'Not enabled' | 'Loading';
}

const statusWeights: Record<string, number> = {
  available: 1,
  partial: 0.5,
  'not-started': 0,
  unsupported: 0,
  forbidden: 0,
  error: 0,
};

const STALE_AFTER_MS = 15 * 60_000;

/** Snapshot array field per family; exhaustive so a new family cannot be forgotten. */
export const FAMILY_ARRAY_FIELDS = {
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
} as const satisfies Record<string, keyof InventorySnapshot>;

/**
 * Hydrated snapshots are not re-validated, and snapshots written before a
 * family existed simply lack its array. Fill every missing family array with
 * an empty list at the app boundary so consumers never need `?? []`.
 * Identity-preserving when the snapshot is already complete.
 */
/** Display labels for the optional families in bridge-too-old guidance. */
const OPTIONAL_FAMILY_LABELS: Record<string, string> = {
  'calculated-insights': 'Calculated Insights',
  segments: 'Segments',
  activations: 'Activations',
  'activation-targets': 'Activation Targets',
  'identity-resolutions': 'Identity Resolution',
  'data-graphs': 'Data Graphs',
  'data-actions': 'Data Actions',
  'data-action-targets': 'Data Action Targets',
};

/** Registry endpoints (mirrors DATA360_ENDPOINT_REGISTRY) for synthesized capabilities. */
const OPTIONAL_FAMILY_ENDPOINTS: Record<string, string> = {
  'calculated-insights': '/ssot/calculated-insights',
  segments: '/ssot/segments',
  activations: '/ssot/activations',
  'activation-targets': '/ssot/activation-targets',
  'identity-resolutions': '/ssot/identity-resolutions',
  'data-graphs': '/ssot/data-graphs/metadata',
  'data-actions': '/ssot/data-actions',
  'data-action-targets': '/ssot/data-action-targets',
};

/**
 * Optional families a live snapshot never mentions were never requested —
 * in practice an older bridge that cannot read them. Synthesize an honest
 * `unsupported` capability with update guidance instead of letting the UI
 * claim "None in this org". Demo snapshots carry their own capabilities and
 * are left untouched.
 */
function withMissingOptionalCapabilities(snapshot: InventorySnapshot): InventorySnapshot {
  if (snapshot.mode !== 'live') return snapshot;
  const capabilities = Array.isArray(snapshot.capabilities) ? snapshot.capabilities : [];
  const present = new Set(capabilities.map((capability) => capability.family as string));
  const missing = OPTIONAL_FAMILIES.filter((family) => !present.has(family));
  if (missing.length === 0) return snapshot;
  const synthesized: ApiCapability[] = missing.map((family) => ({
    family: family as ResourceFamily,
    status: 'unsupported',
    endpoint: OPTIONAL_FAMILY_ENDPOINTS[family] ?? `/ssot/${family}`,
    apiVersion: snapshot.apiVersion ?? null,
    message: `Your bridge is too old to read ${OPTIONAL_FAMILY_LABELS[family] ?? family}. Update the bridge to enable it.`,
    durationMs: null,
    itemCount: null,
  }));
  return { ...snapshot, capabilities: [...capabilities, ...synthesized] };
}

export function withFamilyDefaults(snapshot: InventorySnapshot): InventorySnapshot {
  const record = snapshot as unknown as Record<string, unknown>;
  const missing = (Object.values(FAMILY_ARRAY_FIELDS) as string[])
    .filter((field) => !Array.isArray(record[field]));
  const filled = missing.length === 0
    ? snapshot
    : (() => {
        const next: Record<string, unknown> = { ...record };
        for (const field of missing) next[field] = [];
        return next as unknown as InventorySnapshot;
      })();
  return withMissingOptionalCapabilities(filled);
}
const RESOURCE_FAMILY_NAMES: ReadonlySet<string> = new Set<string>(RESOURCE_FAMILIES);

function isResourceFamily(family: string): boolean {
  return RESOURCE_FAMILY_NAMES.has(family);
}

/** Source timestamps are untrusted; malformed values are shown verbatim. */
export function safeDateText(value: string | null | undefined, fallback = 'Not provided'): string {
  if (!value || !value.trim()) return fallback;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : value;
}

/** Short relative label with an absolute value available in the title/tooltip. */
export function formatUpdatedAt(value: string, now = Date.now()): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return 'at an unknown time';
  const elapsed = Math.max(0, now - time);
  if (elapsed < 45_000) return 'just now';
  if (elapsed < 3_600_000) return `${Math.round(elapsed / 60_000)} min ago`;
  if (elapsed < 86_400_000) return `${Math.round(elapsed / 3_600_000)} hr ago`;
  return `${Math.round(elapsed / 86_400_000)} d ago`;
}

/** Persisted live snapshots are read-only until refresh; older results say so. */
export function isInventoryStale(value: string, now = Date.now()): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && now - time > STALE_AFTER_MS;
}

export function matchesQuery(query: string, values: string[]): boolean {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = values.join(' ').toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function filterByQuery<T>(items: T[], query: string, selectors: (item: T) => string[]): T[] {
  return items.filter((item) => matchesQuery(query, selectors(item)));
}

/** Salesforce metadata names are case-insensitive joins, even when casing differs between families. */
export function sameName(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function countInDataSpace(items: { dataSpace?: string | null }[], dataSpace: string): number {
  return items.filter((item) => sameName(item.dataSpace, dataSpace)).length;
}

/** Streams are attributed directly when possible, otherwise through their target DLO. */
export function countStreamsInDataSpace(inventory: InventorySnapshot, dataSpace: string): number {
  return inventory.dataStreams.filter((stream) => {
    if (sameName(stream.dataSpace, dataSpace)) return true;
    if (!stream.targetDlo) return false;
    const dlo = inventory.dlos.find((item) => sameName(item.apiName, stream.targetDlo));
    return sameName(dlo?.dataSpace, dataSpace);
  }).length;
}

export function buildDictionaryRows(inventory: InventorySnapshot): DictionaryRow[] {
  const dloRows = inventory.dlos.flatMap((object) =>
    object.fields.map((field) => ({
      key: `dlo:${object.apiName}:${field.apiName}`,
      objectType: 'DLO' as const,
      objectApiName: object.apiName,
      objectLabel: object.label ?? object.apiName,
      dataSpace: object.dataSpace ?? '—',
      field,
    })),
  );

  const dmoRows = inventory.dmos.flatMap((object) =>
    object.fields.map((field) => ({
      key: `dmo:${object.apiName}:${field.apiName}`,
      objectType: 'DMO' as const,
      objectApiName: object.apiName,
      objectLabel: object.label ?? object.apiName,
      dataSpace: object.dataSpace ?? '—',
      field,
    })),
  );

  return [...dloRows, ...dmoRows];
}

/**
 * The capabilities Discovery health counts and lists: user-facing resource
 * families (never the diagnostic `api-versions` probe) minus quiet optional
 * outcomes. Keeping one definition means the row list always matches the
 * "X of Y families" denominator it sits under.
 */
export function scoredCapabilities(inventory: InventorySnapshot): ApiCapability[] {
  return inventory.capabilities.filter((capability) =>
    isResourceFamily(capability.family)
    && !(isOptionalFamily(capability.family)
      && (capability.status === 'unsupported' || capability.status === 'forbidden' || capability.status === 'not-started')));
}

export function discoverySummary(inventory: InventorySnapshot): DiscoverySummary {
  // `api-versions` is a diagnostic capability, not a user-facing resource family.
  // Counting it would make the same org score differently on the progressive path.
  const capabilities = inventory.capabilities.filter((capability) => isResourceFamily(capability.family));
  const available = capabilities.filter((capability) => capability.status === 'available').length;
  const partial = capabilities.filter((capability) => capability.status === 'partial').length;
  const unsupported = capabilities.filter((capability) => capability.status === 'unsupported').length;
  // Quiet optional outcomes (unsupported/forbidden/not-started) never drag
  // the health score or count as issues: an old bridge or the Settings
  // opt-out must not make a healthy org look Partial.
  const scored = scoredCapabilities(inventory);
  // Count each family once even when discovery emitted several warnings for it.
  const issueFamilies = new Set<string>();
  for (const capability of scored) {
    if (capability.status === 'error' || capability.status === 'forbidden') issueFamilies.add(capability.family);
  }
  for (const warning of inventory.warnings) {
    if (isResourceFamily(warning.family) && warning.severity !== 'info' && !isUnsupportedWarning(warning)) {
      issueFamilies.add(warning.family);
    }
  }
  const total = scored.length;
  const scoredUnsupported = scored.filter((capability) => capability.status === 'unsupported').length;
  const earned = scored.reduce((sum, capability) => sum + (statusWeights[capability.status] ?? 0), 0);
  const score = total === 0 ? 0 : Math.round((earned / total) * 100);

  let label: DiscoverySummary['label'] = 'Limited';
  if (score >= 100) label = 'Complete';
  else if (score >= 70) label = 'Mostly complete';
  else if (score >= 40) label = 'Partial';
  if (data360NotEnabled(inventory)) label = 'Not enabled';
  // A running snapshot's capabilities are a partial picture: scoring them as
  // settled (e.g. "Complete · 100%") claims an outcome discovery has not
  // reached yet.
  if (inventory.progress?.state === 'running') label = 'Loading';

  return {
    available,
    partial,
    unsupported,
    scoredUnsupported,
    issues: issueFamilies.size,
    total,
    score,
    label,
  };
}
