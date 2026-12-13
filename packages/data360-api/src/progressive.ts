import type {
  ApiCapability,
  ApiVersionSelection,
  DataModelObject,
  DiscoveryActivity,
  DiscoveryActivityPhase,
  DiscoveryProgress,
  DiscoverySessionState,
  FamilyProgress,
  FamilyProgressState,
  InventorySnapshot,
  OrgSummary,
  RelationshipEdge,
  ResourceFamily,
  RetrievalStatus,
  RetrievalWarning,
} from '@dcat/core';
import { DISCOVERY_ACTIVITY_PHASES, INVENTORY_PATH_FAMILIES, OPTIONAL_FAMILIES, RESOURCE_FAMILIES, countGapTolerance, isOptionalFamily } from '@dcat/core';
import type { OptionalFamily } from '@dcat/core';
import { safeErrorMessage } from '@dcat/salesforce-cli';
import {
  bridgeTooOldMessage,
  classifyRestFailure,
  isOutputLimitMessage,
  isUnsupportedBridgeOperationMessage,
} from './capabilities.ts';
import { enrichStreamConnectors, STREAM_ENRICHMENT_WARNING_FAMILY } from './connectors.ts';
import type { RestClient } from './discover.ts';
import {
  extractHttpStatus,
  isMappingAbsence,
  isTransientRestFailure,
  MAX_RELATIONSHIP_DMO_QUERIES,
  validateInventorySnapshot,
} from './discover.ts';
import {
  ACTIVATION_PAGE_LADDER,
  ACTIVATION_TARGET_PAGE_LADDER,
  buildActivationPath,
  buildActivationTargetPath,
  buildDataActionPath,
  buildDataActionTargetPath,
  buildData360Path,
  buildDataGraphMetadataPath,
  buildDmoRelationshipsPath,
  buildExpectedCountPath,
  buildFamilyPath,
  buildIdentityResolutionPath,
  buildMappingPath,
  buildSegmentPath,
  buildVersionsPath,
  CALCULATED_INSIGHT_PAGE_LADDER,
  DATA360_ENDPOINT_REGISTRY,
  DATA_GRAPH_MAX_OUTPUT_BYTES,
  DATA_SPACE_PAGE_LADDER,
  DATA_STREAM_PAGE_LADDER,
  DATA_TRANSFORM_COMPACT_FILTER_GROUP,
  DATA_TRANSFORM_FILTER_GROUP,
  DATA_TRANSFORM_PAGE_LADDER,
  DATA_TRANSFORM_PAGE_SIZE,
  DLO_PAGE_LADDER,
  extraDataSpaceNames,
  DMO_PAGE_LADDER,
  isValidDataspace,
  isValidDmoDeveloperName,
  offsetPageSizeFor,
  pageSizeForPath,
  RELATIONSHIP_PAGE_LADDER,
  RELATIONSHIP_REQUEST_PAGE_SIZE,
  SEGMENT_PAGE_LADDER,
} from './endpoints.ts';
import {
  deriveInferredRelationships,
  extractCollection,
  mappingCandidateDmos,
  normalizeDmoRelationships,
  normalizeActivationTargets,
  normalizeActivations,
  normalizeDataActions,
  normalizeDataActionTargets,
  normalizeDataGraphs,
  normalizeDataSpaces,
  normalizeDataStreams,
  normalizeCalculatedInsights,
  normalizeIdentityResolutions,
  normalizeSegments,
  normalizeDataTransforms,
  normalizeDlos,
  normalizeDmos,
  normalizeMappings,
  parseJsonResponse,
} from './normalize.ts';
import type { NormalizeContext, NormalizedCollection, NormalizedDmos } from './normalize.ts';
import {
  buildNextPath,
  effectiveMaxPages,
  emptyPageMessage,
  extractContinuation,
  offsetContinuation,
  PAGE_SIZE_REDUCED_MESSAGE,
  pageSizeParamForPath,
  replaceQueryParam,
  setPageSizeParam,
  stepDownLimit,
  stepUpLimit,
} from './pagination.ts';
import { describeApiVersionResult, resolveApiVersion, type ResolvedApiVersion } from './versions.ts';

/**
 * The five core families, selected in inventory-path order
 * (`INVENTORY_PATH_FAMILIES` in `@dcat/core` — the Dashboard path order).
 * The array order is the start priority: `advanceProgressiveDiscovery`
 * issues one page per active family per tick through `Promise.all`, so when
 * the CLI layer's shared lanes are contended, earlier path steps enqueue
 * first. It changes start order only — page sizes, lane counts and drain
 * caps below are the measured values and stay as they are.
 *
 * `mappings` sits between `dlos` and `dmos` in the path but cannot be a
 * core cursor: mapping lookups are per-DMO and need DMO names that exist
 * only after DMO pages land. Their drain runs after each tick's core pages
 * (the earliest point they can start) and before relationship/optional
 * work, as before. Optional families (OPTIONAL_FAMILIES) load after these
 * settle, selected in inventory-path order via `OPTIONAL_LOADING_ORDER`.
 */
type NonMappingFamily = 'data-spaces' | 'data-streams' | 'dlos' | 'dmos' | 'data-transforms';
const NON_MAPPING_FAMILY_SET: ReadonlySet<string> = new Set<NonMappingFamily>([
  'data-spaces',
  'data-streams',
  'dlos',
  'dmos',
  'data-transforms',
]);
const NON_MAPPING_FAMILIES: readonly NonMappingFamily[] = INVENTORY_PATH_FAMILIES.filter(
  (family): family is NonMappingFamily => NON_MAPPING_FAMILY_SET.has(family),
);
/** Optional families in inventory-path order: the drain's selection priority. */
const OPTIONAL_LOADING_ORDER: readonly OptionalFamily[] = INVENTORY_PATH_FAMILIES.filter(
  (family): family is OptionalFamily => isOptionalFamily(family),
);
/** Core families plus the optional family names (some join RESOURCE_FAMILIES in later phases). */
type AnyFamily = ResourceFamily | OptionalFamily;
type WarningFamily = AnyFamily | 'api-versions' | typeof STREAM_ENRICHMENT_WARNING_FAMILY;

/** One CLI call can safely carry a path of this length; cursors are opaque. */
const MAX_REST_PATH_LENGTH = 480;
const MAPPING_CONCURRENCY = 3;
const RELATIONSHIP_CONCURRENCY = 3;
/** Relationship rounds per advance before mapping/optional phases interleave again. */
const RELATIONSHIP_DRAIN_MAX_ROUNDS = 10;
/** Mapping pages drained per advance before relationship/optional phases interleave again. */
const MAPPING_DRAIN_MAX_PAGES = MAPPING_CONCURRENCY * 10;
/** Optional per-space tasks fetched per advance; the CLI layer bounds the rest. */
const OPTIONAL_TASK_CONCURRENCY = 4;
/** Optional task pages drained per advance before the next tick interleaves other work. */
const OPTIONAL_DRAIN_MAX_PAGES = OPTIONAL_TASK_CONCURRENCY * 3;
/**
 * Mapping discovery is one lookup per eligible DMO. Large orgs routinely have
 * more than 500 DMOs, so an old 500-query ceiling cut mappings off mid-org.
 * The value is now a per-advance queue size: candidates beyond it stay pending
 * work for the next poll instead of becoming a terminal gap.
 */
export const DEFAULT_MAX_MAPPING_QUERIES = 2_000;
/** Kept for sessions resumed from an older, budgeted checkpoint. */
const MAX_MAPPING_QUERY_BUDGET = 50_000;
/** Bounded count-repair passes prevent an inconsistent endpoint from looping forever. */
const MAX_EXPECTED_COUNT_RETRIES = 1;

/** Families whose continuation comes from the server (never an empty-page loop). */
const EMPTY_PAGE_STOP_FAMILIES = new Set<AnyFamily>([
  'data-spaces', 'dlos', 'data-streams', 'data-transforms', 'calculated-insights',
  // Server-paged lists: an empty page that still advertises a next page ends
  // the family after that one request instead of chasing continuations.
  'data-actions', 'data-action-targets',
]);

export { countGapTolerance } from '@dcat/core';
/**
 * Retained for state compatibility with sessions created by older bridges.
 * It no longer truncates discovery: a slow org finishes in more small batches
 * rather than silently dropping the records it has not fetched yet.
 */
export const DEFAULT_DISCOVERY_DURATION_MS = 8 * 60_000;

type ExpectedTotalSource = 'preflight' | 'response';

export interface PageRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
}

interface CursorState {
  basePath: string;
  path: string;
  paths: string[];
  cursor: string | null;
  param: string | null;
  pageIndex: number;
  total: number | null;
  expectedTotal: number | null;
  expectedTotalSource: ExpectedTotalSource | null;
  countProbeAttempts: number;
  countRetries: number;
  countMismatch: boolean;
  done: boolean;
  failed: boolean;
  degraded: boolean;
  error: string | null;
  errorStatus: RetrievalStatus;
  retried: number;
  skipped: number;
  seenKeys: Set<string>;
  /** An empty page that still advertised more results ended this family (no replay). */
  emptyPageStop?: boolean;
  /** The small reported-vs-loaded gap warning was already emitted for this cursor. */
  smallGapNoted?: boolean;
  /** Rows this cursor itself has contributed; per-task trust checks must not use family-wide counts. */
  loadedCount?: number;
  /** Stopped by a mode-switch suspension (resume reopens only these). */
  suspended?: boolean;
  /**
   * Replaced by a scoped restart while a page was still in flight. The stale
   * page must never merge: its rows would land in the fresh family's items
   * while their identity keys are recorded on this orphaned cursor, so the
   * fresh pass would append the same rows a second time.
   */
  abandoned?: boolean;
  /** Page size kept for the rest of the session after a shrink (server URLs may reset it). */
  pageLimit?: number;
  /** Consecutive clean Data Transform pages at a reduced Medium size. */
  transformCleanPages?: number;
  /** Medium page size to resume after a one-row Small fallback. */
  transformMediumLimit?: number;
  /** Data Transform rows read via the Small fallback because Medium alone overflowed. */
  transformCompactRows?: number;
  transformCompactWarned?: boolean;
}

interface FamilyState extends CursorState {
  family: NonMappingFamily;
  items: unknown[];
  relationships: RelationshipEdge[];
  relationshipIds: Set<string>;
}

interface MappingTask extends CursorState {
  dmoName: string;
}

interface MappingState extends CursorState {
  family: 'mappings';
  items: unknown[];
  tasks: MappingTask[];
  queuedDmos: Set<string>;
  failedQueries: number;
  limitHit: boolean;
}

interface RelationshipTask extends CursorState {
  dmoName: string;
}

interface RelationshipQueryState extends CursorState {
  tasks: RelationshipTask[];
  queuedDmos: Set<string>;
  edges: RelationshipEdge[];
  edgeIds: Set<string>;
  failedQueries: number;
  limitHit: boolean;
}

/** One request chain for an optional family, scoped to a single data space. */
interface OptionalTask extends CursorState {
  dataspace: string | null;
}

interface OptionalFamilyState {
  family: OptionalFamily;
  items: unknown[];
  tasks: OptionalTask[];
  /** Shared across tasks so per-space chains dedupe by identity into one list. */
  seenKeys: Set<string>;
  /** Tasks were created (core settled and the family is enabled). */
  started: boolean;
  /** The pass ended before this family started; it stays not-started. */
  abandoned?: boolean;
  /** The reported-vs-loaded gap outcome was already reported once. */
  countGapNoted?: boolean;
  /** Per-space chains skipped because their name cannot be used in a REST path. */
  skippedChains?: number;
}

export interface ProgressiveDiscoveryState {
  cli: RestClient;
  sessionId: string;
  generation: string;
  createdAt: number;
  /** Grants the same fresh window when a stopped session is resumed. */
  durationMs: number;
  deadlineAt: number;
  timedOut: boolean;
  signal?: AbortSignal;
  alias: string;
  org: OrgSummary;
  apiVersion: string | null;
  generatedAt: string;
  base: Omit<NormalizeContext, 'apiVersion' | 'endpoint'>;
  options: {
    maxPages: number;
    maxMappingQueries: number;
    maxRelationshipQueries: number;
    retry: PageRetryOptions;
    /** Settings opt-out: false means optional families issue no requests. */
    includeOptionalFamilies: boolean;
  };
  families: Record<NonMappingFamily, FamilyState>;
  optionalFamilies: Record<OptionalFamily, OptionalFamilyState>;
  streamEnrichment: { attempted: boolean };
  mappings: MappingState;
  relationshipQueries: RelationshipQueryState;
  /** First observation time per phase, so elapsed time survives page churn. */
  phaseStartedAt: Partial<Record<DiscoveryActivityPhase, string>>;
  /**
   * Suspended by a mode switch (live → demo): work stopped, rows kept, and
   * the next live request for this session resumes instead of restarting.
   */
  suspendedForModeSwitch?: boolean;
  capabilities: ApiCapability[];
  warnings: RetrievalWarning[];
  relationships: RelationshipEdge[];
  /**
   * Last derived relationship set plus the exact inputs it was derived from.
   * Recompute runs after every committed page, but during the long
   * mapping/relationship tails neither the DMO list nor either edge source
   * changes, so re-deriving and re-deduping on every page is pure O(n^2)
   * waste on large orgs. Inputs are append-only arrays replaced wholesale
   * on restart, so identity plus length identifies them exactly.
   */
  cachedRelationships?: {
    dmoItems: unknown[];
    dmoCount: number;
    confirmedEdges: RelationshipEdge[];
    confirmedCount: number;
    queriedEdges: RelationshipEdge[];
    queriedCount: number;
    relationships: RelationshipEdge[];
  };
}

export interface ProgressiveDiscoveryOptions {
  cli: RestClient;
  alias: string;
  org: OrgSummary;
  sessionId?: string;
  generation?: string;
  signal?: AbortSignal;
  maxPages?: number;
  maxMappingQueries?: number;
  maxRelationshipQueries?: number;
  maxDurationMs?: number;
  apiVersionSelection?: ApiVersionSelection;
  onApiVersionResolved?: (result: ResolvedApiVersion) => void;
  /** Called after every committed page so a caller can publish partial rows. */
  onProgress?: (state: ProgressiveDiscoveryState) => void;
  retry?: Partial<PageRetryOptions>;
  /** Settings opt-out for the optional families; default loads them. */
  includeOptionalFamilies?: boolean;
}

export interface AdvanceDiscoveryOptions {
  onProgress?: (state: ProgressiveDiscoveryState) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryOptions(overrides: Partial<PageRetryOptions> = {}): PageRetryOptions {
  return {
    maxAttempts: 3,
    baseDelayMs: 150,
    maxDelayMs: 2_000,
    sleep: defaultSleep,
    random: Math.random,
    ...overrides,
  };
}

/** Bounded retries happen per page, so a late failure never discards earlier pages. */
export async function withPageRetry<T>(
  operation: () => Promise<T>,
  options: PageRetryOptions,
): Promise<{ value: T; attempts: number; retried: boolean }> {
  const maxAttempts = Math.max(1, options.maxAttempts);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return { value: await operation(), attempts: attempt, retried: attempt > 1 };
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientRestFailure(error)) break;
      const ceiling = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
      await options.sleep(Math.max(0, Math.floor(options.random() * ceiling)));
    }
  }
  throw lastError;
}

