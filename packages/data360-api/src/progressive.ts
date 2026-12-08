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
import { DISCOVERY_ACTIVITY_PHASES, RESOURCE_FAMILIES } from '@dcat/core';
import { safeErrorMessage } from '@dcat/salesforce-cli';
import {
  CALCULATED_INSIGHT_BRIDGE_TOO_OLD_MESSAGE,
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
  buildData360Path,
  buildDmoRelationshipsPath,
  buildExpectedCountPath,
  buildFamilyPath,
  buildMappingPath,
  buildVersionsPath,
  CALCULATED_INSIGHT_PAGE_LADDER,
  DATA360_ENDPOINT_REGISTRY,
  DATA_SPACE_PAGE_LADDER,
  DATA_STREAM_PAGE_LADDER,
  DATA_TRANSFORM_COMPACT_FILTER_GROUP,
  DATA_TRANSFORM_FILTER_GROUP,
  DATA_TRANSFORM_PAGE_LADDER,
  DATA_TRANSFORM_PAGE_SIZE,
  DLO_PAGE_LADDER,
  DMO_PAGE_LADDER,
  isValidDataspace,
  isValidDmoDeveloperName,
  offsetPageSizeFor,
  pageSizeForPath,
  RELATIONSHIP_PAGE_LADDER,
  RELATIONSHIP_REQUEST_PAGE_SIZE,
} from './endpoints.ts';
import {
  deriveInferredRelationships,
  extractCollection,
  mappingCandidateDmos,
  normalizeDmoRelationships,
  normalizeDataSpaces,
  normalizeDataStreams,
  normalizeCalculatedInsights,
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

const NON_MAPPING_FAMILIES = [
  'data-spaces',
  'dlos',
  'dmos',
  'data-streams',
  'data-transforms',
  'calculated-insights',
] as const;
type NonMappingFamily = (typeof NON_MAPPING_FAMILIES)[number];
type WarningFamily = ResourceFamily | 'api-versions' | typeof STREAM_ENRICHMENT_WARNING_FAMILY;

/** One CLI call can safely carry a path of this length; cursors are opaque. */
const MAX_REST_PATH_LENGTH = 480;
const MAPPING_CONCURRENCY = 3;
const RELATIONSHIP_CONCURRENCY = 3;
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
const EMPTY_PAGE_STOP_FAMILIES = new Set<ResourceFamily>(['data-spaces', 'dlos', 'data-streams', 'data-transforms', 'calculated-insights']);

/** A reported-vs-loaded gap at or below this is Salesforce-side noise, not a replay trigger. */
export function countGapTolerance(expected: number): number {
  return Math.max(2, Math.ceil(expected * 0.01));
}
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
  };
  families: Record<NonMappingFamily, FamilyState>;
  streamEnrichment: { attempted: boolean };
  mappings: MappingState;
  relationshipQueries: RelationshipQueryState;
  /** First observation time per phase, so elapsed time survives page churn. */
  phaseStartedAt: Partial<Record<DiscoveryActivityPhase, string>>;
  capabilities: ApiCapability[];
  warnings: RetrievalWarning[];
  relationships: RelationshipEdge[];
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
function unavailablePath(family: ResourceFamily): string {
  return `services/data${DATA360_ENDPOINT_REGISTRY[family]}`;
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
  family: NonMappingFamily,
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

function loadedForFamily(state: ProgressiveDiscoveryState, family: ResourceFamily): number {
  return family === 'mappings'
    ? state.mappings.items.length
    : state.families[family].items.length;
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
  family: ResourceFamily,
  retrievedAt = state.generatedAt,
): NormalizeContext {
  const endpoint = family === 'mappings'
    ? state.mappings.basePath
    : state.families[family].basePath;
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

function identityFor(family: ResourceFamily, item: unknown): string {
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
  if (typeof item === 'object' && item !== null) {
    const record = item as Record<string, unknown>;
    if (typeof record.apiName === 'string' && record.apiName) return record.apiName;
    if (typeof record.id === 'string' && record.id) return record.id;
  }
  return JSON.stringify(item);
}

function mergeNormalized<T>(
  state: ProgressiveDiscoveryState,
  family: ResourceFamily,
  cursor: CursorState,
  normalized: NormalizedCollection<T>,
): void {
  const items = family === 'mappings' ? state.mappings.items : state.families[family as NonMappingFamily].items;
  // Mapping pages come from several DMO tasks, so dedupe against the shared
  // mapping state rather than each task's local page keys.
  const seenKeys = family === 'mappings' ? state.mappings.seenKeys : cursor.seenKeys;
  for (const item of normalized.items) {
    const key = identityFor(family, item);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    items.push(item);
  }
  cursor.skipped += normalized.skipped;
}

function markFailure(
  state: ProgressiveDiscoveryState,
  family: ResourceFamily,
  cursor: CursorState,
  error: unknown,
  prefix?: string,
): void {
  const message = safeErrorMessage(error);
  const classified = classifyRestFailure(extractHttpStatus(message), message);
  cursor.failed = true;
  cursor.error = prefix ? `${prefix} ${classified.message}` : classified.message;
  cursor.errorStatus = classified.status;
  pushWarning(state, family, isOutputLimitMessage(message) ? 'OUTPUT_LIMIT' : classified.status.toUpperCase(),
    cursor.error, classified.status === 'unsupported' ? 'warning' : 'error');
}

function stopWithWarning(
  state: ProgressiveDiscoveryState,
  family: ResourceFamily,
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

function stopActiveCursors(state: ProgressiveDiscoveryState, code: string, message: string): void {
  for (const family of NON_MAPPING_FAMILIES) stopFamilyCursor(state, family, code, message);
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

/**
 * Stop only the families a cancelled page refresh restarted. Other cursors in
 * the reused session keep running and their loaded rows stay intact.
 */
export function interruptProgressiveFamilies(
  state: ProgressiveDiscoveryState,
  families: readonly ResourceFamily[],
  reason: string,
): void {
  const scope = new Set(families);
  if (scope.size === 0) return;
  const code = 'DISCOVERY_INTERRUPTED';
  const message = `Background discovery stopped: ${reason}`;
  for (const family of NON_MAPPING_FAMILIES) {
    if (scope.has(family)) stopFamilyCursor(state, family, code, message);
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
  family: ResourceFamily,
  cursor: CursorState,
  continuation: ReturnType<typeof extractContinuation>,
  loaded = 0,
): void {
  cursor.pageIndex += 1;
  if (continuation.total !== null) {
    cursor.total = Math.max(cursor.total ?? 0, continuation.total);
    if (family !== 'mappings') {
      setExpectedTotal(state, family, cursor, continuation.total, 'response', loaded, continuation.hasMore);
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
  family: ResourceFamily,
  decoded: unknown,
  path: string,
  itemCount: number,
): ReturnType<typeof extractContinuation> {
  const pageSize = pageSizeForPath(family, path);
  return pageSize === null
    ? extractContinuation(decoded)
    : offsetContinuation(decoded, path, pageSize, itemCount);
}

function pageLadderFor(family: ResourceFamily): readonly number[] | null {
  switch (family) {
    case 'data-spaces': return DATA_SPACE_PAGE_LADDER;
    case 'dlos': return DLO_PAGE_LADDER;
    case 'dmos': return DMO_PAGE_LADDER;
    case 'data-streams': return DATA_STREAM_PAGE_LADDER;
    case 'data-transforms': return DATA_TRANSFORM_PAGE_LADDER;
    case 'calculated-insights': return CALCULATED_INSIGHT_PAGE_LADDER;
    case 'mappings': return null;
  }
}

function isTimeoutMessage(message: string): boolean {
  return /timed?\s*out|timeout/i.test(message);
}

/** OUTPUT_LIMIT shrinks any ladder family; timeouts shrink only where cost is per-row. */
function shrinkApplies(family: ResourceFamily, message: string): boolean {
  if (pageLadderFor(family) === null) return false;
  if (isOutputLimitMessage(message)) return true;
  return isTimeoutMessage(message) && (family === 'data-streams' || family === 'dmos');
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
  family: ResourceFamily,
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

async function requestPage<T>(
  state: ProgressiveDiscoveryState,
  family: ResourceFamily,
  cursor: CursorState,
  label: string,
  normalize: (raw: unknown[], context: NormalizeContext) => NormalizedCollection<T>,
): Promise<boolean> {
  if (cursor.done || cursor.failed) return false;
  const before = cursor.pageIndex;

  try {
    const attempt = await withPageRetry(async () => {
      const raw = await state.cli.restGet(state.alias, cursor.path, { signal: state.signal });
      return parseJsonResponse(raw, label);
    }, state.options.retry);

    const decoded = attempt.value;
    const entries = extractCollection(decoded, label);
    const normalized = normalize(entries, contextFor(state, family, new Date().toISOString()));
    mergeNormalized(state, family, cursor, normalized);
    if (family === 'dmos') {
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
          setExpectedTotal(state, family as NonMappingFamily, cursor, continuation.total,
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
    if (family === 'mappings' && isMappingAbsence(error)) {
      cursor.done = true;
      return true;
    }
    const message = safeErrorMessage(error);
    // An older bridge cannot read Calculated Insights yet: report that one
    // family as unsupported with update guidance; everything else still loads.
    if (family === 'calculated-insights' && isUnsupportedBridgeOperationMessage(message)) {
      cursor.failed = true;
      cursor.error = CALCULATED_INSIGHT_BRIDGE_TOO_OLD_MESSAGE;
      cursor.errorStatus = 'unsupported';
      pushWarning(state, family, 'UNSUPPORTED', CALCULATED_INSIGHT_BRIDGE_TOO_OLD_MESSAGE, 'warning');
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
    case 'calculated-insights': return normalizeCalculatedInsights;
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
    pushWarning(state, 'mappings', 'MAPPING_QUERY_FAILED',
      `Mapping lookup for DMO ${task.dmoName} failed. ${detail}`, 'error');
  }
  if (task.retried > 0) state.mappings.retried += 1;
  state.mappings.pageIndex += task.pageIndex - before;
  state.mappings.total = Math.max(state.mappings.total ?? 0, task.total ?? 0) || state.mappings.total;
  return true;
}

function syncRelationshipTasks(state: ProgressiveDiscoveryState): void {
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
  if (task.done || task.failed) return false;
  const before = task.pageIndex;

  try {
    const attempt = await withPageRetry(async () => {
      const raw = await state.cli.restGet(state.alias, task.path, { signal: state.signal });
      return raw.trim() ? parseJsonResponse(raw, 'relationships') : [];
    }, state.options.retry);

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
  if (state.timedOut) return false;
  return NON_MAPPING_FAMILIES.some((family) => {
    const cursor = state.families[family];
    return (!cursor.done && !cursor.failed) || canRetryExpectedCount(state, family);
  }) || pendingMappingDmos(state).length > 0
  || state.mappings.tasks.some((task) => !task.done && !task.failed)
  || pendingRelationshipDmos(state).length > 0
  || state.relationshipQueries.tasks.some((task) => !task.done && !task.failed);
}

function statusForFamily(state: ProgressiveDiscoveryState, family: ResourceFamily): ApiCapability['status'] {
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
    const loaded = family === 'mappings'
      ? state.mappings.items.length
      : state.families[family].items.length;
    const cursorState = family === 'mappings'
      ? state.mappings
      : state.families[family];
    const skippedMappings = family === 'mappings'
      && state.families.dmos.done
      && state.mappings.tasks.length === 0;
    const degradedMessage = status === 'partial' && cursorState.degraded
      ? family === 'mappings'
        ? mappingGapMessage(state, loaded)
        : `${loaded} item(s) loaded; some results may be missing.`
      : null;
    const sizeFailureMessage = cursorState.error
      && (isOutputLimitMessage(cursorState.error) || cursorState.error === CALCULATED_INSIGHT_BRIDGE_TOO_OLD_MESSAGE)
      ? cursorState.error
      : null;
    const capability: ApiCapability = {
      family,
      status,
      endpoint: family === 'mappings'
        ? state.mappings.basePath
        : state.families[family].basePath,
      apiVersion: state.apiVersion,
      message: skippedMappings
        ? 'Skipped: no DMOs were found; mapping lookup requires a DMO developer name.'
        : sizeFailureMessage ?? degradedMessage ?? messageForStatus(status, loaded),
      durationMs: null,
      itemCount: loaded,
    };
    const index = state.capabilities.findIndex((entry) => entry.family === family);
    if (index >= 0) state.capabilities[index] = capability;
    else state.capabilities.push(capability);
  }

  for (const family of RESOURCE_FAMILIES) {
    const skipped = family === 'mappings'
      ? state.mappings.skipped
      : state.families[family].skipped;
    if (skipped > 0) {
      pushWarning(state, family, 'ITEMS_SKIPPED',
        `${skipped} item(s) were skipped because required identifying fields were missing.`, 'warning');
    }
    const retried = family === 'mappings'
      ? state.mappings.tasks.reduce((count, task) => count + task.retried, 0)
      : state.families[family].retried;
    if (retried > 0) {
      pushWarning(state, family, 'RETRY_SUCCEEDED',
        `${retried} page(s) succeeded after a bounded transient retry.`, 'info');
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

  const dmoContext: NormalizeContext = {
    ...state.base,
    apiVersion: state.apiVersion,
    endpoint: state.families.dmos.basePath,
    retrievedAt: state.generatedAt,
  };
  state.relationships = dedupeEdges([
    ...state.families.dmos.relationships,
    ...state.relationshipQueries.edges,
    ...deriveInferredRelationships(state.families.dmos.items as DataModelObject[], dmoContext),
  ]);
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
  const failed = families.some((entry) => entry.status === 'failed' || Boolean(entry.error));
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
    calculatedInsights: state.families['calculated-insights'].items as InventorySnapshot['calculatedInsights'],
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
    },
    families: {
      'data-spaces': unavailableFamily('data-spaces'),
      dlos: unavailableFamily('dlos'),
      dmos: unavailableFamily('dmos'),
      'data-streams': unavailableFamily('data-streams'),
      'data-transforms': unavailableFamily('data-transforms'),
      'calculated-insights': unavailableFamily('calculated-insights'),
    },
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
    state.capabilities.push({
      family,
      status,
      endpoint: unavailablePath(family),
      apiVersion: null,
      message: 'API version could not be discovered; no metadata was requested.',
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
  for (const family of NON_MAPPING_FAMILIES) {
    const cursor = state.families[family];
    if (cursor.pageIndex === 0 || cursor.failed || cursor.expectedTotal !== null) continue;
    if (cursor.countProbeAttempts > 0) continue;
    const path = buildExpectedCountPath(family, state.apiVersion);
    if (!path) continue;
    cursor.countProbeAttempts += 1;
    try {
      const attempt = await withPageRetry(async () => {
        const raw = await state.cli.restGet(state.alias, path, { signal: state.signal });
        return parseJsonResponse(raw, `${family} count probe`);
      }, state.options.retry);
      const decoded = attempt.value;
      const entries = extractCollection(decoded, family);
      const continuation = extractContinuation(decoded);
      if (continuation.total !== null) {
        setExpectedTotal(
          state,
          family,
          cursor,
          continuation.total,
          'preflight',
          entries.length,
          continuation.hasMore,
        );
      }
      if (attempt.retried) {
        pushWarning(state, family, 'COUNT_PROBE_RETRY_SUCCEEDED',
          'The expected count was read after a bounded transient retry.', 'info');
      }
    } catch (error) {
      if (state.signal?.aborted) return;
      pushWarning(state, family, 'COUNT_PROBE_FAILED',
        `Expected count unavailable for ${family}; progress will use batch completion. ${safeErrorMessage(error)}`,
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
  );
  const described = describeApiVersionResult(resolved);
  if (!resolved.apiVersion) {
    const status = resolved.probe.status === 'unsupported' ? 'unsupported' : 'error';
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
    },
    families: {
      'data-spaces': makeFamily('data-spaces', apiVersion),
      dlos: makeFamily('dlos', apiVersion),
      dmos: makeFamily('dmos', apiVersion),
      'data-streams': makeFamily('data-streams', apiVersion),
      'data-transforms': makeFamily('data-transforms', apiVersion),
      'calculated-insights': makeFamily('calculated-insights', apiVersion),
    },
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

  const changedFlags: boolean[] = [];
  const activeFamilies = NON_MAPPING_FAMILIES.filter((family) => {
    const cursor = state.families[family];
    return (!cursor.done && !cursor.failed) || canRetryExpectedCount(state, family);
  });
  // Families fetch concurrently (the CLI layer bounds shared reads); each
  // family commits only to its own cursor/items, progress publishes as each
  // page lands, and Promise.all preserves NON_MAPPING_FAMILIES order for the
  // changed flags.
  const familyResults = await Promise.all(activeFamilies.map(async (family) => {
    const result = await fetchFamilyPageWithCountRepair(state, family);
    notifyProgress(state, options);
    return result;
  }));
  changedFlags.push(...familyResults);

  const primarySettled = NON_MAPPING_FAMILIES.every((family) =>
    state.families[family].done || state.families[family].failed);
  if (primarySettled) {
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
  if (!state.streamEnrichment.attempted && streamCursor.done && streamCursor.items.length > 0) {
    state.streamEnrichment.attempted = true;
    const enriched = await enrichStreamConnectors({
      cli: state.cli,
      alias: state.alias,
      apiVersion: state.apiVersion,
      streams: state.families['data-streams'].items as InventorySnapshot['dataStreams'],
      retrievedAt: state.generatedAt,
    });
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
    notifyProgress(state, options);
  }

  // Mapping lookups depend only on DMOs already loaded, not on the DMO family
  // finishing. Start them alongside pagination so large orgs expose mappings in
  // the first batches instead of only after every DMO page has arrived. Keep
  // relationships behind primary pagination; they are numerous and would delay
  // the mapping results this change is meant to surface early.
  syncMappingTasks(state);
  const tasks = state.mappings.tasks
    .filter((task) => !task.done && !task.failed)
    .slice(0, primarySettled ? MAPPING_CONCURRENCY : 1);
  if (tasks.length > 0) notifyProgress(state, options);
  const taskResults = await Promise.all(tasks.map(async (task) => {
    const result = await fetchMappingTaskPage(state, task);
    notifyProgress(state, options);
    return result;
  }));
  changedFlags.push(...taskResults);

  if (primarySettled) {
    syncRelationshipTasks(state);
    const relationshipTasks = state.relationshipQueries.tasks
      .filter((task) => !task.done && !task.failed)
      .slice(0, RELATIONSHIP_CONCURRENCY);
    if (relationshipTasks.length > 0) notifyProgress(state, options);
    const relationshipResults = await Promise.all(relationshipTasks.map(async (task) => {
      const result = await fetchRelationshipTaskPage(state, task);
      notifyProgress(state, options);
      return result;
    }));
    changedFlags.push(...relationshipResults);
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
  if (state.warnings.some((warning) => interruptionCodes.has(warning.code) && applies(warning.family))) {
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
  const scope = new Set(families);
  const apiVersion = state.apiVersion;
  // An unavailable session has no cursors to restart; the caller starts fresh.
  if (scope.size === 0 || !apiVersion) return;

  for (const family of NON_MAPPING_FAMILIES) {
    if (scope.has(family)) state.families[family] = makeFamily(family, apiVersion);
  }
  if (scope.has('mappings')) {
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

export function isProgressiveDiscoveryActive(state: ProgressiveDiscoveryState): boolean {
  return anyActive(state);
}