function pushWarning(
  state: ProgressiveDiscoveryState,
  family: WarningFamily,
  code: string,
  message: string,
  severity: RetrievalWarning['severity'],
): void {
  const warning: RetrievalWarning = { family, code, message, severity };
  // Aggregate-count warnings are recomputed on every snapshot publish: keep
  // only the latest count per (family, code) instead of accumulating one
  // stale entry per recompute.
  if (code === 'ITEMS_SKIPPED' || code === 'RETRY_SUCCEEDED' || code === 'RELATIONSHIP_ITEMS_SKIPPED') {
    for (let index = state.warnings.length - 1; index >= 0; index -= 1) {
      const entry = state.warnings[index]!;
      if (entry.family === family && entry.code === code) state.warnings.splice(index, 1);
    }
  }
  const duplicate = state.warnings.some((entry) =>
    entry.family === family && entry.code === code && entry.message === message);
  if (!duplicate) state.warnings.push(warning);
}

function makeCursor(basePath: string): CursorState {
  return {
    basePath,
    path: basePath,
    paths: [basePath],
    cursor: null,
    param: null,
    pageIndex: 0,
    total: null,
    expectedTotal: null,
    expectedTotalSource: null,
    countProbeAttempts: 0,
    countRetries: 0,
    countMismatch: false,
    done: false,
    failed: false,
    degraded: false,
    error: null,
    errorStatus: 'error',
    retried: 0,
    skipped: 0,
    loadedCount: 0,
    seenKeys: new Set<string>(),
    transformCleanPages: 0,
    transformMediumLimit: DATA_TRANSFORM_PAGE_SIZE,
    transformCompactRows: 0,
  };
}

function makeFamily(family: NonMappingFamily, apiVersion: string): FamilyState {
  return {
    ...makeCursor(buildFamilyPath(family, apiVersion)),
    family,
    items: [],
    relationships: [],
    relationshipIds: new Set<string>(),
  };
}

function makeMappingTask(dmoName: string, apiVersion: string, dataspace: string | null): MappingTask {
  return { ...makeCursor(buildMappingPath(dmoName, apiVersion, dataspace)), dmoName };
}

function makeRelationshipTask(dmoName: string, apiVersion: string, dataspace: string | null): RelationshipTask {
  return { ...makeCursor(buildDmoRelationshipsPath(dmoName, apiVersion, dataspace)), dmoName };
}

function makeOptionalFamily(family: OptionalFamily): OptionalFamilyState {
  return { family, items: [], tasks: [], seenKeys: new Set<string>(), started: false };
}

function makeOptionalFamilies(): Record<OptionalFamily, OptionalFamilyState> {
  return Object.fromEntries(
    OPTIONAL_FAMILIES.map((family) => [family, makeOptionalFamily(family)]),
  ) as Record<OptionalFamily, OptionalFamilyState>;
}

interface OptionalFamilyConfig {
  normalizer: (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>;
  /** First request path for one task chain. */
  initialPath: (apiVersion: string, dataspace: string | null) => string;
  /** Data spaces this family needs one chain for; `null` entries run unscoped. */
  taskSpaces: (spaces: readonly { apiName: string; isDefault: boolean }[]) => (string | null)[];
  /** Raised CLI output cap for this family's calls, when the endpoint needs it. */
  maxOutputBytes?: number;
  /** Explicit partial message when a no-paging endpoint exceeds the output cap. */
  outputLimitMessage?: string;
}

/**
 * Per-family wiring for the optional task machinery. A family joins by
 * adding its config here once its domain family and endpoint exist.
 */
const OPTIONAL_FAMILY_CONFIG: Partial<Record<OptionalFamily, OptionalFamilyConfig>> = {
  'calculated-insights': {
    normalizer: normalizeCalculatedInsights as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion) => buildFamilyPath('calculated-insights', apiVersion),
    taskSpaces: () => [null],
  },
  segments: {
    normalizer: normalizeSegments as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion, dataspace) => buildSegmentPath(apiVersion, dataspace),
    // Always name the space (including default); fall back to unscoped only
    // when the data-spaces family returned no names.
    taskSpaces: (spaces) => (spaces.length > 0 ? spaces.map((space) => space.apiName) : [null]),
  },
  activations: {
    normalizer: normalizeActivations as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion, dataspace) => buildActivationPath(apiVersion, dataspace),
    // Unscoped first, then one chain per extra (non-default) space; rows are
    // deduped by identity across chains.
    taskSpaces: (spaces) => [null, ...extraDataSpaceNames(spaces)],
  },
  'activation-targets': {
    normalizer: normalizeActivationTargets as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion) => buildActivationTargetPath(apiVersion),
    taskSpaces: () => [null],
  },
  'identity-resolutions': {
    normalizer: normalizeIdentityResolutions as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion, dataspace) => buildIdentityResolutionPath(apiVersion, dataspace),
    taskSpaces: (spaces) => [null, ...extraDataSpaceNames(spaces)],
    outputLimitMessage: 'Identity resolution metadata is larger than one response can carry; some rulesets were not read.',
  },
  'data-graphs': {
    normalizer: normalizeDataGraphs as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion, dataspace) => buildDataGraphMetadataPath(apiVersion, dataspace),
    taskSpaces: (spaces) => (spaces.length > 0 ? spaces.map((space) => space.apiName) : [null]),
    maxOutputBytes: DATA_GRAPH_MAX_OUTPUT_BYTES,
    outputLimitMessage: 'Data graph metadata is larger than 8 MB; some graphs were not read.',
  },
  'data-actions': {
    normalizer: normalizeDataActions as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion, dataspace) => buildDataActionPath(apiVersion, dataspace),
    taskSpaces: (spaces) => (spaces.length > 0 ? spaces.map((space) => space.apiName) : [null]),
    outputLimitMessage: 'Data action metadata is larger than one response can carry; some actions were not read.',
  },
  'data-action-targets': {
    normalizer: normalizeDataActionTargets as (raw: unknown[], context: NormalizeContext) => NormalizedCollection<unknown>,
    initialPath: (apiVersion) => buildDataActionTargetPath(apiVersion),
    taskSpaces: () => [null],
    outputLimitMessage: 'Data action target metadata is larger than one response can carry; some targets were not read.',
  },
};


function makeRelationshipQueries(apiVersion: string): RelationshipQueryState {
  return {
    ...makeCursor(buildData360Path('dmos', apiVersion)),
    tasks: [],
    queuedDmos: new Set<string>(),
    edges: [],
    edgeIds: new Set<string>(),
    failedQueries: 0,
    limitHit: false,
  };
}

/** Versionless paths for catalog entries that never issued a request. */
function unavailablePath(family: AnyFamily): string {
  return `services/data${DATA360_ENDPOINT_REGISTRY[family as ResourceFamily] ?? ''}`;
}

function unavailableFamily(family: NonMappingFamily): FamilyState {
  return {
    ...makeCursor(unavailablePath(family)),
    family,
    items: [],
    relationships: [],
    relationshipIds: new Set<string>(),
  };
}

/** Only a final count greater than an exhausted page can be used as a denominator. */
function isTrustworthyExpectedTotal(total: number | null, loaded: number, hasMore: boolean): total is number {
  if (total === null) return false;
  return hasMore ? total > loaded : total >= loaded;
}

function setExpectedTotal(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  cursor: CursorState,
  total: number,
  source: ExpectedTotalSource,
  loaded: number,
  hasMore: boolean,
): void {
  if (!isTrustworthyExpectedTotal(total, loaded, hasMore)) return;
  if (cursor.expectedTotal !== null && cursor.expectedTotal !== total) {
    pushWarning(state, family, 'EXPECTED_COUNT_CHANGED',
      `Salesforce reported a new final count (${total}); progress now uses the latest value.`, 'info');
  }
  cursor.expectedTotal = total;
  cursor.expectedTotalSource = source;
}

function loadedForFamily(state: ProgressiveDiscoveryState, family: AnyFamily): number {
  if (family === 'mappings') return state.mappings.items.length;
  if (isOptionalFamily(family)) return state.optionalFamilies[family].items.length;
  return state.families[family].items.length;
}

/** The five core families settled (done or failed); optional chains may start. */
function coreSettled(state: ProgressiveDiscoveryState): boolean {
  return NON_MAPPING_FAMILIES.every((family) =>
    state.families[family].done || state.families[family].failed);
}

/**
 * Create one task per (family, data space) once the core families settle,
 * mirroring the per-DMO mapping tasks: each task owns its cursor, rows merge
 * deduped by identity, and the family reports one aggregated status.
 */
function syncOptionalTasks(state: ProgressiveDiscoveryState): void {
  if (!state.options.includeOptionalFamilies || !coreSettled(state) || !state.apiVersion) return;
  const spaces = (state.families['data-spaces'].items as Array<{ apiName?: string; isDefault?: boolean | null }>)
    .flatMap((space) => {
      const apiName = space.apiName?.trim();
      return apiName ? [{ apiName, isDefault: space.isDefault === true }] : [];
    });
  for (const family of OPTIONAL_FAMILIES) {
    const config = OPTIONAL_FAMILY_CONFIG[family];
    const optional = state.optionalFamilies[family];
    if (!config || optional.started || optional.abandoned) continue;
    const tasks: OptionalTask[] = [];
    for (const dataspace of config.taskSpaces(spaces)) {
      try {
        tasks.push({ ...makeCursor(config.initialPath(state.apiVersion!, dataspace)), dataspace });
      } catch {
        optional.skippedChains = (optional.skippedChains ?? 0) + 1;
        pushWarning(state, family, 'OPTIONAL_TASK_SKIPPED',
          `Skipped a ${family} read for data space ${dataspace ?? '(unscoped)'} because its name cannot be used safely in a REST path.`,
          'warning');
      }
    }
    optional.tasks = tasks;
    optional.started = true;
  }
}

function fetchOptionalTaskPage(
  state: ProgressiveDiscoveryState,
  family: OptionalFamily,
  task: OptionalTask,
): Promise<boolean> {
  const config = OPTIONAL_FAMILY_CONFIG[family]!;
  const optional = state.optionalFamilies[family];
  return requestPage(state, family, task, family, config.normalizer, {
    endpoint: task.basePath,
    target: optional,
    maxOutputBytes: config.maxOutputBytes,
    outputLimitMessage: config.outputLimitMessage,
  });
}

function expectedCountGap(state: ProgressiveDiscoveryState, family: NonMappingFamily): number {
  const cursor = state.families[family];
  if (cursor.failed || cursor.expectedTotal === null) return 0;
  return Math.max(0, cursor.expectedTotal - cursor.items.length);
}

function canRetryExpectedCount(state: ProgressiveDiscoveryState, family: NonMappingFamily): boolean {
  const cursor = state.families[family];
  // A small (≤1%, minimum 2) gap is on the Salesforce side: replaying the whole
  // family chases rows the server will not return. An empty-page stop is final.
  return !cursor.countMismatch && !cursor.emptyPageStop
    && cursor.countRetries < MAX_EXPECTED_COUNT_RETRIES
    && cursor.expectedTotal !== null
    && expectedCountGap(state, family) > countGapTolerance(cursor.expectedTotal);
}

/**
 * Rewind only the cursor path. Seen keys stay in place, so a replay that returns
 * the same records cannot inflate the loaded count or duplicate rows.
 */
function restartForExpectedCount(
  state: ProgressiveDiscoveryState,
  family: NonMappingFamily,
): void {
  const cursor = state.families[family];
  cursor.countRetries += 1;
  cursor.path = cursor.basePath;
  cursor.paths = [cursor.basePath];
  cursor.cursor = null;
  cursor.param = null;
  // The replay gets its own page budget: pageIndex is cumulative across the
  // session, so without this reset the cap check stops the replay after its
  // first page whenever the first pass ended at the cap.
  cursor.pageIndex = 0;
  cursor.done = false;
  cursor.degraded = false;
  pushWarning(state, family, 'EXPECTED_COUNT_RETRY',
    `Loaded ${cursor.items.length} of ${cursor.expectedTotal} ${family} records; checking the first page again.`,
    'info');
}

function finalizeExpectedCounts(state: ProgressiveDiscoveryState): void {
  for (const family of NON_MAPPING_FAMILIES) {
    const cursor = state.families[family];
    if (cursor.failed || cursor.expectedTotal === null || cursor.emptyPageStop) continue;
    if (cursor.items.length >= cursor.expectedTotal) {
      cursor.countMismatch = false;
      continue;
    }
    const gap = cursor.expectedTotal - cursor.items.length;
    if (gap <= countGapTolerance(cursor.expectedTotal)) {
      // Stay `available`: the difference is reported honestly, once per family.
      // Only note it once the family has settled; mid-load it may still close.
      if (cursor.done && !cursor.smallGapNoted) {
        cursor.smallGapNoted = true;
        pushWarning(state, family, 'EXPECTED_COUNT_SMALL_GAP',
          `Salesforce reported ${cursor.expectedTotal} but returned ${cursor.items.length} ${family} records across all pages; this small difference is on the Salesforce side.`,
          'info');
      }
      continue;
    }
    if (canRetryExpectedCount(state, family)) continue;
    // A replay may still be in flight (retries exhausted, pages outstanding):
    // settling the mismatch now would stick `degraded` even if it succeeds.
    if (!cursor.done) continue;
    if (cursor.countMismatch) continue;
    cursor.countMismatch = true;
    cursor.degraded = true;
    pushWarning(state, family, 'EXPECTED_COUNT_MISMATCH',
      `Discovery loaded ${cursor.items.length} of ${cursor.expectedTotal} reported ${family} records. Earlier results were kept.`,
      'warning');
  }
}

function contextFor(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  retrievedAt = state.generatedAt,
  endpointOverride?: string,
): NormalizeContext {
  const endpoint = endpointOverride
    ?? (family === 'mappings'
      ? state.mappings.basePath
      : isOptionalFamily(family)
        ? state.optionalFamilies[family].tasks[0]?.basePath ?? ''
        : state.families[family].basePath);
  return { ...state.base, apiVersion: state.apiVersion ?? '', endpoint, retrievedAt };
}

function contextForRelationshipTask(
  state: ProgressiveDiscoveryState,
  task: RelationshipTask,
): NormalizeContext {
  return {
    ...state.base,
    apiVersion: state.apiVersion ?? '',
    endpoint: task.basePath,
    retrievedAt: new Date().toISOString(),
  };
}

function identityFor(family: AnyFamily, item: unknown): string {
  if (family === 'mappings' && typeof item === 'object' && item !== null) {
    const record = item as Record<string, unknown>;
    const fields = Array.isArray(record.fieldMappings)
      ? record.fieldMappings.map((field) => JSON.stringify(field)).join('|')
      : '';
    // `apiName` is a label that can change between runs; the endpoints and
    // field map are the mapping's identity. Match the browser merge so chunks
    // and later generations reconcile the same row.
    return `mapping|${String(record.sourceObject ?? '')}|${String(record.targetObject ?? '')}|${fields}`;
  }
  if (family === 'data-streams' && typeof item === 'object' && item !== null) {
    // Two streams can share one API name across connectors/targets; identity
    // is name|connector|target, matching the browser merge's streamRowKey so
    // chunks and later generations reconcile the same rows.
    const record = item as Record<string, unknown>;
    const segment = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
    return `stream|${segment(record.apiName)}|${segment(record.sourceConnector)}|${segment(record.targetDlo)}`;
  }
  if (typeof item === 'object' && item !== null) {
    const record = item as Record<string, unknown>;
    // Prefixed keys (matching the browser merge) so an id can never collide
    // with another row's developer name across data spaces.
    for (const keyField of ['apiName', 'developerName', 'id', 'rulesetId', 'name'] as const) {
      const value = record[keyField];
      if (typeof value === 'string' && value) return `${keyField}:${value}`;
    }
    // Whole-row fallback for name-less rows: per-task provenance (endpoint
    // and retrieval time differ across overlapping scopes) must not split
    // the same row into two inventory entries.
    const { provenance: _provenance, ...withoutProvenance } = record;
    return JSON.stringify(withoutProvenance);
  }
  return JSON.stringify(item);
}

function mergeNormalized<T>(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  cursor: CursorState,
  normalized: NormalizedCollection<T>,
  target?: { items: unknown[]; seenKeys: Set<string> },
): void {
  // A scoped restart replaced this cursor while its page was in flight; the
  // fresh pass refetches these rows, so merging them here would duplicate.
  if (cursor.abandoned) return;
  const items = target?.items
    ?? (family === 'mappings' ? state.mappings.items : state.families[family as NonMappingFamily].items);
  // Mapping/optional pages come from several tasks, so dedupe against the
  // shared family state rather than each task's local page keys.
  const seenKeys = target?.seenKeys
    ?? (family === 'mappings' ? state.mappings.seenKeys : cursor.seenKeys);
  for (const item of normalized.items) {
    const key = identityFor(family, item);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    items.push(item);
    cursor.loadedCount = (cursor.loadedCount ?? 0) + 1;
  }
  cursor.skipped += normalized.skipped;
}

function markFailure(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  cursor: CursorState,
  error: unknown,
  prefix?: string,
): void {
  const message = safeErrorMessage(error);
  const classified = classifyRestFailure(extractHttpStatus(message), message);
  cursor.failed = true;
  cursor.error = prefix ? `${prefix} ${classified.message}` : classified.message;
  cursor.errorStatus = classified.status;
  // Optional families stay quiet on unsupported/forbidden: never degraded-looking.
  const quiet = isOptionalFamily(family)
    && (classified.status === 'unsupported' || classified.status === 'forbidden');
  pushWarning(state, family, isOutputLimitMessage(message) ? 'OUTPUT_LIMIT' : classified.status.toUpperCase(),
    cursor.error, quiet ? 'info' : classified.status === 'unsupported' ? 'warning' : 'error');
}

function stopWithWarning(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  cursor: CursorState,
  code: string,
  message: string,
): void {
  cursor.done = true;
  cursor.degraded = true;
  pushWarning(state, family, code, message, 'warning');
}

function stopFamilyCursor(
  state: ProgressiveDiscoveryState,
  family: NonMappingFamily,
  code: string,
  message: string,
): void {
  const cursor = state.families[family];
  // A family that already finished needs no interruption warning. An unmet
  // expected count is the exception: it would otherwise keep polling forever.
  if (cursor.failed || cursor.done && !canRetryExpectedCount(state, family)) return;
  stopWithWarning(state, family, cursor, code, message);
  // An unmet expected count would otherwise keep the cursor "active" even
  // though it is done, so the browser would poll a terminal session forever.
  cursor.countMismatch = true;
}

function stopMappingTasks(state: ProgressiveDiscoveryState, code: string, message: string): void {
  for (const task of state.mappings.tasks) {
    if (task.failed || task.done) continue;
    stopWithWarning(state, 'mappings', task, code, message);
    task.countMismatch = true;
  }
  state.mappings.degraded = true;
}

function stopRelationshipTasks(state: ProgressiveDiscoveryState, code: string, message: string): void {
  for (const task of state.relationshipQueries.tasks) {
    if (task.failed || task.done) continue;
    stopWithWarning(state, 'dmos', task, code, message);
    task.countMismatch = true;
  }
  state.relationshipQueries.degraded = true;
}

/** Stop one optional family: active tasks degrade; a never-started family stays not-started. */
function stopOptionalFamily(
  state: ProgressiveDiscoveryState,
  family: OptionalFamily,
  code: string,
  message: string,
): void {
  // Families join RESOURCE_FAMILIES phase by phase; never warn about one
  // that cannot be requested yet.
  if (!(RESOURCE_FAMILIES as readonly string[]).includes(family)) return;
  const optional = state.optionalFamilies[family];
  if (!optional.started) {
    if (state.options.includeOptionalFamilies && !optional.abandoned) {
      optional.abandoned = true;
      pushWarning(state, family, 'OPTIONAL_FAMILIES_NOT_LOADED',
        'Optional definitions were not loaded in this pass; refresh to load them', 'info');
    }
    return;
  }
  for (const task of optional.tasks) {
    if (task.failed || task.done) continue;
    stopWithWarning(state, family, task, code, message);
    task.countMismatch = true;
  }
}

function stopActiveCursors(state: ProgressiveDiscoveryState, code: string, message: string): void {
  for (const family of NON_MAPPING_FAMILIES) stopFamilyCursor(state, family, code, message);
  for (const family of OPTIONAL_FAMILIES) stopOptionalFamily(state, family, code, message);
  stopMappingTasks(state, code, message);
  stopRelationshipTasks(state, code, message);
  state.streamEnrichment.attempted = true;
  // An interruption is a deliberate stop: polling must settle until a caller
  // resumes. Pending candidates stay recorded so a resume can queue them again.
  state.timedOut = true;
}

/** Terminalize a discovery state after a background runner exception. */
export function interruptProgressiveDiscovery(state: ProgressiveDiscoveryState, reason: string): void {
  stopActiveCursors(state, 'DISCOVERY_INTERRUPTED', `Background discovery stopped: ${reason}`);
  recompute(state);
}

/** Quietly stop one cursor for a mode-switch suspension: done+degraded, no warning. */
function suspendCursor(cursor: CursorState): void {
  if (cursor.failed || cursor.done) return;
  cursor.done = true;
  cursor.degraded = true;
  cursor.countMismatch = true;
  cursor.suspended = true;
}

/**
 * Suspend discovery for a live → demo mode switch: rows and cursors stay,
 * work stops silently, and the state is marked so the next live request
 * resumes instead of restarting. Distinct from a failure: no warnings.
 */
export function suspendProgressiveDiscovery(state: ProgressiveDiscoveryState): void {
  state.suspendedForModeSwitch = true;
  if (!state.apiVersion || state.timedOut) return;
  for (const family of NON_MAPPING_FAMILIES) suspendCursor(state.families[family]);
  for (const task of state.mappings.tasks) suspendCursor(task);
  for (const task of state.relationshipQueries.tasks) suspendCursor(task);
  for (const family of OPTIONAL_FAMILIES) {
    const optional = state.optionalFamilies[family];
    if (!optional.started) optional.abandoned = true;
    // Suspension must not latch the count-gap verdict with mid-load numbers.
    optional.countGapNoted = false;
    for (const task of optional.tasks) suspendCursor(task);
  }
  // Only mark enrichment attempted when the streams family actually finished;
  // otherwise a resume must give enrichment another chance (never repeat a
  // completed enrichment, which would be wasted CLI calls).
  if (state.families['data-streams'].done) state.streamEnrichment.attempted = true;
  state.timedOut = true;
  recompute(state);
}

/** Resume a mode-switch suspension: reopen every degraded cursor quietly. */
export function resumeSuspendedProgressiveDiscovery(state: ProgressiveDiscoveryState): boolean {
  if (!state.suspendedForModeSwitch) return false;
  state.suspendedForModeSwitch = false;
  // Only cursors this suspension stopped reopen here; naturally terminal
  // degraded cursors (empty-page stops, continuation gaps, count mismatches)
  // stay terminal.
  const reopen = (cursor: CursorState) => {
    if (cursor.failed || !cursor.suspended) return;
    cursor.suspended = false;
    cursor.done = false;
    cursor.degraded = false;
    cursor.countMismatch = false;
  };
  for (const family of NON_MAPPING_FAMILIES) reopen(state.families[family]);
  for (const task of state.mappings.tasks) reopen(task);
  for (const task of state.relationshipQueries.tasks) reopen(task);
  for (const name of OPTIONAL_FAMILIES) {
    const optional = state.optionalFamilies[name];
    if (optional.abandoned) {
      optional.abandoned = false;
      optional.started = false;
      optional.tasks = [];
      optional.countGapNoted = false;
    }
    // Respect a live opt-out: chains stopped by flip-off stay stopped.
    if (!state.options.includeOptionalFamilies) continue;
    for (const task of optional.tasks) reopen(task);
  }
  state.timedOut = false;
  state.deadlineAt = Date.now() + state.durationMs;
  state.mappings.degraded = false;
  state.mappings.countMismatch = false;
  state.relationshipQueries.degraded = false;
  state.relationshipQueries.countMismatch = false;
  resumeProgressiveDiscovery(state);
  return true;
}

/**
 * Stop only the families a cancelled page refresh restarted. Other cursors in
 * the reused session keep running and their loaded rows stay intact.
 */
export function interruptProgressiveFamilies(
  state: ProgressiveDiscoveryState,
  families: readonly ResourceFamily[],
  reason: string,
): void {
  const scope = new Set<string>(families);
  if (scope.size === 0) return;
  const code = 'DISCOVERY_INTERRUPTED';
  const message = `Background discovery stopped: ${reason}`;
  for (const family of NON_MAPPING_FAMILIES) {
    if (scope.has(family)) stopFamilyCursor(state, family, code, message);
  }
  for (const family of OPTIONAL_FAMILIES) {
    if (scope.has(family)) stopOptionalFamily(state, family, code, message);
  }
  if (scope.has('mappings')) stopMappingTasks(state, code, message);
  if (scope.has('dmos')) stopRelationshipTasks(state, code, message);
  if (scope.has('data-streams')) state.streamEnrichment.attempted = true;
  recompute(state);
}

function notifyProgress(state: ProgressiveDiscoveryState, options: AdvanceDiscoveryOptions): void {
  recompute(state);
  options.onProgress?.(state);
}

function applyContinuation(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  cursor: CursorState,
  continuation: ReturnType<typeof extractContinuation>,
  loaded = 0,
): void {
  cursor.pageIndex += 1;
  // Optional tasks trust-check against their own rows, not the family-wide
  // deduped count another space may have already loaded.
  const trustLoaded = isOptionalFamily(family) ? (cursor.loadedCount ?? loaded) : loaded;
  if (continuation.total !== null) {
    cursor.total = Math.max(cursor.total ?? 0, continuation.total);
    if (family !== 'mappings') {
      setExpectedTotal(state, family, cursor, continuation.total, 'response', trustLoaded, continuation.hasMore);
    }
  }
  if (!continuation.hasMore) {
    cursor.done = true;
    return;
  }
  if (continuation.uncertain || (!continuation.cursor && !continuation.nextPath)) {
    stopWithWarning(state, family, cursor, 'CONTINUATION_MISSING',
      'The response reported more results but did not include a usable continuation cursor.');
    return;
  }
  const pageSize = pageSizeParamForPath(cursor.path)?.value ?? offsetPageSizeFor(family);
  const cap = effectiveMaxPages(
    state.options.maxPages,
    continuation.total ?? cursor.total ?? cursor.expectedTotal,
    pageSize,
  );
  if (cursor.pageIndex >= cap) {
    stopWithWarning(state, family, cursor, 'PAGINATION_LIMIT',
      `Pagination stopped after ${cap} page(s); results may be incomplete.`);
    return;
  }

  let nextPath = buildNextPath(cursor.path, continuation);
  if (family === 'data-transforms') {
    nextPath = adjustDataTransformNextPath(cursor, nextPath);
  } else if (continuation.nextPath && cursor.pageLimit !== undefined) {
    // A server-supplied next URL may carry the original page size; keep the
    // reduced size the session shrank to.
    nextPath = setPageSizeParam(nextPath, cursor.pageLimit) ?? nextPath;
  }
  if (continuation.nextPath && nextPath === cursor.path) {
    stopWithWarning(state, family, cursor, 'CONTINUATION_CROSS_FAMILY',
      'The response pointed to a different REST endpoint; that continuation was ignored.');
    return;
  }
  if (nextPath.length > MAX_REST_PATH_LENGTH) {
    stopWithWarning(state, family, cursor, 'CONTINUATION_TOO_LONG',
      'The continuation path exceeded the Salesforce CLI REST path limit; earlier results were kept.');
    return;
  }
  if (cursor.paths.includes(nextPath)) {
    stopWithWarning(state, family, cursor, 'CONTINUATION_LOOP',
      'Salesforce repeated a continuation cursor; earlier results were kept to avoid a duplicate-page loop.');
    return;
  }

  cursor.paths.push(nextPath);
  cursor.path = nextPath;
  cursor.cursor = continuation.cursor;
  cursor.param = continuation.param;
}

/** Offset families need a bounded first page even when Salesforce omits a next cursor. */
function continuationForFamily(
  family: AnyFamily,
  decoded: unknown,
  path: string,
  itemCount: number,
): ReturnType<typeof extractContinuation> {
  const pageSize = pageSizeForPath(family, path);
  return pageSize === null
    ? extractContinuation(decoded)
    : offsetContinuation(decoded, path, pageSize, itemCount);
}

function pageLadderFor(family: AnyFamily): readonly number[] | null {
  switch (family) {
    case 'data-spaces': return DATA_SPACE_PAGE_LADDER;
    case 'dlos': return DLO_PAGE_LADDER;
    case 'dmos': return DMO_PAGE_LADDER;
    case 'data-streams': return DATA_STREAM_PAGE_LADDER;
    case 'data-transforms': return DATA_TRANSFORM_PAGE_LADDER;
    case 'calculated-insights': return CALCULATED_INSIGHT_PAGE_LADDER;
    case 'segments': return SEGMENT_PAGE_LADDER;
    case 'activations': return ACTIVATION_PAGE_LADDER;
    case 'activation-targets': return ACTIVATION_TARGET_PAGE_LADDER;
    case 'identity-resolutions': return null;
    case 'data-graphs': return null;
    case 'data-actions': return null;
    case 'data-action-targets': return null;
    case 'mappings': return null;
  }
  return null;
}

function isTimeoutMessage(message: string): boolean {
  return /timed?\s*out|timeout/i.test(message);
}

const TIMEOUT_SHRINK_FAMILIES: readonly string[] = ['data-streams', 'dmos', 'segments', 'activations', 'activation-targets'];

/** OUTPUT_LIMIT shrinks any ladder family; timeouts shrink only where cost is per-row. */
function shrinkApplies(family: AnyFamily, message: string): boolean {
  if (pageLadderFor(family) === null) return false;
  if (isOutputLimitMessage(message)) return true;
  return isTimeoutMessage(message) && TIMEOUT_SHRINK_FAMILIES.includes(family);
}

function replaceCursorPath(cursor: CursorState, path: string): void {
  const previous = cursor.path;
  cursor.path = path;
  const index = cursor.paths.lastIndexOf(previous);
  if (index >= 0) cursor.paths[index] = path;
}

/** Retry the same offset one rung down; the reduced size is kept for the session. */
function tryShrinkPage(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  cursor: CursorState,
): boolean {
  const ladder = pageLadderFor(family);
  if (!ladder) return false;
  const shrunken = stepDownLimit(cursor.path, ladder);
  if (!shrunken) return false;
  replaceCursorPath(cursor, shrunken);
  cursor.pageLimit = pageSizeParamForPath(shrunken)?.value ?? cursor.pageLimit;
  if (family === 'data-transforms') {
    cursor.transformMediumLimit = cursor.pageLimit ?? DATA_TRANSFORM_PAGE_SIZE;
    cursor.transformCleanPages = 0;
  }
  pushWarning(state, family, 'PAGE_SIZE_REDUCED', PAGE_SIZE_REDUCED_MESSAGE, 'info');
  return true;
}

/**
 * A single Medium row that alone exceeds the output cap is read once as Small
 * for that offset only; Medium resumes at the next offset. Earlier rows stay.
 */
function tryDataTransformSmallFallback(
  state: ProgressiveDiscoveryState,
  cursor: CursorState,
): boolean {
  if (!cursor.path.includes(`filterGroup=${DATA_TRANSFORM_FILTER_GROUP}`)) return false;
  if (pageSizeParamForPath(cursor.path)?.value !== 1) return false;
  replaceCursorPath(cursor, replaceQueryParam(cursor.path, 'filterGroup', DATA_TRANSFORM_COMPACT_FILTER_GROUP));
  cursor.transformMediumLimit = 1;
  cursor.transformCleanPages = 0;
  pushWarning(state, 'data-transforms', 'PAGE_SIZE_REDUCED', PAGE_SIZE_REDUCED_MESSAGE, 'info');
  return true;
}

/**
 * After a successful Data Transform page: a Small fallback page resumes Medium
 * at the next offset, and three clean pages at a reduced Medium size grow one
 * rung back toward the default.
 */
function adjustDataTransformNextPath(cursor: CursorState, nextPath: string): string {
  if (cursor.path.includes(`filterGroup=${DATA_TRANSFORM_COMPACT_FILTER_GROUP}`)) {
    cursor.transformCleanPages = 0;
    let medium = replaceQueryParam(nextPath, 'filterGroup', DATA_TRANSFORM_FILTER_GROUP);
    medium = setPageSizeParam(medium, cursor.transformMediumLimit ?? 1) ?? medium;
    return medium;
  }
  const limit = pageSizeParamForPath(cursor.path)?.value;
  if (limit !== undefined && limit < DATA_TRANSFORM_PAGE_SIZE) {
    cursor.transformCleanPages = (cursor.transformCleanPages ?? 0) + 1;
    if (cursor.transformCleanPages >= 3) {
      cursor.transformCleanPages = 0;
      return stepUpLimit(nextPath, DATA_TRANSFORM_PAGE_LADDER) ?? nextPath;
    }
  } else {
    cursor.transformCleanPages = 0;
  }
  return nextPath;
}

interface PageRequestOptions {
  endpoint?: string;
  target?: { items: unknown[]; seenKeys: Set<string> };
  maxOutputBytes?: number;
  /** No-paging families: an output-limit failure ends the task as partial. */
  outputLimitMessage?: string;
}

async function requestPage<T>(
  state: ProgressiveDiscoveryState,
  family: AnyFamily,
  cursor: CursorState,
  label: string,
  normalize: (raw: unknown[], context: NormalizeContext) => NormalizedCollection<T>,
  pageOptions?: PageRequestOptions,
): Promise<boolean> {
  if (cursor.done || cursor.failed || cursor.abandoned) return false;
  const before = cursor.pageIndex;

  try {
    const attempt = await withPageRetry(async () => {
      const raw = await state.cli.restGet(state.alias, cursor.path, {
        signal: state.signal,
        ...(pageOptions?.maxOutputBytes !== undefined ? { maxOutputBytes: pageOptions.maxOutputBytes } : {}),
      });
      return parseJsonResponse(raw, label);
    }, state.options.retry);

    const decoded = attempt.value;
    const entries = extractCollection(decoded, label);
    const normalized = normalize(entries, contextFor(state, family, new Date().toISOString(), pageOptions?.endpoint));
    mergeNormalized(state, family, cursor, normalized, pageOptions?.target);
    if (family === 'dmos' && !cursor.abandoned) {
      const relationships = (normalized as NormalizedCollection<unknown> as NormalizedDmos).relationships ?? [];
      const familyState = state.families.dmos;
      for (const edge of relationships) {
        if (!familyState.relationshipIds.has(edge.id)) {
          familyState.relationshipIds.add(edge.id);
          familyState.relationships.push(edge);
        }
      }
    }
    if (attempt.retried) {
      cursor.retried += 1;
      pushWarning(state, family, 'RETRY_SUCCEEDED',
        `Retrieved a page after ${attempt.attempts} attempts following a transient failure.`, 'info');
    }
    if (family === 'data-transforms'
      && cursor.path.includes(`filterGroup=${DATA_TRANSFORM_COMPACT_FILTER_GROUP}`)) {
      cursor.transformCompactRows = (cursor.transformCompactRows ?? 0) + normalized.items.length;
    }
    const continuation = continuationForFamily(family, decoded, cursor.path, entries.length);
    // An empty page that still advertises more results would otherwise be
    // followed link by link to nowhere. Stop the family instead (R5).
    if (entries.length === 0 && continuation.hasMore && EMPTY_PAGE_STOP_FAMILIES.has(family)) {
      cursor.pageIndex += 1;
      if (continuation.total !== null) {
        cursor.total = Math.max(cursor.total ?? 0, continuation.total);
        if (family !== 'mappings') {
          setExpectedTotal(state, family, cursor, continuation.total,
            'response', loadedForFamily(state, family), true);
        }
      }
      cursor.done = true;
      cursor.degraded = true;
      cursor.emptyPageStop = true;
      const reported = continuation.total ?? cursor.expectedTotal ?? cursor.total;
      pushWarning(state, family, 'EMPTY_PAGE_WITH_MORE', emptyPageMessage(family, reported), 'warning');
      return true;
    }
    applyContinuation(state, family, cursor, continuation, loadedForFamily(state, family));
    return cursor.pageIndex > before || cursor.done !== false;
  } catch (error) {
    // Caller cancellation leaves the cursor pending for resume: no retry
    // value, no failure marking (mirrors the relationship-task guard).
    if (state.signal?.aborted) return true;
    if (family === 'mappings' && isMappingAbsence(error)) {
      cursor.done = true;
      return true;
    }
    const message = safeErrorMessage(error);
    // An older bridge cannot read this optional family yet: report it as
    // unsupported (quietly) with update guidance; everything else still loads.
    if (isOptionalFamily(family) && isUnsupportedBridgeOperationMessage(message)) {
      cursor.failed = true;
      cursor.error = bridgeTooOldMessage(family);
      cursor.errorStatus = 'unsupported';
      pushWarning(state, family, 'UNSUPPORTED', cursor.error, 'info');
      return true;
    }
    // No-paging optional families cannot shrink: an oversized response ends
    // the task as partial with an explicit message instead of an error.
    if (pageOptions?.outputLimitMessage && isOutputLimitMessage(message)) {
      cursor.done = true;
      cursor.degraded = true;
      pushWarning(state, family, 'OUTPUT_LIMIT', pageOptions.outputLimitMessage, 'warning');
      return true;
    }
    // The CLI size cap is a page-size problem, not a permanent gap: step the
    // ladder down and retry the same offset before reporting a failure.
    if (family === 'data-transforms' && isOutputLimitMessage(message)
      && !cursor.path.includes(`filterGroup=${DATA_TRANSFORM_COMPACT_FILTER_GROUP}`)) {
      const limit = pageSizeParamForPath(cursor.path)?.value;
      if (limit !== undefined && limit > 1 && tryShrinkPage(state, family, cursor)) return true;
      if (limit === 1 && tryDataTransformSmallFallback(state, cursor)) return true;
    } else if (shrinkApplies(family, message) && tryShrinkPage(state, family, cursor)) {
      return true;
    }
    markFailure(state, family, cursor, error);
    return true;
  }
}

function normalizerFor(family: NonMappingFamily) {
  switch (family) {
    case 'data-spaces': return normalizeDataSpaces;
    case 'dlos': return normalizeDlos;
    case 'dmos': return normalizeDmos;
    case 'data-streams': return normalizeDataStreams;
    case 'data-transforms': return normalizeDataTransforms;
  }
}

async function fetchFamilyPage(state: ProgressiveDiscoveryState, family: NonMappingFamily): Promise<boolean> {
  const cursor = state.families[family];
  const normalizer = normalizerFor(family) as (
    raw: unknown[], context: NormalizeContext,
  ) => NormalizedCollection<unknown>;
  return requestPage(state, family, cursor, family, normalizer);
}

function defaultDataspace(state: ProgressiveDiscoveryState): string | null {
  const spaces = state.families['data-spaces'].items as Array<{ apiName?: string; isDefault?: boolean | null }>;
  return spaces.find((space) => space.isDefault)?.apiName ?? spaces[0]?.apiName ?? null;
}

function pendingMappingDmos(state: ProgressiveDiscoveryState): DataModelObject[] {
  return mappingCandidateDmos(state.families.dmos.items as DataModelObject[])
    .filter((dmo) => {
      const name = dmo.apiName?.trim();
      return Boolean(name) && !state.mappings.queuedDmos.has(name);
    });
}

function pendingRelationshipDmos(state: ProgressiveDiscoveryState): DataModelObject[] {
  return mappingCandidateDmos(state.families.dmos.items as DataModelObject[])
    .filter((dmo) => {
      const name = dmo.apiName?.trim();
      return Boolean(name) && !state.relationshipQueries.queuedDmos.has(name);
    });
}

function syncMappingTasks(state: ProgressiveDiscoveryState): void {
  const dmos = state.families.dmos.items as DataModelObject[];
  const fallback = defaultDataspace(state);
  let queued = 0;
  // The option is an outstanding-query budget, not a total DMO cap: tasks
  // already in flight occupy the same slots as newly queued ones.
  const active = state.mappings.tasks.filter((task) => !task.done && !task.failed).length;
  const room = Math.max(0, state.options.maxMappingQueries - active);
  for (const dmo of mappingCandidateDmos(dmos)) {
    if (queued >= room) break;
    const name = dmo.apiName?.trim();
    if (!name || state.mappings.queuedDmos.has(name)) continue;
    state.mappings.queuedDmos.add(name);
    state.mappings.tasks.push(makeMappingTask(name, state.apiVersion ?? '', dmo.dataSpace ?? fallback));
    queued += 1;
  }
  // A queue boundary is not a gap: the remaining DMOs stay active work for the
  // next poll. The flag only describes pending work for the capability status.
  state.mappings.limitHit = pendingMappingDmos(state).length > 0;

  if (state.families.dmos.done && state.mappings.tasks.length === 0 && !state.mappings.limitHit) {
    pushWarning(state, 'mappings', 'MAPPINGS_SKIPPED',
      dmos.length === 0
        ? 'Skipped: no DMOs were found; mapping lookup requires a DMO developer name.'
        : 'Skipped: no enabled or custom DMOs were found; mapping lookup requires an eligible DMO developer name.',
      'info');
  }
}

async function fetchMappingTaskPage(state: ProgressiveDiscoveryState, task: MappingTask): Promise<boolean> {
  const before = task.pageIndex;
  const ok = await requestPage(state, 'mappings', task, 'mappings', (raw, context) =>
    normalizeMappings(raw, context) as NormalizedCollection<unknown>);
  if (!ok) return false;

  if (task.failed) {
    state.mappings.failedQueries += 1;
    const detail = task.error ?? 'Mapping lookup failed.';
    // markFailure already pushed a generic classified warning for this
    // failure; replace it with the single mapping-specific warning at the
    // classified severity (batch-engine parity), not a second error entry.
    const genericIndex = state.warnings.findIndex((warning) =>
      warning.family === 'mappings' && warning.message === detail);
    if (genericIndex >= 0) state.warnings.splice(genericIndex, 1);
    pushWarning(state, 'mappings', 'MAPPING_QUERY_FAILED',
      `Mapping lookup for DMO ${task.dmoName} failed. ${detail}`,
      task.errorStatus === 'unsupported' ? 'warning' : 'error');
  }
  if (task.retried > 0) state.mappings.retried += 1;
  state.mappings.pageIndex += task.pageIndex - before;
  state.mappings.total = Math.max(state.mappings.total ?? 0, task.total ?? 0) || state.mappings.total;
  return true;
}

function syncRelationshipTasks(state: ProgressiveDiscoveryState): void {
  // An interrupt/suspend degraded the queue: pending candidates stay pending
  // for a resume instead of being re-queued behind the stop. (Resume clears
  // the degraded flag before syncing again.)
  if (state.relationshipQueries.degraded) {
    state.relationshipQueries.limitHit = pendingRelationshipDmos(state).length > 0;
    return;
  }
  const dmos = state.families.dmos.items as DataModelObject[];
  const fallback = defaultDataspace(state);
  let queued = 0;
  const active = state.relationshipQueries.tasks.filter((task) => !task.done && !task.failed).length;
  const room = Math.max(0, state.options.maxRelationshipQueries - active);
  for (const dmo of mappingCandidateDmos(dmos)) {
    if (queued >= room) break;
    const name = dmo.apiName?.trim();
    if (!name || state.relationshipQueries.queuedDmos.has(name)) continue;
    const dataspace = dmo.dataSpace ?? fallback;
    if (!isValidDmoDeveloperName(name) || !isValidDataspace(dataspace)) {
      state.relationshipQueries.queuedDmos.add(name);
      pushWarning(state, 'dmos', 'RELATIONSHIP_QUERY_SKIPPED',
        `Relationship lookup skipped for DMO ${name}: its name or data space cannot be used safely in a REST path.`,
        'warning');
      continue;
    }
    state.relationshipQueries.queuedDmos.add(name);
    state.relationshipQueries.tasks.push(makeRelationshipTask(name, state.apiVersion ?? '', dataspace));
    queued += 1;
  }
  state.relationshipQueries.limitHit = pendingRelationshipDmos(state).length > 0;
}

async function fetchRelationshipTaskPage(
  state: ProgressiveDiscoveryState,
  task: RelationshipTask,
): Promise<boolean> {
  if (task.done || task.failed || task.abandoned) return false;
  const before = task.pageIndex;

  try {
    const attempt = await withPageRetry(async () => {
      const raw = await state.cli.restGet(state.alias, task.path, { signal: state.signal });
      return raw.trim() ? parseJsonResponse(raw, 'relationships') : [];
    }, state.options.retry);

    // A scoped restart abandoned this task while its page was in flight:
    // the fresh pass refetches, so merging here would resurrect stale edges
    // into the new relationshipQueries (mirrors mergeNormalized's guard).
    if (task.abandoned) return false;
    const decoded = attempt.value;
    const entries = extractCollection(decoded, 'relationships');
    const normalized = normalizeDmoRelationships(entries, contextForRelationshipTask(state, task));
    for (const edge of normalized.items) {
      if (!state.relationshipQueries.edgeIds.has(edge.id)) {
        state.relationshipQueries.edgeIds.add(edge.id);
        state.relationshipQueries.edges.push(edge);
      }
    }
    task.skipped += normalized.skipped;
    if (attempt.retried) {
      task.retried += 1;
      pushWarning(state, 'dmos', 'RELATIONSHIP_RETRY_SUCCEEDED',
        `Relationship lookup for DMO ${task.dmoName} succeeded after a transient retry.`, 'info');
    }
    // Relationship subresources use the same bounded offset contract as DMOs.
    // A full page with a larger total must not be mistaken for the end; the
    // page size is whatever the current (possibly shrunken) path asks for.
    const pageSize = pageSizeParamForPath(task.path)?.value ?? RELATIONSHIP_REQUEST_PAGE_SIZE;
    const continuation = offsetContinuation(decoded, task.path, pageSize, entries.length);
    applyContinuation(state, 'dmos', task, continuation);
    state.relationshipQueries.pageIndex += task.pageIndex - before;
    state.relationshipQueries.total = Math.max(state.relationshipQueries.total ?? 0, task.total ?? 0) || state.relationshipQueries.total;
    return task.pageIndex > before || task.done !== false;
  } catch (error) {
    if (task.abandoned) return false;
    // A caller abort is not a lookup failure: leave the task pending so a
    // resume can continue it instead of recording spurious failed queries.
    if (state.signal?.aborted) return true;
    const message = safeErrorMessage(error);
    if (isOutputLimitMessage(message) || isTimeoutMessage(message)) {
      const shrunken = stepDownLimit(task.path, RELATIONSHIP_PAGE_LADDER);
      if (shrunken) {
        replaceCursorPath(task, shrunken);
        task.pageLimit = pageSizeParamForPath(shrunken)?.value ?? task.pageLimit;
        pushWarning(state, 'dmos', 'PAGE_SIZE_REDUCED', PAGE_SIZE_REDUCED_MESSAGE, 'info');
        return true;
      }
    }
    task.failed = true;
    const classified = classifyRestFailure(extractHttpStatus(message), message);
    task.error = `Relationship lookup for DMO ${task.dmoName} failed. ${classified.message}`;
    task.errorStatus = classified.status;
    state.relationshipQueries.failedQueries += 1;
    pushWarning(state, 'dmos', 'RELATIONSHIP_QUERY_FAILED', task.error,
      classified.status === 'unsupported' ? 'warning' : 'error');
    return true;
  }
}

function anyActive(state: ProgressiveDiscoveryState): boolean {
  if (state.timedOut || !state.apiVersion) return false;
  return NON_MAPPING_FAMILIES.some((family) => {
    const cursor = state.families[family];
    return (!cursor.done && !cursor.failed) || canRetryExpectedCount(state, family);
  }) || pendingMappingDmos(state).length > 0
  || state.mappings.tasks.some((task) => !task.done && !task.failed)
  || pendingRelationshipDmos(state).length > 0
  || state.relationshipQueries.tasks.some((task) => !task.done && !task.failed)
  || (state.options.includeOptionalFamilies
    && OPTIONAL_FAMILIES.some((family) => {
      const optional = state.optionalFamilies[family];
      if (optional.tasks.some((task) => !task.done && !task.failed)) return true;
      // A family flipped back on after settling is pending work once core has
      // settled, even before its tasks are created on the next advance.
      return coreSettled(state) && !optional.started && !optional.abandoned
        && OPTIONAL_FAMILY_CONFIG[family] !== undefined
        && (RESOURCE_FAMILIES as readonly string[]).includes(family);
    }));
}

/**
 * Reported total for an optional family, once every disjoint task reported one.
 * Activations and Identity Resolution run an unscoped chain plus per-space
 * chains whose `dataspace` scoping is unverified, so their totals can repeat
 * the same rows; only the unscoped total is trustworthy there. Summing the
 * scopes would invent a count gap on a complete load.
 */
function optionalExpectedTotal(state: ProgressiveDiscoveryState, family: OptionalFamily): number | null {
  const tasks = state.optionalFamilies[family].tasks;
  if (tasks.length === 0) return null;
  if (family === 'activations' || family === 'identity-resolutions') {
    return tasks.find((task) => task.dataspace === null)?.expectedTotal ?? null;
  }
  if (tasks.some((task) => task.expectedTotal === null)) return null;
  return tasks.reduce((sum, task) => sum + (task.expectedTotal ?? 0), 0);
}

function optionalCountGap(state: ProgressiveDiscoveryState, family: OptionalFamily): number {
  const expected = optionalExpectedTotal(state, family);
  if (expected === null) return 0;
  return Math.max(0, expected - state.optionalFamilies[family].items.length);
}

function optionalStatus(state: ProgressiveDiscoveryState, family: OptionalFamily): ApiCapability['status'] {
  if (!state.options.includeOptionalFamilies) return 'not-started';
  const optional = state.optionalFamilies[family];
  if (!optional.started) return 'not-started';
  // Started but every chain was skipped (e.g. an unusable data-space name):
  // attempted-and-skipped is partial, never the never-started state.
  if (optional.tasks.length === 0) return (optional.skippedChains ?? 0) > 0 ? 'partial' : 'not-started';
  const failed = optional.tasks.filter((task) => task.failed);
  if (failed.length === optional.tasks.length) {
    if (optional.items.length > 0) return 'partial';
    return failed.every((task) => task.errorStatus === 'unsupported') ? 'unsupported'
      : failed.every((task) => task.errorStatus === 'forbidden') ? 'forbidden'
        : 'error';
  }
  if (failed.length > 0) return 'partial';
  if (optional.tasks.some((task) => !task.done && !task.failed)) return 'partial';
  if (optional.tasks.some((task) => task.degraded)) return 'partial';
  const expected = optionalExpectedTotal(state, family);
  if (expected !== null && optionalCountGap(state, family) > countGapTolerance(expected)) return 'partial';
  return 'available';
}

function statusForFamily(state: ProgressiveDiscoveryState, family: ResourceFamily): ApiCapability['status'] {
  if (isOptionalFamily(family)) return optionalStatus(state, family);
  if (family === 'mappings') {
    const tasks = state.mappings.tasks;
    const failed = tasks.filter((task) => task.failed);
    const active = tasks.some((task) => !task.done && !task.failed);
    if (failed.length === tasks.length && tasks.length > 0) {
      return failed.every((task) => task.errorStatus === 'unsupported') ? 'unsupported'
        : failed.every((task) => task.errorStatus === 'forbidden') ? 'forbidden'
          : 'error';
    }
    if (active || failed.length > 0 || pendingMappingDmos(state).length > 0
      || state.mappings.limitHit || state.mappings.degraded) return 'partial';
    if (tasks.length === 0) return 'not-started';
    return 'available';
  }

  const cursor = state.families[family];
  if (cursor.failed) {
    return cursor.items.length > 0 ? 'partial' : cursor.errorStatus;
  }
  if (cursor.countMismatch || canRetryExpectedCount(state, family)) return 'partial';
  if (cursor.degraded) return 'partial';
  return cursor.done ? 'available' : 'partial';
}

function messageForStatus(status: RetrievalStatus, loaded: number): string {
  switch (status) {
    case 'available': return `Retrieved ${loaded} item(s).`;
    case 'partial': return `${loaded} item(s) loaded; more results are still being retrieved.`;
    case 'forbidden': return 'Access denied. Check Data 360 permissions or API access for this user.';
    case 'unsupported': return 'This endpoint is unavailable for this org or API version.';
    case 'error': return 'Retrieval failed for this family. Earlier results were kept.';
    case 'not-started': return 'Not started.';
  }
}

function dedupeEdges(edges: RelationshipEdge[]): RelationshipEdge[] {
  const seen = new Set<string>();
  return edges.filter((edge) => {
    if (seen.has(edge.id)) return false;
    seen.add(edge.id);
    return true;
  });
}

const MAPPING_GAP_CODES = new Set([
  'MAPPING_QUERY_LIMIT',
  'MAPPING_QUERY_FAILED',
  'OUTPUT_LIMIT',
  'DISCOVERY_DEADLINE',
  'DISCOVERY_INTERRUPTED',
]);

/** Explain why mapping discovery stopped instead of repeating a generic gap. */
function mappingGapMessage(state: ProgressiveDiscoveryState, loaded: number): string {
  const warning = state.warnings.find((entry) =>
    entry.family === 'mappings' && MAPPING_GAP_CODES.has(entry.code));
  if (!warning) return `${loaded} item(s) loaded; some results may be missing.`;
  const detail = warning.message.charAt(0).toLowerCase() + warning.message.slice(1);
  const hint = warning.code === 'DISCOVERY_DEADLINE' || warning.code === 'DISCOVERY_INTERRUPTED'
    ? ' Resume loading to continue.'
    : '';
  return `${loaded} item(s) loaded; ${detail}${hint}`;
}

function coreFamilyCursor(state: ProgressiveDiscoveryState, family: ResourceFamily): FamilyState | null {
  if (family === 'mappings' || isOptionalFamily(family)) return null;
  return state.families[family];
}

function optionalEndpoint(state: ProgressiveDiscoveryState, family: OptionalFamily): string {
  const optional = state.optionalFamilies[family];
  return optional.tasks[0]?.basePath
    ?? OPTIONAL_FAMILY_CONFIG[family]?.initialPath(state.apiVersion ?? '', null)
    ?? unavailablePath(family);
}

function skippedForFamily(state: ProgressiveDiscoveryState, family: ResourceFamily): number {
  // Mapping rows arrive through per-DMO tasks, each counting its own skips;
  // the base mappings cursor never sees them.
  if (family === 'mappings') {
    return state.mappings.skipped
      + state.mappings.tasks.reduce((sum, task) => sum + task.skipped, 0);
  }
  if (isOptionalFamily(family)) {
    return state.optionalFamilies[family].tasks.reduce((sum, task) => sum + task.skipped, 0);
  }
  return state.families[family].skipped;
}

function retriedForFamily(state: ProgressiveDiscoveryState, family: ResourceFamily): number {
  if (family === 'mappings') {
    return state.mappings.tasks.reduce((count, task) => count + task.retried, 0);
  }
  if (isOptionalFamily(family)) {
    return state.optionalFamilies[family].tasks.reduce((sum, task) => sum + task.retried, 0);
  }
  return state.families[family].retried;
}

function recompute(state: ProgressiveDiscoveryState): void {
  if (!state.apiVersion) return;

  for (const warning of state.cli.drainWarnings?.() ?? []) {
    pushWarning(state, warning.family as WarningFamily, warning.code, warning.message, warning.severity);
  }

  const activePhases = new Set(currentActivityPhases(state));
  const now = new Date().toISOString();
  for (const phase of DISCOVERY_ACTIVITY_PHASES) {
    if (activePhases.has(phase)) {
      state.phaseStartedAt[phase] ??= now;
    } else {
      // A later batch of lookups is a new phase, not a continuation of a gap.
      delete state.phaseStartedAt[phase];
    }
  }

  for (const family of RESOURCE_FAMILIES) {
    const status = statusForFamily(state, family);
    const loaded = loadedForFamily(state, family);
    const optional = isOptionalFamily(family) ? state.optionalFamilies[family] : null;
    const cursorState = family === 'mappings' ? state.mappings : coreFamilyCursor(state, family);
    const degraded = cursorState ? cursorState.degraded : (optional?.tasks.some((task) => task.degraded) ?? false);
    const aggregateError = cursorState?.error
      ?? optional?.tasks.find((task) => task.failed)?.error
      ?? null;
    const skippedMappings = family === 'mappings'
      && state.families.dmos.done
      && state.mappings.tasks.length === 0;
    const degradedMessage = status === 'partial' && degraded
      ? family === 'mappings'
        ? mappingGapMessage(state, loaded)
        : `${loaded} item(s) loaded; some results may be missing.`
      : null;
    const sizeFailureMessage = aggregateError
      && (isOutputLimitMessage(aggregateError) || aggregateError === bridgeTooOldMessage(family))
      ? aggregateError
      : null;
    // A terminally failed family keeps its loaded rows as `partial`, but the
    // generic partial copy ("still being retrieved") must not claim work is
    // continuing after the session has settled as failed.
    const familyFailed = Boolean(cursorState?.failed)
      || Boolean(optional?.tasks.some((task) => task.failed));
    const failedMessage = status === 'partial' && familyFailed && loaded > 0
      ? `${loaded} item(s) loaded; loading stopped after a failure. Earlier results were kept.`
      : null;
    const endpoint = family === 'mappings'
      ? state.mappings.basePath
      : isOptionalFamily(family)
        ? optionalEndpoint(state, family)
        : coreFamilyCursor(state, family)?.basePath ?? '';
    const capability: ApiCapability = {
      family,
      status,
      endpoint,
      apiVersion: state.apiVersion,
      message: optional && !state.options.includeOptionalFamilies
        ? 'Turned off in Settings'
        : skippedMappings
          ? 'Skipped: no DMOs were found; mapping lookup requires a DMO developer name.'
          : sizeFailureMessage ?? degradedMessage ?? failedMessage ?? messageForStatus(status, loaded),
      durationMs: null,
      itemCount: loaded,
    };
    const index = state.capabilities.findIndex((entry) => entry.family === family);
    if (index >= 0) state.capabilities[index] = capability;
    else state.capabilities.push(capability);
  }

  for (const family of RESOURCE_FAMILIES) {
    const optional = isOptionalFamily(family) ? state.optionalFamilies[family] : null;
    const skipped = skippedForFamily(state, family);
    if (skipped > 0) {
      pushWarning(state, family, 'ITEMS_SKIPPED',
        `${skipped} item(s) were skipped because required identifying fields were missing.`, 'warning');
    }
    const retried = retriedForFamily(state, family);
    if (retried > 0) {
      pushWarning(state, family, 'RETRY_SUCCEEDED',
        `${retried} page(s) succeeded after a bounded transient retry.`, 'info');
    }
    // Per-space optional families report one count gap at the family level.
    if (isOptionalFamily(family) && optional?.started && optional.tasks.length > 0
      && optional.tasks.every((task) => task.done && !task.failed)
      && !optional.countGapNoted) {
      const expected = optionalExpectedTotal(state, family);
      const gap = optionalCountGap(state, family);
      if (expected !== null && gap > 0) {
        optional.countGapNoted = true;
        if (gap <= countGapTolerance(expected)) {
          pushWarning(state, family, 'EXPECTED_COUNT_SMALL_GAP',
            `Salesforce reported ${expected} but returned ${optional.items.length} ${family} records across all pages; this small difference is on the Salesforce side.`,
            'info');
        } else {
          pushWarning(state, family, 'EXPECTED_COUNT_MISMATCH',
            `Discovery loaded ${optional.items.length} of ${expected} reported ${family} records. Earlier results were kept.`,
            'warning');
        }
      }
    }
  }

  const transformCursor = state.families['data-transforms'];
  if (transformCursor.done && (transformCursor.transformCompactRows ?? 0) > 0
    && !transformCursor.transformCompactWarned) {
    transformCursor.transformCompactWarned = true;
    pushWarning(state, 'data-transforms', 'TRANSFORM_ROW_COMPACT',
      `${transformCursor.transformCompactRows} Data Transform row(s) were read with the smaller (Small) response because the full (Medium) response was too large; their definitions may be incomplete.`,
      'info');
  }

  const skippedRelationships = state.relationshipQueries.tasks.reduce((count, task) => count + task.skipped, 0);
  if (skippedRelationships > 0) {
    pushWarning(state, 'dmos', 'RELATIONSHIP_ITEMS_SKIPPED',
      `${skippedRelationships} relationship row(s) were skipped because source or target object names were missing.`,
      'warning');
  }
  if (state.relationshipQueries.tasks.some((task) => task.failed)) {
    state.families.dmos.degraded = true;
  }

  const dmoItems = state.families.dmos.items;
  const confirmedEdges = state.families.dmos.relationships;
  const queriedEdges = state.relationshipQueries.edges;
  const cache = state.cachedRelationships;
  const cacheHit = cache
    && cache.dmoItems === dmoItems && cache.dmoCount === dmoItems.length
    && cache.confirmedEdges === confirmedEdges && cache.confirmedCount === confirmedEdges.length
    && cache.queriedEdges === queriedEdges && cache.queriedCount === queriedEdges.length;
  if (cacheHit) {
    state.relationships = cache.relationships;
  } else {
    const dmoContext: NormalizeContext = {
      ...state.base,
      apiVersion: state.apiVersion,
      endpoint: state.families.dmos.basePath,
      retrievedAt: state.generatedAt,
    };
    state.relationships = dedupeEdges([
      ...confirmedEdges,
      ...queriedEdges,
      ...deriveInferredRelationships(dmoItems as DataModelObject[], dmoContext),
    ]);
    state.cachedRelationships = {
      dmoItems,
      dmoCount: dmoItems.length,
      confirmedEdges,
      confirmedCount: confirmedEdges.length,
      queriedEdges,
      queriedCount: queriedEdges.length,
      relationships: state.relationships,
    };
  }
}

/** Per-DMO lookups keep a family active without adding rows; expose that work. */
function lookupActivity(
  tasks: readonly CursorState[],
  unqueued: number,
  phase: DiscoveryActivityPhase,
  totalKnown: boolean,
  startedAt: string,
): DiscoveryActivity | null {
  const active = tasks.filter((task) => !task.done && !task.failed).length;
  // A stopped session has pending candidates but no work in flight; showing a
  // live phase there would claim progress nobody is making.
  if (active === 0) return null;
  const completed = tasks.filter((task) => task.done && !task.failed).length;
  const failed = tasks.filter((task) => task.failed).length;
  const pending = active + unqueued;
  return {
    phase,
    completed,
    pending,
    failed,
    // While DMO pages are still arriving the eligible set can grow, so a
    // denominator here would be a guess.
    total: totalKnown ? completed + pending + failed : null,
    startedAt,
  };
}

function currentActivityPhases(state: ProgressiveDiscoveryState): DiscoveryActivityPhase[] {
  const hasActive = (tasks: readonly CursorState[]) => tasks.some((task) => !task.done && !task.failed);
  const phases: DiscoveryActivityPhase[] = [];
  if (hasActive(state.mappings.tasks)) phases.push('mapping-lookups');
  if (hasActive(state.relationshipQueries.tasks)) phases.push('relationship-lookups');
  return phases;
}

function familyProgress(state: ProgressiveDiscoveryState, family: ResourceFamily): FamilyProgress {
  const capability = state.capabilities.find((entry) => entry.family === family);
  if (isOptionalFamily(family)) {
    const optional = state.optionalFamilies[family];
    const failedTask = optional.tasks.find((task) => task.failed);
    const allFailed = optional.tasks.length > 0 && optional.tasks.every((task) => task.failed);
    const status: FamilyProgressState = allFailed ? 'failed'
      : capability?.status === 'available' ? 'complete'
        : capability?.status === 'partial' ? 'partial'
          : capability?.status === 'not-started' ? 'not-started'
            : capability?.status === 'error' || capability?.status === 'forbidden' || capability?.status === 'unsupported'
              ? 'failed'
              : 'not-started';
    const pending = state.options.includeOptionalFamilies
      && Boolean(state.apiVersion)
      && !optional.started
      && !optional.abandoned;
    const hasMore = pending || optional.tasks.some((task) => !task.done && !task.failed);
    const expectedTotal = optionalExpectedTotal(state, family);
    const summedTotal = optional.tasks.length > 0 && optional.tasks.every((task) => task.total !== null)
      ? optional.tasks.reduce((sum, task) => sum + (task.total ?? 0), 0)
      : null;
    return {
      family,
      status,
      loaded: optional.items.length,
      total: summedTotal !== null && (!hasMore || summedTotal > optional.items.length) ? summedTotal : null,
      expectedTotal,
      expectedTotalSource: expectedTotal !== null ? 'response' : null,
      pagesFetched: optional.tasks.reduce((sum, task) => sum + task.pageIndex, 0),
      hasMore,
      activity: null,
      error: failedTask?.error ?? null,
      errorStatus: failedTask?.errorStatus ?? null,
    };
  }
  const relationshipFailures = family === 'dmos'
    ? state.relationshipQueries.tasks.filter((task) => task.failed)
    : [];
  const familyFailed = family === 'mappings'
    ? state.mappings.tasks.some((task) => task.failed)
    : family === 'dmos'
      ? state.families.dmos.failed
        || (relationshipFailures.length > 0
          && relationshipFailures.length === state.relationshipQueries.tasks.length)
      : state.families[family].failed;
  const status: FamilyProgressState = familyFailed ? 'failed'
    : capability?.status === 'available' ? 'complete'
      : capability?.status === 'partial' ? 'partial'
        : capability?.status === 'not-started' ? 'not-started'
          : capability?.status === 'error' || capability?.status === 'forbidden' || capability?.status === 'unsupported'
            ? 'failed'
            : capability?.status ?? 'not-started';
  const cursor = family === 'mappings' ? state.mappings : state.families[family];
  const pages = family === 'mappings'
    ? state.mappings.tasks.reduce((sum, task) => sum + task.pageIndex, 0)
    : state.families[family].pageIndex;
  const pendingMappings = family === 'mappings' ? pendingMappingDmos(state).length : 0;
  const pendingRelationships = family === 'dmos' ? pendingRelationshipDmos(state).length : 0;
  const hasMore = family === 'mappings'
    ? pendingMappings > 0 || state.mappings.tasks.some((task) => !task.done && !task.failed)
    : (!cursor.done && !cursor.failed) || canRetryExpectedCount(state, family)
      || (family === 'dmos' && (pendingRelationships > 0
        || state.relationshipQueries.tasks.some((task) => !task.done && !task.failed)));
  const failedTask = family === 'mappings'
    ? state.mappings.tasks.find((task) => task.failed)
    : relationshipFailures[0];
  const error = family === 'mappings' || family === 'dmos'
    ? failedTask?.error ?? null
    : state.families[family].error;
  const errorStatus = family === 'mappings'
    ? failedTask?.errorStatus ?? (state.mappings.failed ? state.mappings.errorStatus : null)
    : family === 'dmos'
      ? failedTask?.errorStatus ?? (state.families.dmos.failed ? state.families.dmos.errorStatus : null)
      : state.families[family].failed ? state.families[family].errorStatus : null;
  const loaded = capability?.itemCount ?? (family === 'mappings'
    ? state.mappings.items.length
    : state.families[family].items.length);
  // Some Data 360 endpoints report the current page size as `total`. A total
  // that is already exhausted while more pages remain is not a denominator;
  // exposing it would make an in-flight family look complete.
  const total = cursor.total !== null && (!hasMore || cursor.total > loaded) ? cursor.total : null;
  // A degraded DMO cursor stopped early, so neither lookup phase knows its final
  // eligible set; publishing a denominator there would be a guess.
  const dmoSetKnown = state.families.dmos.done
    && !state.families.dmos.degraded
    && !state.families.dmos.failed
    && !canRetryExpectedCount(state, 'dmos');
  const activity = family === 'mappings'
    ? lookupActivity(
      state.mappings.tasks, pendingMappings, 'mapping-lookups', dmoSetKnown,
      state.phaseStartedAt['mapping-lookups'] ?? state.generatedAt,
    )
    : family === 'dmos'
      ? lookupActivity(
        state.relationshipQueries.tasks, pendingRelationships, 'relationship-lookups', dmoSetKnown,
        state.phaseStartedAt['relationship-lookups'] ?? state.generatedAt,
      )
      : null;

  return {
    family,
    status,
    loaded,
    total,
    expectedTotal: cursor.expectedTotal,
    expectedTotalSource: cursor.expectedTotalSource,
    pagesFetched: pages,
    hasMore,
    activity,
    error,
    errorStatus,
  };
}

export function discoveryProgress(state: ProgressiveDiscoveryState): DiscoveryProgress {
  const families = RESOURCE_FAMILIES.map((family) => familyProgress(state, family));
  const active = anyActive(state);
  // Optional families never fail the session: an old bridge or an org without
  // them must not make a healthy core inventory look failed.
  const failed = families.some((entry) =>
    !isOptionalFamily(entry.family) && (entry.status === 'failed' || Boolean(entry.error)));
  const degraded = families.some((entry) => entry.status === 'partial');
  // A partial family with no active cursor is terminal: the browser must stop
  // polling even though the capability truthfully reports missing results.
  const terminal = families.every((entry) => !entry.hasMore && entry.status !== 'running');
  const sessionState: DiscoverySessionState = active ? 'running'
    : failed ? 'failed'
      : terminal ? 'complete'
        : 'partial';
  // Prefer the authoritative envelope count, then the conservative page total.
  // A page-local total is still unusable as a global denominator.
  const totals = families.map((entry) => {
    if (entry.expectedTotal !== null) return entry.expectedTotal;
    return entry.total !== null && (!entry.hasMore || entry.total > entry.loaded) ? entry.total : null;
  });
  const allTotalsKnown = totals.every((total) => total !== null);
  return {
    sessionId: state.sessionId,
    generation: state.generation,
    state: sessionState,
    loaded: families.reduce((sum, entry) => sum + entry.loaded, 0),
    total: allTotalsKnown ? totals.reduce<number>((sum, total) => sum + (total ?? 0), 0) : null,
    families,
    message: sessionState === 'failed'
      ? 'Some families stopped after a page failure. Earlier results are still available.'
      : active ? 'Loading metadata in small batches.'
        : degraded ? 'Inventory loaded with gaps. The records that loaded are still available.'
          : 'All discovered metadata is loaded.',
  };
}

export function progressiveSnapshot(state: ProgressiveDiscoveryState): InventorySnapshot {
  return validateInventorySnapshot({
    org: state.org,
    apiVersion: state.apiVersion,
    generatedAt: state.generatedAt,
    mode: 'live',
    capabilities: state.capabilities,
    dataSpaces: state.families['data-spaces'].items as InventorySnapshot['dataSpaces'],
    dlos: state.families.dlos.items as InventorySnapshot['dlos'],
    dmos: state.families.dmos.items as InventorySnapshot['dmos'],
    mappings: state.mappings.items as InventorySnapshot['mappings'],
    dataStreams: state.families['data-streams'].items as InventorySnapshot['dataStreams'],
    dataTransforms: state.families['data-transforms'].items as InventorySnapshot['dataTransforms'],
    calculatedInsights: state.optionalFamilies['calculated-insights'].items as InventorySnapshot['calculatedInsights'],
    segments: state.optionalFamilies.segments.items as InventorySnapshot['segments'],
    activations: state.optionalFamilies.activations.items as InventorySnapshot['activations'],
    activationTargets: state.optionalFamilies['activation-targets'].items as InventorySnapshot['activationTargets'],
    identityResolutions: state.optionalFamilies['identity-resolutions'].items as InventorySnapshot['identityResolutions'],
    dataGraphs: state.optionalFamilies['data-graphs'].items as InventorySnapshot['dataGraphs'],
    dataActions: state.optionalFamilies['data-actions'].items as InventorySnapshot['dataActions'],
    dataActionTargets: state.optionalFamilies['data-action-targets'].items as InventorySnapshot['dataActionTargets'],
    relationships: state.relationships,
    warnings: state.warnings,
    progress: discoveryProgress(state),
  });
}

function unavailableState(
  options: ProgressiveDiscoveryOptions,
  message: string,
  status: RetrievalStatus,
): ProgressiveDiscoveryState {
  const generatedAt = new Date().toISOString();
  const createdAt = Date.now();
  const sessionId = options.sessionId ?? `session-${Date.now().toString(36)}`;
  const generation = options.generation ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const state: ProgressiveDiscoveryState = {
    cli: options.cli,
    sessionId,
    generation,
    createdAt,
    durationMs: options.maxDurationMs ?? DEFAULT_DISCOVERY_DURATION_MS,
    deadlineAt: createdAt + (options.maxDurationMs ?? DEFAULT_DISCOVERY_DURATION_MS),
    timedOut: false,
    signal: options.signal,
    alias: options.alias,
    org: options.org,
    apiVersion: null,
    generatedAt,
    base: {
      orgId: options.org.orgId ?? options.org.alias,
      orgAlias: options.org.alias,
      retrievedAt: generatedAt,
    },
    options: {
      maxPages: options.maxPages ?? 1_000,
      maxMappingQueries: options.maxMappingQueries ?? DEFAULT_MAX_MAPPING_QUERIES,
      maxRelationshipQueries: options.maxRelationshipQueries ?? MAX_RELATIONSHIP_DMO_QUERIES,
      retry: retryOptions(options.retry),
      includeOptionalFamilies: options.includeOptionalFamilies ?? true,
    },
    families: {
      'data-spaces': unavailableFamily('data-spaces'),
      dlos: unavailableFamily('dlos'),
      dmos: unavailableFamily('dmos'),
      'data-streams': unavailableFamily('data-streams'),
      'data-transforms': unavailableFamily('data-transforms'),
    },
    optionalFamilies: makeOptionalFamilies(),
    streamEnrichment: { attempted: true },
    mappings: {
      ...makeCursor(unavailablePath('mappings')),
      family: 'mappings',
      items: [],
      tasks: [],
      queuedDmos: new Set<string>(),
      failedQueries: 0,
      limitHit: false,
      done: true,
      failed: true,
      error: message,
      errorStatus: status,
    },
    relationshipQueries: {
      ...makeCursor(unavailablePath('dmos')),
      tasks: [],
      queuedDmos: new Set<string>(),
      edges: [],
      edgeIds: new Set<string>(),
      failedQueries: 0,
      limitHit: false,
      done: true,
      failed: true,
      error: message,
      errorStatus: status,
    },
    phaseStartedAt: {},
    capabilities: [{
      family: 'api-versions',
      status,
      endpoint: buildVersionsPath(),
      apiVersion: null,
      message,
      durationMs: null,
      itemCount: null,
    }],
    warnings: [{
      family: 'api-versions',
      code: 'API_VERSION_UNAVAILABLE',
      message,
      severity: status === 'unsupported' ? 'warning' : 'error',
    }],
    relationships: [],
  };
  for (const family of RESOURCE_FAMILIES) {
    const turnedOff = isOptionalFamily(family) && options.includeOptionalFamilies === false;
    state.capabilities.push({
      family,
      status: turnedOff ? 'not-started' : status,
      endpoint: unavailablePath(family),
      apiVersion: null,
      message: turnedOff ? 'Turned off in Settings' : 'API version could not be discovered; no metadata was requested.',
      durationMs: null,
      itemCount: null,
    });
  }
  for (const family of NON_MAPPING_FAMILIES) {
    const cursor = state.families[family];
    cursor.done = true;
    cursor.failed = true;
    cursor.error = message;
    cursor.errorStatus = status;
  }
  return state;
}

/**
 * Repair a missing expected count after the first page is already visible. A
 * minimal `limit=1` request reveals a global envelope total when the real page
 * only reported its own size. One bounded probe per family keeps this honest
 * without delaying the first rows.
 */
async function probeMissingExpectedTotals(
  state: ProgressiveDiscoveryState,
  options: AdvanceDiscoveryOptions,
): Promise<void> {
  if (!state.apiVersion || state.signal?.aborted) return;
  const pending: Array<{ family: NonMappingFamily; path: string }> = [];
  for (const family of NON_MAPPING_FAMILIES) {
    const cursor = state.families[family];
    if (cursor.pageIndex === 0 || cursor.failed || cursor.expectedTotal !== null) continue;
    if (cursor.countProbeAttempts > 0) continue;
    const path = buildExpectedCountPath(family, state.apiVersion);
    if (!path) continue;
    cursor.countProbeAttempts += 1;
    pending.push({ family, path });
  }
  if (pending.length === 0) return;
  // Probes are independent one-shot reads; fetch them concurrently and apply
  // the outcomes in family order afterwards so totals, warnings and progress
  // publishes keep the sequential pass's exact order.
  type ProbeOutcome =
    | { family: NonMappingFamily; ok: true; total: number | null; entries: number; hasMore: boolean; retried: boolean }
    | { family: NonMappingFamily; ok: false; error: unknown };
  const outcomes = await Promise.all(pending.map(async ({ family, path }): Promise<ProbeOutcome> => {
    try {
      const attempt = await withPageRetry(async () => {
        const raw = await state.cli.restGet(state.alias, path, { signal: state.signal });
        return parseJsonResponse(raw, `${family} count probe`);
      }, state.options.retry);
      const decoded = attempt.value;
      const entries = extractCollection(decoded, family);
      const continuation = extractContinuation(decoded);
      return {
        family, ok: true, total: continuation.total, entries: entries.length,
        hasMore: continuation.hasMore, retried: attempt.retried,
      };
    } catch (error) {
      return { family, ok: false, error };
    }
  }));
  for (const outcome of outcomes) {
    const cursor = state.families[outcome.family];
    if (outcome.ok) {
      if (outcome.total !== null) {
        setExpectedTotal(
          state,
          outcome.family,
          cursor,
          outcome.total,
          'preflight',
          outcome.entries,
          outcome.hasMore,
        );
      }
      if (outcome.retried) {
        pushWarning(state, outcome.family, 'COUNT_PROBE_RETRY_SUCCEEDED',
          'The expected count was read after a bounded transient retry.', 'info');
      }
    } else {
      // Matching the sequential pass: a caller cancellation is not a probe
      // failure — stop applying outcomes without a warning. Successes
      // already fetched before the abort were applied above.
      if (state.signal?.aborted) return;
      pushWarning(state, outcome.family, 'COUNT_PROBE_FAILED',
        `Expected count unavailable for ${outcome.family}; progress will use batch completion. ${safeErrorMessage(outcome.error)}`,
        'info');
    }
    notifyProgress(state, options);
  }
}

/**
 * Build the versioned state without issuing family requests. A caller that owns
 * a background runner can return this immediately and publish each real page
 * as it lands instead of making the first HTTP response wait for every family.
 */
export async function initializeProgressiveDiscovery(
  options: ProgressiveDiscoveryOptions,
): Promise<ProgressiveDiscoveryState> {
  const generatedAt = new Date().toISOString();
  const createdAt = Date.now();
  const sessionId = options.sessionId ?? `session-${Date.now().toString(36)}`;
  const generation = options.generation ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const versionsPath = buildVersionsPath();
  const resolved = await resolveApiVersion(
    () => options.cli.restGet(options.alias, versionsPath, { signal: options.signal }),
    options.apiVersionSelection,
    options.onApiVersionResolved,
    options.signal,
  );
  const described = describeApiVersionResult(resolved);
  if (!resolved.apiVersion) {
    // Keep the probe's own verdict (a 403 probe is forbidden, not a generic
    // error). An available-but-empty version list has no verdict to keep.
    const status = resolved.probe.status === 'available' ? 'error' : resolved.probe.status;
    return unavailableState({ ...options, sessionId, generation }, resolved.probe.message, status);
  }
  const apiVersion = resolved.apiVersion;

  const state: ProgressiveDiscoveryState = {
    cli: options.cli,
    sessionId,
    generation,
    createdAt,
    durationMs: options.maxDurationMs ?? DEFAULT_DISCOVERY_DURATION_MS,
    deadlineAt: createdAt + (options.maxDurationMs ?? DEFAULT_DISCOVERY_DURATION_MS),
    timedOut: false,
    signal: options.signal,
    alias: options.alias,
    org: options.org,
    apiVersion,
    generatedAt,
    base: {
      orgId: options.org.orgId ?? options.org.alias,
      orgAlias: options.org.alias,
      retrievedAt: generatedAt,
    },
    options: {
      maxPages: options.maxPages ?? 1_000,
      maxMappingQueries: options.maxMappingQueries ?? DEFAULT_MAX_MAPPING_QUERIES,
      maxRelationshipQueries: options.maxRelationshipQueries ?? MAX_RELATIONSHIP_DMO_QUERIES,
      retry: retryOptions(options.retry),
      includeOptionalFamilies: options.includeOptionalFamilies ?? true,
    },
    families: {
      'data-spaces': makeFamily('data-spaces', apiVersion),
      dlos: makeFamily('dlos', apiVersion),
      dmos: makeFamily('dmos', apiVersion),
      'data-streams': makeFamily('data-streams', apiVersion),
      'data-transforms': makeFamily('data-transforms', apiVersion),
    },
    optionalFamilies: makeOptionalFamilies(),
    streamEnrichment: { attempted: false },
    mappings: {
      ...makeCursor(buildData360Path('mappings', apiVersion)),
      family: 'mappings',
      items: [],
      tasks: [],
      queuedDmos: new Set<string>(),
      failedQueries: 0,
      limitHit: false,
    },
    relationshipQueries: makeRelationshipQueries(apiVersion),
    phaseStartedAt: {},
    capabilities: [{
      family: 'api-versions',
      status: 'available',
      endpoint: versionsPath,
      apiVersion,
      message: described.message,
      durationMs: null,
      itemCount: null,
    }],
    warnings: described.warning
      ? [{
          family: 'api-versions',
          code: 'API_VERSION_PROBE_UNAVAILABLE',
          message: described.warning,
          severity: 'warning' as const,
        }]
      : [],
    relationships: [],
  };
  recompute(state);
  return state;
}

/** Convenience path for callers that want the first family pages inline. */
export async function createProgressiveDiscovery(
  options: ProgressiveDiscoveryOptions,
): Promise<ProgressiveDiscoveryState> {
  const state = await initializeProgressiveDiscovery(options);
  await advanceProgressiveDiscovery(state, { onProgress: options.onProgress });
  return state;
}

async function fetchFamilyPageWithCountRepair(
  state: ProgressiveDiscoveryState,
  family: NonMappingFamily,
): Promise<boolean> {
  const cursor = state.families[family];
  if (cursor.done && !cursor.failed && canRetryExpectedCount(state, family)) {
    restartForExpectedCount(state, family);
  }
  return fetchFamilyPage(state, family);
}

/**
 * Advance primary families first, publish after every committed page, and only
 * then spend time on per-DMO mapping/relationship lookups. A slow secondary
 * subresource must never hide pages that are already available.
 */
export async function advanceProgressiveDiscovery(
  state: ProgressiveDiscoveryState,
  options: AdvanceDiscoveryOptions = {},
): Promise<{ active: boolean; changed: boolean }> {
  if (!state.apiVersion || state.signal?.aborted || state.timedOut) {
    return { active: false, changed: false };
  }
  // A mode-switch suspension landing mid-batch must stop new CLI work in
  // later phases, not just at the next advance.
  const stopped = () => Boolean(state.timedOut || state.signal?.aborted);

  const changedFlags: boolean[] = [];
  const activeFamilies = NON_MAPPING_FAMILIES.filter((family) => {
    const cursor = state.families[family];
    return (!cursor.done && !cursor.failed) || canRetryExpectedCount(state, family);
  });
  // Families fetch concurrently (the CLI layer bounds shared reads); each
  // family commits only to its own cursor/items, progress publishes as each
  // page lands, and Promise.all preserves NON_MAPPING_FAMILIES order for the
  // changed flags. NON_MAPPING_FAMILIES is in inventory-path order, so the
  // starts enqueue in path order when the CLI lanes are contended — the
  // fetches themselves still run as one concurrent wave per tick.
  const familyResults = await Promise.all(activeFamilies.map(async (family) => {
    const result = await fetchFamilyPageWithCountRepair(state, family);
    notifyProgress(state, options);
    return result;
  }));
  changedFlags.push(...familyResults);

  const primarySettled = NON_MAPPING_FAMILIES.every((family) =>
    state.families[family].done || state.families[family].failed);
  if (primarySettled && !stopped()) {
    await probeMissingExpectedTotals(state, options);
    const repairFamilies = NON_MAPPING_FAMILIES.filter((family) => {
      const cursor = state.families[family];
      return cursor.done && !cursor.failed && canRetryExpectedCount(state, family);
    });
    const repairResults = await Promise.all(repairFamilies.map(async (family) => {
      const result = await fetchFamilyPageWithCountRepair(state, family);
      notifyProgress(state, options);
      return result;
    }));
    changedFlags.push(...repairResults);
  }

  let enrichmentChanged = false;
  // Wait for the stream family to finish so every page is enriched in one lookup.
  const streamCursor = state.families['data-streams'];
  if (!stopped() && !state.streamEnrichment.attempted && streamCursor.done && streamCursor.items.length > 0) {
    state.streamEnrichment.attempted = true;
    const enriched = await enrichStreamConnectors({
      cli: state.cli,
      alias: state.alias,
      apiVersion: state.apiVersion,
      streams: state.families['data-streams'].items as InventorySnapshot['dataStreams'],
      retrievedAt: state.generatedAt,
      signal: state.signal,
    });
    // A scoped restart replaced the streams family while enrichment was in
    // flight; assigning the stale rows into the fresh family (whose seen
    // keys are empty) would duplicate every stream on the fresh fetch.
    if (state.families['data-streams'] === streamCursor) {
      state.families['data-streams'].items = enriched.streams;
      enrichmentChanged = enriched.streams.length > 0;
      for (const warning of enriched.warnings) {
        pushWarning(
          state,
          STREAM_ENRICHMENT_WARNING_FAMILY,
          warning.code,
          warning.message,
          warning.severity,
        );
      }
    }
    notifyProgress(state, options);
  }

  // Mapping lookups depend only on DMOs already loaded, not on the DMO family
  // finishing. Start them alongside pagination so large orgs expose mappings in
  // the first batches instead of only after every DMO page has arrived. Keep
  // relationships behind primary pagination; they are numerous and would delay
  // the mapping results this change is meant to surface early.
  if (!stopped()) syncMappingTasks(state);
  // Drain a bounded number of mapping pages per advance with lane refill over
  // the tasks queued above. Lookups enqueue only after this tick's core
  // pages, so a full lane set cannot delay those pages; fetching just one
  // wave would idle lanes until the slowest lookup lands, on every tick.
  // The queue itself is not refilled mid-drain: candidates beyond the
  // outstanding-query budget stay pending for the next poll, as before.
  if (!stopped()) {
    const inFlight = new Map<MappingTask, Promise<boolean>>();
    let pages = 0;
    let announced = false;
    while (!stopped()) {
      while (inFlight.size < MAPPING_CONCURRENCY && pages + inFlight.size < MAPPING_DRAIN_MAX_PAGES) {
        const task = state.mappings.tasks.find((candidate) =>
          !candidate.done && !candidate.failed && !inFlight.has(candidate));
        if (!task) break;
        if (!announced) {
          notifyProgress(state, options);
          announced = true;
        }
        inFlight.set(task, (async () => {
          const result = await fetchMappingTaskPage(state, task);
          notifyProgress(state, options);
          return result;
        })());
      }
      if (inFlight.size === 0) break;
      const [doneTask, result] = await Promise.race(
        [...inFlight.entries()].map(async ([task, promise]) => [task, await promise] as const),
      );
      inFlight.delete(doneTask);
      pages += 1;
      changedFlags.push(result);
    }
    if (inFlight.size > 0) {
      changedFlags.push(...await Promise.all(inFlight.values()));
    }
  }

  if (primarySettled && !stopped()) {
    syncRelationshipTasks(state);
    // Drain queued relationship lookups within this advance instead of
    // pacing them one page per tick behind every other phase: a tick is
    // dominated by its slowest family fetch, which starved relationship
    // completion for long stretches on large orgs. The drain refills a lane
    // the moment a page lands (earliest queued task first, progress
    // publishing per page) instead of waiting for the slowest page in a
    // round, and stops starting new pages on cancel/suspend/interrupt so
    // mapping/optional phases still interleave between ticks. The page
    // bound per advance is unchanged.
    const maxPages = RELATIONSHIP_DRAIN_MAX_ROUNDS * RELATIONSHIP_CONCURRENCY;
    const inFlight = new Map<RelationshipTask, Promise<boolean>>();
    let pages = 0;
    let announced = false;
    while (!stopped() && !state.relationshipQueries.degraded) {
      syncRelationshipTasks(state);
      while (inFlight.size < RELATIONSHIP_CONCURRENCY && pages + inFlight.size < maxPages) {
        const task = state.relationshipQueries.tasks.find((candidate) =>
          !candidate.done && !candidate.failed && !inFlight.has(candidate));
        if (!task) break;
        if (!announced) {
          notifyProgress(state, options);
          announced = true;
        }
        inFlight.set(task, (async () => {
          const result = await fetchRelationshipTaskPage(state, task);
          notifyProgress(state, options);
          return result;
        })());
      }
      if (inFlight.size === 0) break;
      const [doneTask, result] = await Promise.race(
        [...inFlight.entries()].map(async ([task, promise]) => [task, await promise] as const),
      );
      inFlight.delete(doneTask);
      pages += 1;
      changedFlags.push(result);
    }
    // Stopped (or degraded) mid-drain: pages already started settle on their
    // own cursors exactly as they would have at a round boundary.
    if (inFlight.size > 0) {
      changedFlags.push(...await Promise.all(inFlight.values()));
    }
  }

  // Optional families start only after the core families settle; they run
  // alongside mapping/relationship lookups but never gate primarySettled.
  // An opt-out flip mid-flight takes effect here: no new chains, no fetches.
  if (primarySettled && state.options.includeOptionalFamilies && !stopped()) {
    syncOptionalTasks(state);
    // Bounded refill drain like mappings/relationships: a lane starts the
    // next optional page as soon as one lands instead of waiting for the
    // slowest page in a wave. Selection keeps inventory-path family order
    // (OPTIONAL_LOADING_ORDER), and the loop rechecks the opt-out/stop state
    // before starting each page, so a mid-flight flip-off (which marks
    // tasks done) starts nothing new.
    const inFlight = new Map<OptionalTask, Promise<boolean>>();
    let pages = 0;
    let announced = false;
    while (!stopped() && state.options.includeOptionalFamilies) {
      while (inFlight.size < OPTIONAL_TASK_CONCURRENCY && pages + inFlight.size < OPTIONAL_DRAIN_MAX_PAGES) {
        const next = OPTIONAL_LOADING_ORDER.flatMap((family) =>
          state.optionalFamilies[family].started
            ? state.optionalFamilies[family].tasks
              .filter((task) => !task.done && !task.failed && !inFlight.has(task))
              .map((task) => ({ family, task }))
            : [])[0];
        if (!next) break;
        if (!announced) {
          notifyProgress(state, options);
          announced = true;
        }
        inFlight.set(next.task, (async () => {
          const result = await fetchOptionalTaskPage(state, next.family, next.task);
          notifyProgress(state, options);
          return result;
        })());
      }
      if (inFlight.size === 0) break;
      const [doneTask, result] = await Promise.race(
        [...inFlight.entries()].map(async ([task, promise]) => [task, await promise] as const),
      );
      inFlight.delete(doneTask);
      pages += 1;
      changedFlags.push(result);
    }
    if (inFlight.size > 0) {
      changedFlags.push(...await Promise.all(inFlight.values()));
    }
  }

  const changed = changedFlags.some(Boolean) || enrichmentChanged;
  // Freshness follows the most recently loaded page, not the session start.
  if (changed) state.generatedAt = new Date().toISOString();
  finalizeExpectedCounts(state);
  notifyProgress(state, options);
  return {
    active: anyActive(state),
    changed,
  };
}

/**
 * Clear a transient failure or reopen a stopped cursor and let the background
 * worker continue. Loaded rows are never discarded, so this is safe even after
 * a deadline or a background interruption.
 */
export function resumeProgressiveDiscovery(
  state: ProgressiveDiscoveryState,
  family?: ResourceFamily,
): void {
  const clearedFamilies = new Set<string>();
  const interruptionCodes = new Set(['DISCOVERY_DEADLINE', 'DISCOVERY_INTERRUPTED']);
  const applies = (name: string) => !family || family === name;
  const interrupted = (name: string) => state.warnings.some((warning) =>
    interruptionCodes.has(warning.code) && warning.family === name);
  const reopen = (cursor: CursorState) => {
    cursor.done = false;
    cursor.failed = false;
    cursor.error = null;
    cursor.errorStatus = 'error';
    cursor.degraded = false;
    cursor.countMismatch = false;
  };
  const clearInterruption = (name: string) => {
    if (!applies(name) || !interrupted(name)) return false;
    clearedFamilies.add(name);
    return true;
  };

  for (const name of NON_MAPPING_FAMILIES) {
    if (clearInterruption(name)) reopen(state.families[name]);
    if (family && family !== name) continue;
    const cursor = state.families[name];
    // Forbidden and unsupported gaps are property of the org, not a retryable
    // failure. Clearing them would hide a real capability hole.
    if (!cursor.failed || cursor.errorStatus !== 'error') continue;
    cursor.failed = false;
    cursor.error = null;
    cursor.errorStatus = 'error';
    clearedFamilies.add(name);
  }
  for (const name of OPTIONAL_FAMILIES) {
    const optional = state.optionalFamilies[name];
    if (clearInterruption(name)) {
      if (optional.abandoned) {
        optional.abandoned = false;
        optional.started = false;
        optional.tasks = [];
      }
      for (const task of optional.tasks) {
        if (!task.failed && task.degraded) reopen(task);
      }
    }
    if (family && family !== name) continue;
    if (optional.abandoned) {
      optional.abandoned = false;
      optional.started = false;
      optional.tasks = [];
      clearedFamilies.add(name);
    }
    for (const task of optional.tasks) {
      if (!task.failed || task.errorStatus !== 'error') continue;
      task.failed = false;
      task.error = null;
      task.errorStatus = 'error';
      task.done = false;
      clearedFamilies.add(name);
    }
  }
  if (!family || family === 'mappings') {
    if (clearInterruption('mappings')) {
      for (const task of state.mappings.tasks) {
        if (!task.failed && task.degraded) reopen(task);
      }
      reopen(state.mappings);
    }
    for (const task of state.mappings.tasks) {
      if (!task.failed || task.errorStatus !== 'error') continue;
      task.failed = false;
      task.error = null;
      task.errorStatus = 'error';
      clearedFamilies.add('mappings');
    }
    if (state.mappings.failed && state.mappings.errorStatus === 'error') {
      state.mappings.failed = false;
      state.mappings.error = null;
      clearedFamilies.add('mappings');
    }
    // The query budget is a resume checkpoint, not a permanent failure.
    // `queuedDmos` remembers every DMO already paid for, so only the candidates
    // beyond the checkpoint are added; active tasks from the stopped pass reopen.
    const hitQueryLimit = state.mappings.limitHit
      || state.warnings.some((warning) => warning.family === 'mappings' && warning.code === 'MAPPING_QUERY_LIMIT');
    if (hitQueryLimit) {
      state.mappings.limitHit = false;
      state.mappings.degraded = false;
      state.mappings.done = false;
      state.mappings.failed = false;
      state.mappings.error = null;
      state.options.maxMappingQueries = Math.min(
        MAX_MAPPING_QUERY_BUDGET,
        state.options.maxMappingQueries + DEFAULT_MAX_MAPPING_QUERIES,
      );
      // Completed lookups stay in `queuedDmos` so they are never paid for
      // twice, but they must not occupy the next pass's query budget.
      state.mappings.tasks = state.mappings.tasks.filter((task) => {
        if (!task.failed) return !task.done;
        task.failed = false;
        task.error = null;
        task.errorStatus = 'error';
        return true;
      });
      clearedFamilies.add('mappings');
      syncMappingTasks(state);
    }
  }
  if (!family || family === 'dmos') {
    if (clearInterruption('dmos')) {
      for (const task of state.relationshipQueries.tasks) {
        if (!task.failed && task.degraded) reopen(task);
      }
      reopen(state.relationshipQueries);
    }
    for (const task of state.relationshipQueries.tasks) {
      if (!task.failed || task.errorStatus !== 'error') continue;
      task.failed = false;
      task.error = null;
      task.errorStatus = 'error';
      clearedFamilies.add('dmos');
    }
    if (state.relationshipQueries.failed && state.relationshipQueries.errorStatus === 'error') {
      state.relationshipQueries.failed = false;
      state.relationshipQueries.error = null;
      clearedFamilies.add('dmos');
    }
    state.relationshipQueries.failedQueries = state.relationshipQueries.tasks.filter((task) => task.failed).length;
  }
  if (clearedFamilies.has('data-streams')) {
    state.streamEnrichment.attempted = false;
  }
  const optionalNotLoaded = (name: string) => state.warnings.some((warning) =>
    warning.code === 'OPTIONAL_FAMILIES_NOT_LOADED' && warning.family === name);
  if (state.warnings.some((warning) => interruptionCodes.has(warning.code) && applies(warning.family))
    || OPTIONAL_FAMILIES.some((name) => clearedFamilies.has(name) && optionalNotLoaded(name))
    || (family !== undefined && clearedFamilies.has(family))) {
    state.timedOut = false;
    // A resume is a new attempt, not a continuation of the exhausted window.
    state.deadlineAt = Date.now() + state.durationMs;
    state.mappings.degraded = false;
    state.mappings.countMismatch = false;
    state.relationshipQueries.degraded = false;
    state.relationshipQueries.countMismatch = false;
  }
  const retryableCodes = new Set([
    'ERROR',
    'RETRY_LIMIT',
    'MAPPING_QUERY_FAILED',
    'MAPPING_QUERY_LIMIT',
    'RELATIONSHIP_QUERY_FAILED',
    'OPTIONAL_FAMILIES_NOT_LOADED',
    ...interruptionCodes,
  ]);
  state.warnings = state.warnings.filter((warning) => {
    if (warning.family === STREAM_ENRICHMENT_WARNING_FAMILY && clearedFamilies.has('data-streams')) {
      return false;
    }
    return !clearedFamilies.has(warning.family) || !retryableCodes.has(warning.code);
  });
  if (clearedFamilies.has('mappings')) delete state.phaseStartedAt['mapping-lookups'];
  if (clearedFamilies.has('dmos')) {
    delete state.phaseStartedAt['relationship-lookups'];
    state.families.dmos.degraded = false;
  }
  recompute(state);
}

/**
 * Restart only the requested families of an existing session. Loaded rows and
 * cursors for every other family stay in place, so a page refresh does not pay
 * for an unrelated CLI discovery pass or throw away metadata it already has.
 */
export function restartProgressiveDiscovery(
  state: ProgressiveDiscoveryState,
  families: readonly ResourceFamily[],
  generation = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
): void {
  const scope = new Set<string>(families);
  const apiVersion = state.apiVersion;
  // An unavailable session has no cursors to restart; the caller starts fresh.
  if (scope.size === 0 || !apiVersion) return;

  for (const family of NON_MAPPING_FAMILIES) {
    if (scope.has(family)) {
      // A page already in flight on the old cursor must not merge into the
      // fresh family when it lands (see CursorState.abandoned).
      state.families[family].abandoned = true;
      state.families[family] = makeFamily(family, apiVersion);
    }
  }
  for (const family of OPTIONAL_FAMILIES) {
    if (scope.has(family)) {
      for (const task of state.optionalFamilies[family].tasks) task.abandoned = true;
      state.optionalFamilies[family] = makeOptionalFamily(family);
    }
  }
  if (scope.has('mappings')) {
    state.mappings.abandoned = true;
    for (const task of state.mappings.tasks) task.abandoned = true;
    state.mappings = {
      ...makeCursor(buildData360Path('mappings', apiVersion)),
      family: 'mappings',
      items: [],
      tasks: [],
      queuedDmos: new Set<string>(),
      failedQueries: 0,
      limitHit: false,
    };
  }
  if (scope.has('dmos')) {
    for (const task of state.relationshipQueries.tasks) task.abandoned = true;
    state.relationshipQueries = makeRelationshipQueries(apiVersion);
    // Relationship edges are accumulated in a separate array; without clearing
    // it a fresh DMO pass would append duplicate edges to the previous ones.
    state.relationships = [];
  }
  if (scope.has('data-streams')) state.streamEnrichment.attempted = false;

  // Warnings describe the previous attempt. Clearing them for the restarted
  // families keeps a stale gap from outliving its fresh pass; global delivery
  // warnings still apply because they qualify every snapshot.
  state.warnings = state.warnings.filter((warning) => {
    if (warning.family === STREAM_ENRICHMENT_WARNING_FAMILY) return !scope.has('data-streams');
    return !scope.has(warning.family as ResourceFamily);
  });

  const now = Date.now();
  const retrievedAt = new Date(now).toISOString();
  state.generation = generation;
  state.createdAt = now;
  state.generatedAt = retrievedAt;
  state.base.retrievedAt = retrievedAt;
  state.deadlineAt = now + state.durationMs;
  state.timedOut = false;
  if (scope.has('mappings')) delete state.phaseStartedAt['mapping-lookups'];
  if (scope.has('dmos')) delete state.phaseStartedAt['relationship-lookups'];
  recompute(state);
}

/**
 * Apply a Settings opt-out change to a live session. Turning optional
 * families off abandons pending chains (reported not-started); turning them
 * back on reopens abandoned families so the next advance can start them.
 */
export function setIncludeOptionalFamilies(state: ProgressiveDiscoveryState, include: boolean | undefined): void {
  if (include === undefined || state.options.includeOptionalFamilies === include) return;
  state.options.includeOptionalFamilies = include;
  if (include) {
    for (const family of OPTIONAL_FAMILIES) {
      const optional = state.optionalFamilies[family];
      if (optional.abandoned) {
        optional.abandoned = false;
        optional.started = false;
        optional.tasks = [];
        optional.countGapNoted = false;
      }
      // Chains stopped by an earlier flip-off are done+degraded: reopen them
      // so loading resumes where it stopped instead of needing a restart.
      for (const task of optional.tasks) {
        if (!task.failed && task.done && task.degraded) {
          task.done = false;
          task.degraded = false;
          task.countMismatch = false;
        }
      }
    }
    state.warnings = state.warnings.filter((warning) =>
      !(OPTIONAL_FAMILIES.includes(warning.family as OptionalFamily)
        && warning.code === 'OPTIONAL_FAMILIES_NOT_LOADED'));
    // Reopening abandoned families after a settled pass must re-activate the
    // session: clear the stop flag and grant a fresh window, like resume.
    const hasPending = OPTIONAL_FAMILIES.some((family) => {
      const optional = state.optionalFamilies[family];
      return optional.started === false && !optional.abandoned
        && (OPTIONAL_FAMILY_CONFIG[family] !== undefined)
        && (RESOURCE_FAMILIES as readonly string[]).includes(family);
    });
    if (hasPending && state.timedOut) {
      state.timedOut = false;
      state.deadlineAt = Date.now() + state.durationMs;
    }
    if (hasPending && coreSettled(state)) syncOptionalTasks(state);
  } else {
    for (const family of OPTIONAL_FAMILIES) {
      const optional = state.optionalFamilies[family];
      if (!optional.started) {
        optional.abandoned = true;
      } else {
        // Stop in-flight chains so the family settles instead of spinning:
        // active tasks degrade; rows already loaded stay.
        for (const task of optional.tasks) {
          if (task.failed || task.done) continue;
          task.done = true;
          task.degraded = true;
          task.countMismatch = true;
        }
      }
    }
  }
  recompute(state);
}

export function isProgressiveDiscoveryActive(state: ProgressiveDiscoveryState): boolean {
  return anyActive(state);
}
