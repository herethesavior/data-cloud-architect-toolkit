import type {
  Activation,
  ActivationTarget,

  ApiCapability,
  ApiVersionSelection,
  CalculatedInsight,
  DataAction,
  DataActionTarget,
  DataGraph,
  DataMapping,
  IdentityResolution,
  InventorySnapshot,
  OrgSummary,
  RelationshipEdge,
  ResourceFamily,
  RetrievalWarning,
  Segment,
} from '@dcat/core';
import { RESOURCE_FAMILIES, inventorySnapshotSchema, isOptionalFamily } from '@dcat/core';
import { CliError, safeErrorMessage } from '@dcat/salesforce-cli';
import {
  bridgeTooOldMessage,
  classifyRestFailure,
  extractHttpStatus,
  isOutputLimitMessage,
  isUnsupportedBridgeOperationMessage,
} from './capabilities.ts';
import { enrichStreamConnectors } from './connectors.ts';
import {
  ACTIVATION_PAGE_SIZE,
  ACTIVATION_TARGET_PAGE_SIZE,
  buildActivationPath,
  buildActivationTargetPath,
  buildDataActionPath,
  buildDataActionTargetPath,
  buildData360Path,
  buildDataGraphMetadataPath,
  buildDmoRelationshipsPath,
  buildIdentityResolutionPath,
  buildSegmentPath,
  buildFamilyPath,
  buildMappingPath,
  buildVersionsPath,
  DATA360_ENDPOINT_REGISTRY,
  ACTIVATION_PAGE_LADDER,
  ACTIVATION_TARGET_PAGE_LADDER,
  CALCULATED_INSIGHT_PAGE_LADDER,
  DATA_GRAPH_MAX_OUTPUT_BYTES,
  DATA_SPACE_PAGE_LADDER,
  DATA_STREAM_PAGE_LADDER,
  DATA_TRANSFORM_COMPACT_FILTER_GROUP,
  DATA_TRANSFORM_FILTER_GROUP,
  DATA_TRANSFORM_PAGE_LADDER,
  DATA_TRANSFORM_PAGE_SIZE,
  DLO_PAGE_LADDER,
  DMO_PAGE_LADDER,
  extraDataSpaceNames,
  isValidDataspace,
  isValidDmoDeveloperName,
  offsetPageSizeFor,
  SEGMENT_PAGE_SIZE,
  RELATIONSHIP_PAGE_LADDER,
  RELATIONSHIP_REQUEST_PAGE_SIZE,
  SEGMENT_PAGE_LADDER,
} from './endpoints.ts';
import {
  deriveInferredRelationships,
  extractCollection,
  isRecord,
  normalizeActivationTargets,
  normalizeActivations,
  normalizeCalculatedInsights,
  normalizeDataActions,
  normalizeDataActionTargets,
  normalizeDataGraphs,
  normalizeIdentityResolutions,
  normalizeSegments,
  normalizeDmoRelationships,
  normalizeDataSpaces,
  normalizeDataStreams,
  normalizeDataTransforms,
  normalizeDlos,
  normalizeDmos,
  normalizeMappings,
  parseJsonResponse,
  mappingCandidateDmos,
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

// A high safety ceiling rather than a result limit. Progressive discovery uses
// checkpoints and stops on exhaustion; this only guards against a looping token.
export const DEFAULT_MAX_PAGES = 1_000;
export const MAX_MAPPING_DMO_QUERIES = 500;
export const MAX_RELATIONSHIP_DMO_QUERIES = 500;

/** Minimal surface the discovery layer needs; the CLI adapter satisfies it. */
export interface RestClient {
  restGet(alias: string, path: string, options?: { signal?: AbortSignal; maxOutputBytes?: number }): Promise<string>;
  /** Warnings raised below this layer (e.g. the CLI concurrency fallback). */
  drainWarnings?: () => RetrievalWarning[];
}

export interface DiscoverOptions {
  cli: RestClient;
  alias: string;
  org: OrgSummary;
  maxPages?: number;
  apiVersionSelection?: ApiVersionSelection;
  onApiVersionResolved?: (result: ResolvedApiVersion) => void;
  /** Settings opt-out for the optional families; default loads them. */
  includeOptionalFamilies?: boolean;
}

export { extractHttpStatus } from './capabilities.ts';

/** Backward-compatible helper for callers that only need the opaque cursor. */
export function extractContinuationToken(value: unknown): string | null {
  const continuation = extractContinuation(value);
  return continuation.cursor ?? continuation.nextPath;
}

/**
 * A mapping lookup with a valid DMO name can return NOT_FOUND when that DMO has
 * no object-source-target maps. That is an empty result, not a failed family.
 */
export function isMappingAbsence(error: unknown): boolean {
  const message = safeErrorMessage(error);
  return /\bNOT_FOUND\b/i.test(message)
    && /object\s+source\s+target\s+map|no\s+mappings?\s+(?:found|for)|not\s+found\s+for\s+the\s+given\s+target\s+object/i.test(message);
}

export interface FetchedCollection {
  entries: unknown[];
  warnings: string[];
}

function ladderForLabel(label: string, path: string): readonly number[] | null {
  switch (label) {
    case 'data-spaces': return DATA_SPACE_PAGE_LADDER;
    case 'dlos': return DLO_PAGE_LADDER;
    case 'dmos': return DMO_PAGE_LADDER;
    case 'data-streams': return DATA_STREAM_PAGE_LADDER;
    case 'data-transforms': return DATA_TRANSFORM_PAGE_LADDER;
    case 'calculated-insights': return CALCULATED_INSIGHT_PAGE_LADDER;
    case 'segments': return SEGMENT_PAGE_LADDER;
    case 'activations': return ACTIVATION_PAGE_LADDER;
    case 'activation-targets': return ACTIVATION_TARGET_PAGE_LADDER;
    case 'relationships': return RELATIONSHIP_PAGE_LADDER;
    default: break;
  }
  if (path.includes('/activation-targets')) return ACTIVATION_TARGET_PAGE_LADDER;
  if (path.includes('/activations')) return ACTIVATION_PAGE_LADDER;
  if (path.includes('/segments')) return SEGMENT_PAGE_LADDER;
  if (path.includes('/data-streams')) return DATA_STREAM_PAGE_LADDER;
  if (path.includes('/data-transforms')) return DATA_TRANSFORM_PAGE_LADDER;
  if (path.includes('/data-lake-objects')) return DLO_PAGE_LADDER;
  if (path.includes('/data-spaces')) return DATA_SPACE_PAGE_LADDER;
  if (path.includes('/relationships')) return RELATIONSHIP_PAGE_LADDER;
  if (path.includes('/data-model-objects')) return DMO_PAGE_LADDER;
  return null;
}

/** Recovery notices (page shrink, one-row Small fallback) are info, not gaps. */
export function fetchWarningSeverity(message: string): RetrievalWarning['severity'] {
  if (message.startsWith('Page size was reduced')) return 'info';
  if (/^\d+ Data Transform row\(s\) were read with the smaller/.test(message)) return 'info';
  return 'warning';
}

/** Map a fetchCollection warning string back to its structured warning code. */
export function fetchWarningCode(
  message: string,
  paginationCode = 'PAGINATION_LIMIT',
  missingCode = 'CONTINUATION_MISSING',
): string {
  if (message.startsWith('Pagination stopped')) return paginationCode;
  if (message.startsWith('Salesforce repeated a continuation')) return 'CONTINUATION_LOOP';
  if (message.startsWith('The continuation path exceeded')) return 'CONTINUATION_TOO_LONG';
  if (/^Salesforce reported \d+ result/.test(message)) return 'COUNT_MISMATCH';
  if (message.startsWith('Salesforce reports') || message.startsWith('Salesforce returned an empty page')) {
    return 'EMPTY_PAGE_WITH_MORE';
  }
  if (message.startsWith('Page size was reduced')) return 'PAGE_SIZE_REDUCED';
  if (/^\d+ Data Transform row\(s\) were read with the smaller/.test(message)) return 'TRANSFORM_ROW_COMPACT';
  return missingCode;
}

export async function fetchCollection(
  cli: RestClient,
  alias: string,
  path: string,
  label: string,
  maxPages: number,
  offsetPageSize?: number,
  allowEmptyBody = false,
  extraEnvelopeKeys: readonly string[] = [],
  maxOutputBytes?: number,
  signal?: AbortSignal,
): Promise<FetchedCollection> {
  const entries: unknown[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const visitedPaths = new Set<string>([path]);
  let finishedNaturally = false;
  let requestPath = path;
  let pages = 0;
  let knownTotal: number | null = null;
  let reducedLimit: number | undefined;
  let reducedWarned = false;
  let compactRows = 0;
  let transformCleanPages = 0;
  let transformMediumLimit = pageSizeParamForPath(path)?.value ?? DATA_TRANSFORM_PAGE_SIZE;
  const noteReduced = () => {
    if (!reducedWarned) {
      reducedWarned = true;
      warnings.push(PAGE_SIZE_REDUCED_MESSAGE);
    }
  };

  for (;;) {
    const currentPageSize = pageSizeParamForPath(requestPath)?.value ?? offsetPageSize ?? null;
    if (pages >= effectiveMaxPages(maxPages, knownTotal, currentPageSize)) break;

    let raw: string;
    try {
      raw = maxOutputBytes !== undefined || signal !== undefined
        ? await cli.restGet(alias, requestPath, {
            ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
            ...(signal !== undefined ? { signal } : {}),
          })
        : await cli.restGet(alias, requestPath);
    } catch (error) {
      const message = safeErrorMessage(error);
      const outputLimit = isOutputLimitMessage(message);
      const timedOut = /timed?\s*out|timeout/i.test(message);
      const timeoutFamily = label === 'data-streams' || label === 'dmos' || label === 'relationships'
        || label === 'segments' || label === 'activations' || label === 'activation-targets';
      const ladder = ladderForLabel(label, requestPath);
      if (ladder && (outputLimit || (timedOut && timeoutFamily))) {
        const isSmallTransform = label === 'data-transforms'
          && requestPath.includes(`filterGroup=${DATA_TRANSFORM_COMPACT_FILTER_GROUP}`);
        if (label === 'data-transforms' && outputLimit && !isSmallTransform) {
          const limit = pageSizeParamForPath(requestPath)?.value;
          if (limit !== undefined && limit > 1) {
            const shrunken = stepDownLimit(requestPath, ladder);
            if (shrunken) {
              requestPath = shrunken;
              reducedLimit = pageSizeParamForPath(shrunken)?.value ?? reducedLimit;
              transformMediumLimit = reducedLimit ?? transformMediumLimit;
              transformCleanPages = 0;
              noteReduced();
              continue;
            }
          } else if (limit === 1) {
            // One Medium row alone overflows: read just that row as Small.
            requestPath = replaceQueryParam(requestPath, 'filterGroup', DATA_TRANSFORM_COMPACT_FILTER_GROUP);
            transformMediumLimit = 1;
            transformCleanPages = 0;
            noteReduced();
            continue;
          }
        } else {
          const shrunken = stepDownLimit(requestPath, ladder);
          if (shrunken) {
            requestPath = shrunken;
            reducedLimit = pageSizeParamForPath(shrunken)?.value ?? reducedLimit;
            if (label === 'data-transforms') {
              transformMediumLimit = reducedLimit ?? transformMediumLimit;
              transformCleanPages = 0;
            }
            noteReduced();
            continue;
          }
        }
      }
      throw error;
    }

    // Salesforce answers a DMO with no relationships as 204 No Content.
    const decoded = allowEmptyBody && !raw.trim() ? [] : parseJsonResponse(raw, label);
    const pageEntries = extractCollection(decoded, label, extraEnvelopeKeys);
    let added = 0;
    for (const entry of pageEntries) {
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
      added += 1;
    }
    if (label === 'data-transforms'
      && requestPath.includes(`filterGroup=${DATA_TRANSFORM_COMPACT_FILTER_GROUP}`)) {
      compactRows += added;
    }
    pages += 1;

    // The caller's offsetPageSize decides the contract: token/URL families
    // carry a `limit` too, but their continuation comes from the server.
    const continuation = offsetPageSize === undefined
      ? extractContinuation(decoded)
      : offsetContinuation(decoded, requestPath, currentPageSize ?? offsetPageSize, pageEntries.length);
    knownTotal = continuation.total ?? knownTotal;

    // An empty page that still advertises more results ends this collection.
    if (pageEntries.length === 0 && continuation.hasMore && offsetPageSize === undefined) {
      warnings.push(emptyPageMessage(label, continuation.total ?? knownTotal));
      break;
    }
    if (!continuation.hasMore) {
      finishedNaturally = true;
      break;
    }
    if (continuation.uncertain || (!continuation.cursor && !continuation.nextPath)) {
      warnings.push('The response reported more results but did not include a usable continuation cursor.');
      break;
    }
    const cap = effectiveMaxPages(maxPages, knownTotal, currentPageSize);
    if (pages >= cap) {
      warnings.push(`Pagination stopped after ${cap} page(s); results may be incomplete.`);
      break;
    }
    let nextPath = buildNextPath(requestPath, continuation);
    if (continuation.nextPath && nextPath === requestPath) {
      warnings.push('The response pointed to a different REST endpoint; that continuation was ignored.');
      break;
    }
    if (label === 'data-transforms') {
      if (requestPath.includes(`filterGroup=${DATA_TRANSFORM_COMPACT_FILTER_GROUP}`)) {
        transformCleanPages = 0;
        let medium = replaceQueryParam(nextPath, 'filterGroup', DATA_TRANSFORM_FILTER_GROUP);
        medium = setPageSizeParam(medium, transformMediumLimit) ?? medium;
        nextPath = medium;
      } else {
        const limit = pageSizeParamForPath(requestPath)?.value;
        if (limit !== undefined && limit < DATA_TRANSFORM_PAGE_SIZE) {
          transformCleanPages += 1;
          if (transformCleanPages >= 3) {
            transformCleanPages = 0;
            nextPath = stepUpLimit(nextPath, DATA_TRANSFORM_PAGE_LADDER) ?? nextPath;
          }
        } else {
          transformCleanPages = 0;
        }
      }
    } else if (continuation.nextPath && reducedLimit !== undefined) {
      nextPath = setPageSizeParam(nextPath, reducedLimit) ?? nextPath;
    }
    // Mirror the progressive engine's continuation guards: a repeated
    // cursor would otherwise page to the cap issuing identical requests,
    // and an over-long continuation can never be sent by the adapter —
    // either way the pages already fetched are kept, not thrown away.
    if (nextPath.length > 480) {
      warnings.push('The continuation path exceeded the Salesforce CLI REST path limit; earlier results were kept.');
      break;
    }
    if (visitedPaths.has(nextPath)) {
      warnings.push('Salesforce repeated a continuation cursor; earlier results were kept to avoid a duplicate-page loop.');
      break;
    }
    visitedPaths.add(nextPath);
    requestPath = nextPath;
  }

  if (finishedNaturally && knownTotal !== null && entries.length < knownTotal) {
    warnings.push(`Salesforce reported ${knownTotal} result(s) but only ${entries.length} were returned; results may be incomplete.`);
  }

  if (compactRows > 0) {
    warnings.push(`${compactRows} Data Transform row(s) were read with the smaller (Small) response because the full (Medium) response was too large; their definitions may be incomplete.`);
  }

  return { entries, warnings };
}

/** In-flight lookups per batch phase; matches the CLI adapter's shared-read bound. */
const LOOKUP_CONCURRENCY = 3;

/**
 * Run `fn` over items with at most `limit` promises in flight at this layer,
 * refilling a lane as soon as one finishes instead of waiting for a whole
 * batch (a barrier: the slowest call idles the other lanes). Input order is
 * preserved in the results, so merging stays deterministic. Bounding here —
 * rather than enqueueing every read into the CLI runner at once — keeps the
 * adapter queue short enough that exclusive commands still interleave.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from(
    { length: Math.max(0, Math.min(limit, items.length)) },
    async () => {
      // Stop pulling new items after a failure: the caller is already
      // rejecting, and launching further lookups would only waste CLI lanes
      // the next user action needs. Lookups in flight settle on their own.
      while (!failed && next < items.length) {
        const index = next;
        next += 1;
        try {
          results[index] = await fn(items[index]!, index);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/** One retry for transient failures only: no sleeps, no unbounded loops. */
export const MAX_FAMILY_ATTEMPTS = 2;

export function isTransientRestFailure(error: unknown): boolean {
  const message = safeErrorMessage(error);
  // Caller cancellation reuses the TIMEOUT code (see the process runner):
  // it must never be retried as a transient failure.
  if (/was cancelled/i.test(message)) return false;
  const classified = classifyRestFailure(extractHttpStatus(message), message);
  if (classified.status !== 'error') return false;
  if (error instanceof CliError && error.code === 'TIMEOUT') return true;
  const status = extractHttpStatus(message);
  if (status === 408 || status === 425 || status === 429 || (status !== null && status >= 500)) return true;
  return /timed?\s*out|timeout|network|temporar(?:y|ily)|rate limit|throttl|service unavailable|try again|econnreset|socket hang up/i.test(message);
}

export interface BoundedRetryResult<T> {
  value: T;
  attempts: number;
  retried: boolean;
}

export async function withBoundedRetry<T>(
  operation: () => Promise<T>,
  shouldRetry: (error: unknown) => boolean = isTransientRestFailure,
  maxAttempts = MAX_FAMILY_ATTEMPTS,
): Promise<BoundedRetryResult<T>> {
  const allowed = Math.max(1, Math.min(MAX_FAMILY_ATTEMPTS, maxAttempts));
  let lastError: unknown;
  for (let attempt = 1; attempt <= allowed; attempt += 1) {
    try {
      return { value: await operation(), attempts: attempt, retried: attempt > 1 };
    } catch (error) {
      lastError = error;
      if (attempt >= allowed || !shouldRetry(error)) break;
    }
  }
  throw lastError;
}

interface FamilyResult<T extends NormalizedCollection<unknown>> {
  result: T;
  capability: ApiCapability;
  warnings: RetrievalWarning[];
}

async function retrieveFamily<T, N extends NormalizedCollection<T>>(
  cli: RestClient,
  alias: string,
  family: ResourceFamily,
  apiVersion: string,
  base: Omit<NormalizeContext, 'apiVersion' | 'endpoint'>,
  normalizer: (raw: unknown, context: NormalizeContext) => N,
  maxPages: number,
): Promise<FamilyResult<N>> {
  const endpoint = buildFamilyPath(family, apiVersion);
  const context: NormalizeContext = { ...base, apiVersion, endpoint };
  const started = Date.now();

  try {
    const attempt = await withBoundedRetry(() => fetchCollection(
      cli,
      alias,
      endpoint,
      family,
      maxPages,
      offsetPageSizeFor(family) ?? undefined,
    ));
    const fetched = attempt.value;
    const normalized = normalizer(fetched.entries, context);
    const dataWarnings: RetrievalWarning[] = fetched.warnings.map((message) => ({
      family,
      code: fetchWarningCode(message),
      message,
      severity: fetchWarningSeverity(message),
    }));
    if (normalized.skipped > 0) {
      dataWarnings.push({
        family,
        code: 'ITEMS_SKIPPED',
        message: `${normalized.skipped} item(s) were skipped because required identifying fields were missing.`,
        severity: 'warning',
      });
    }
    const warnings: RetrievalWarning[] = [
      ...(attempt.retried ? [{
        family,
        code: 'RETRY_SUCCEEDED',
        message: `Retrieved after ${attempt.attempts} attempts following a transient failure.`,
        severity: 'info' as const,
      }] : []),
      ...dataWarnings,
    ];

    const hasGap = dataWarnings.some((warning) => warning.severity !== 'info');
    return {
      result: normalized,
      capability: {
        family,
        status: hasGap ? 'partial' : 'available',
        endpoint,
        apiVersion,
        message: hasGap ? 'Retrieved with warnings.' : 'Retrieved successfully.',
        durationMs: Date.now() - started,
        itemCount: normalized.items.length,
      },
      warnings,
    };
  } catch (error) {
    const message = safeErrorMessage(error);
    // Older bridges reject this operation outright; report the family as
    // unsupported with update guidance instead of a generic endpoint error.
    if (isOptionalFamily(family) && isUnsupportedBridgeOperationMessage(message)) {
      const tooOld = bridgeTooOldMessage(family);
      return {
        result: normalizer([], context),
        capability: {
          family,
          status: 'unsupported',
          endpoint,
          apiVersion,
          message: tooOld,
          durationMs: Date.now() - started,
          itemCount: null,
        },
        warnings: [{
          family,
          code: 'UNSUPPORTED',
          message: tooOld,
          // Optional families stay quiet: an old bridge must not make a
          // healthy org look degraded.
          severity: 'info',
        }],
      };
    }
    const classified = classifyRestFailure(extractHttpStatus(message), message);
    const classificationsQuiet = isOptionalFamily(family)
      && (classified.status === 'unsupported' || classified.status === 'forbidden');
    const warnings: RetrievalWarning[] = [{
      family,
      code: isOutputLimitMessage(message) ? 'OUTPUT_LIMIT' : classified.status.toUpperCase(),
      message: classified.message,
      severity: classificationsQuiet ? 'info' : classified.status === 'unsupported' ? 'warning' : 'error',
    }];
    if (isTransientRestFailure(error)) {
      warnings.push({
        family,
        code: 'RETRY_LIMIT',
        message: `Retried once after a transient failure; retrieval is still unavailable. ${classified.message}`,
        severity: 'warning',
      });
    }
    return {
      result: normalizer([], context),
      capability: {
        family,
        status: classified.status,
        endpoint,
        apiVersion,
        message: classified.message,
        durationMs: Date.now() - started,
        itemCount: null,
      },
      warnings,
    };
  }
}

/** Stable dedupe key for optional-family rows merged across data-space chains. */
export function optionalIdentity(item: unknown): string {
  if (isRecord(item)) {
    for (const key of ['apiName', 'developerName', 'id', 'rulesetId']) {
      const value = item[key];
      if (typeof value === 'string' && value) return `${key}:${value}`;
    }
  }
  return JSON.stringify(item);
}

interface OptionalChainSpec<T> {
  family: ResourceFamily;
  /** First request path of each chain (one per data space, unscoped where applicable). */
  chainPaths: string[];
  normalizer: (raw: unknown, context: NormalizeContext) => NormalizedCollection<T>;
  offsetPageSize?: number;
  maxOutputBytes?: number;
  /** No-paging families: an output-limit failure degrades to partial with this message. */
  outputLimitMessage?: string;
}

/**
 * Retrieve an optional family as one or more independent chains (usually one
 * per data space), dedupe rows by identity, and report one capability.
 * Optional failures are quiet: unsupported/forbidden chains never produce
 * warning-or-worse severities.
 */
async function retrieveOptionalChains<T>(
  cli: RestClient,
  alias: string,
  apiVersion: string,
  base: Omit<NormalizeContext, 'apiVersion' | 'endpoint'>,
  spec: OptionalChainSpec<T>,
  maxPages: number,
): Promise<FamilyResult<NormalizedCollection<T>>> {
  const started = Date.now();
  const { family } = spec;
  const endpoint = buildData360Path(family, apiVersion);
  const items: T[] = [];
  const seen = new Set<string>();
  const warnings: RetrievalWarning[] = [];
  const failures: { status: 'unsupported' | 'forbidden' | 'error'; message: string }[] = [];
  let skipped = 0;
  let outputLimited = false;
  let retried = false;

  // Chains are independent (one per data space) and each walks its own pages
  // sequentially, so run them under the shared bound and merge the outcomes
  // in chain order afterwards: rows, dedupe, warnings and failures keep the
  // exact order a sequential pass produced.
  type ChainOutcome = {
    items: T[];
    skipped: number;
    retried: boolean;
    warnings: RetrievalWarning[];
    failure: { status: 'unsupported' | 'forbidden' | 'error'; message: string } | null;
    outputLimited: boolean;
  };
  const outcomes = await mapWithConcurrency(spec.chainPaths, LOOKUP_CONCURRENCY, async (path): Promise<ChainOutcome> => {
    const context: NormalizeContext = { ...base, apiVersion, endpoint: path };
    try {
      const attempt = await withBoundedRetry(() => fetchCollection(
        cli,
        alias,
        path,
        family,
        maxPages,
        spec.offsetPageSize,
        false,
        [],
        spec.maxOutputBytes,
      ));
      const normalized = spec.normalizer(attempt.value.entries, context);
      return {
        items: normalized.items,
        skipped: normalized.skipped,
        retried: attempt.retried,
        warnings: attempt.value.warnings.map((message) => ({
          family,
          code: fetchWarningCode(message),
          message,
          severity: fetchWarningSeverity(message),
        })),
        failure: null,
        outputLimited: false,
      };
    } catch (error) {
      const message = safeErrorMessage(error);
      if (isOptionalFamily(family) && isUnsupportedBridgeOperationMessage(message)) {
        const tooOld = bridgeTooOldMessage(family);
        return {
          items: [], skipped: 0, retried: false, outputLimited: false,
          warnings: [{ family, code: 'UNSUPPORTED', message: tooOld, severity: 'info' }],
          failure: { status: 'unsupported', message: tooOld },
        };
      }
      if (spec.outputLimitMessage && isOutputLimitMessage(message)) {
        return {
          items: [], skipped: 0, retried: false, outputLimited: true, failure: null,
          warnings: [{ family, code: 'OUTPUT_LIMIT', message: spec.outputLimitMessage, severity: 'warning' }],
        };
      }
      const classified = classifyRestFailure(extractHttpStatus(message), message);
      const quiet = classified.status === 'unsupported' || classified.status === 'forbidden';
      return {
        items: [], skipped: 0, retried: false, outputLimited: false,
        warnings: [{
          family,
          code: isOutputLimitMessage(message) ? 'OUTPUT_LIMIT' : classified.status.toUpperCase(),
          message: classified.message,
          severity: quiet ? 'info' : 'error',
        }],
        failure: { status: classified.status, message: classified.message },
      };
    }
  });
  for (const outcome of outcomes) {
    retried ||= outcome.retried;
    skipped += outcome.skipped;
    outputLimited ||= outcome.outputLimited;
    if (outcome.failure) failures.push(outcome.failure);
    warnings.push(...outcome.warnings);
    for (const item of outcome.items) {
      const key = optionalIdentity(item);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }

  if (retried) {
    warnings.unshift({
      family,
      code: 'RETRY_SUCCEEDED',
      message: `Retrieved after a transient failure retry.`,
      severity: 'info',
    });
  }
  if (skipped > 0) {
    warnings.push({
      family,
      code: 'ITEMS_SKIPPED',
      message: `${skipped} item(s) were skipped because required identifying fields were missing.`,
      severity: 'warning',
    });
  }

  const allChainsFailed = failures.length > 0 && failures.length === spec.chainPaths.length && !outputLimited;
  const status: ApiCapability['status'] = allChainsFailed
    ? failures.every((failure) => failure.status === 'unsupported') ? 'unsupported'
      : failures.every((failure) => failure.status === 'forbidden') ? 'forbidden'
        : 'error'
    : outputLimited || failures.length > 0 || warnings.some((warning) => warning.severity !== 'info')
      ? 'partial'
      : 'available';
  const failedWithoutRows = (status === 'unsupported' || status === 'forbidden' || status === 'error') && items.length === 0;

  return {
    result: { items, skipped },
    capability: {
      family,
      status,
      endpoint,
      apiVersion,
      message: allChainsFailed
        ? (failures[0]?.message ?? 'Retrieval failed for this family.')
        : status === 'partial'
          ? 'Retrieved with warnings.'
          : 'Retrieved successfully.',
      durationMs: Date.now() - started,
      itemCount: failedWithoutRows ? null : items.length,
    },
    warnings,
  };
}

/** Capability for an optional family the user switched off in Settings. */
function turnedOffFamily<T>(
  family: ResourceFamily,
  apiVersion: string,
): FamilyResult<NormalizedCollection<T>> {
  return {
    result: { items: [] as T[], skipped: 0 },
    capability: {
      family,
      status: 'not-started',
      endpoint: DATA360_ENDPOINT_REGISTRY[family],
      apiVersion,
      message: 'Turned off in Settings',
      durationMs: 0,
      itemCount: 0,
    },
    warnings: [],
  };
}

function mappingIdentity(mapping: DataMapping): string {
  const fields = mapping.fieldMappings
    .map((field) => `${field.sourceField}->${field.targetField}`)
    .join(',');
  return `${mapping.apiName ?? ''}|${mapping.sourceObject}|${mapping.targetObject}|${fields}`;
}

function skippedMappings(
  apiVersion: string,
  base: Omit<NormalizeContext, 'apiVersion' | 'endpoint'>,
  dmoCapability: ApiCapability,
  reason: 'no-dmos' | 'no-eligible-dmos' = 'no-dmos',
): FamilyResult<NormalizedCollection<DataMapping>> {
  const dmosConfirmed = dmoCapability.status === 'available' || dmoCapability.status === 'partial';
  const message = reason === 'no-eligible-dmos'
    ? 'Skipped: no enabled or custom DMOs were found; mapping lookup requires an eligible DMO developer name.'
    : dmosConfirmed
      ? 'Skipped: no DMOs were found; mapping lookup requires a DMO developer name.'
      : 'Skipped: DMO lookup was unavailable; mapping lookup requires a DMO developer name.';
  // Keep a failed or disabled DMO lookup visible instead of reporting a
  // permissions/API failure as a routine "Not started" mapping skip.
  const inheritedStatus = dmoCapability.status === 'unsupported'
    || dmoCapability.status === 'forbidden'
    || dmoCapability.status === 'error'
    ? dmoCapability.status
    : 'not-started';
  const status: ApiCapability['status'] = dmosConfirmed ? 'not-started' : inheritedStatus;
  const warningCode = status === 'unsupported' ? 'UNSUPPORTED'
    : status === 'forbidden' ? 'FORBIDDEN'
      : status === 'error' ? 'ERROR'
        : 'MAPPINGS_SKIPPED';
  const warningSeverity = status === 'not-started' ? 'info'
    : status === 'unsupported' ? 'warning' : 'error';
  return {
    result: { items: [], skipped: 0 },
    capability: {
      family: 'mappings',
      status,
      endpoint: buildData360Path('mappings', apiVersion),
      apiVersion,
      message: status === 'not-started' ? message : (dmoCapability.message ?? message),
      durationMs: 0,
      itemCount: 0,
    },
    warnings: [{ family: 'mappings', code: warningCode, message: status === 'not-started' ? message : (dmoCapability.message ?? message), severity: warningSeverity }],
  };
}

/**
 * Salesforce rejects an unfiltered mapping lookup. Query one allowlisted,
 * encoded dmoDeveloperName at a time and merge the grounded results.
 */
interface MappingCandidate {
  apiName: string;
  dataspace: string | null;
}

async function retrieveMappingsByDmo(
  cli: RestClient,
  alias: string,
  apiVersion: string,
  base: Omit<NormalizeContext, 'apiVersion' | 'endpoint'>,
  candidates: MappingCandidate[],
  maxPages: number,
): Promise<FamilyResult<NormalizedCollection<DataMapping>>> {
  const started = Date.now();
  const endpoint = buildData360Path('mappings', apiVersion);
  const context: NormalizeContext = { ...base, apiVersion, endpoint };
  const uniqueApiNames = [
    ...new Map(candidates
      .filter((candidate) => candidate.apiName.trim().length > 0)
      .map((candidate) => [candidate.apiName, candidate])).values(),
  ];
  const queried = uniqueApiNames.slice(0, MAX_MAPPING_DMO_QUERIES);
  const items: DataMapping[] = [];
  const warnings: RetrievalWarning[] = [];
  const failures: ReturnType<typeof classifyRestFailure>[] = [];
  let skipped = 0;
  let retriedQueries = 0;

  // Per-DMO lookups run under the shared bound with lane refill (no batch
  // barrier); outcomes stay in candidate order so output is deterministic.
  {
    const outcomes = await mapWithConcurrency(queried, LOOKUP_CONCURRENCY, async (candidate) => {
      const apiName = candidate.apiName;
      const path = buildMappingPath(apiName, apiVersion, candidate.dataspace);
      try {
        const attempt = await withBoundedRetry(() => fetchCollection(cli, alias, path, 'mappings', maxPages));
        const normalized = normalizeMappings(attempt.value.entries, context);
        return {
          items: normalized.items,
          skipped: normalized.skipped,
          retried: attempt.retried,
          failure: null as ReturnType<typeof classifyRestFailure> | null,
          warnings: attempt.value.warnings.map((message) => ({
            family: 'mappings' as const,
            code: fetchWarningCode(message),
            message,
            severity: fetchWarningSeverity(message),
          })),
        };
      } catch (error) {
        if (isMappingAbsence(error)) {
          return { items: [] as DataMapping[], skipped: 0, retried: false, failure: null, warnings: [] as RetrievalWarning[] };
        }
        const message = safeErrorMessage(error);
        const classified = classifyRestFailure(extractHttpStatus(message), message);
        return {
          items: [] as DataMapping[],
          skipped: 0,
          retried: false,
          failure: classified,
          warnings: [{
            family: 'mappings' as const,
            code: classified.status.toUpperCase(),
            message: `Mapping lookup for DMO ${apiName} failed. ${classified.message}`,
            severity: (classified.status === 'unsupported' ? 'warning' : 'error') as RetrievalWarning['severity'],
          }],
        };
      }
    });
    for (const outcome of outcomes) {
      items.push(...outcome.items);
      skipped += outcome.skipped;
      if (outcome.retried) retriedQueries += 1;
      if (outcome.failure) failures.push(outcome.failure);
      warnings.push(...outcome.warnings);
    }
  }

  const seen = new Set<string>();
  const deduped = items.filter((mapping) => {
    const key = mappingIdentity(mapping);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (retriedQueries > 0) {
    warnings.push({
      family: 'mappings',
      code: 'RETRY_SUCCEEDED',
      message: `${retriedQueries} mapping lookup(s) succeeded after a transient retry.`,
      severity: 'info',
    });
  }
  if (skipped > 0) {
    warnings.push({
      family: 'mappings',
      code: 'ITEMS_SKIPPED',
      message: `${skipped} mapping item(s) were skipped because required identifying fields were missing.`,
      severity: 'warning',
    });
  }
  if (uniqueApiNames.length > queried.length) {
    warnings.push({
      family: 'mappings',
      code: 'MAPPING_QUERY_LIMIT',
      message: `Checked the first ${MAX_MAPPING_DMO_QUERIES} DMOs; remaining mapping lookups were not attempted.`,
      severity: 'warning',
    });
  }

  const allFailed = failures.length > 0 && failures.length === queried.length;
  const status: ApiCapability['status'] = allFailed
    ? failures.every((failure) => failure.status === 'unsupported')
      ? 'unsupported'
      : failures.every((failure) => failure.status === 'forbidden')
        ? 'forbidden'
        : 'error'
    : warnings.some((warning) => warning.severity !== 'info')
      ? 'partial'
      : 'available';
  const message = allFailed
    ? (failures[0]?.message ?? 'Mapping lookup failed.')
    : status === 'partial'
      ? 'Retrieved mappings with warnings.'
      : 'Retrieved successfully.';

  return {
    result: { items: deduped, skipped },
    capability: {
      family: 'mappings',
      status,
      endpoint,
      apiVersion,
      message,
      durationMs: Date.now() - started,
      itemCount: deduped.length,
    },
    warnings,
  };
}

interface RelationshipQueryResult {
  edges: RelationshipEdge[];
  warnings: RetrievalWarning[];
}

/**
 * v68 has only a per-DMO relationship endpoint. Query the DMOs the source marks
 * as usable; a row's own sourceObject/targetObject decide direction, so the same
 * edge can be returned by either endpoint and must be deduplicated.
 */
async function retrieveRelationshipsByDmo(
  cli: RestClient,
  alias: string,
  apiVersion: string,
  base: Omit<NormalizeContext, 'apiVersion' | 'endpoint'>,
  candidates: MappingCandidate[],
  maxPages: number,
): Promise<RelationshipQueryResult> {
  const unique = [
    ...new Map(candidates
      .filter((candidate) => candidate.apiName.trim().length > 0)
      .map((candidate) => [candidate.apiName, candidate])).values(),
  ];
  const queried = unique.slice(0, MAX_RELATIONSHIP_DMO_QUERIES);
  const edges: RelationshipEdge[] = [];
  const warnings: RetrievalWarning[] = [];
  let skipped = 0;
  let skippedQueries = 0;
  let attempts = 0;
  let failures = 0;
  let retried = 0;

  // Bounded pool with lane refill, merged in candidate order afterwards.
  {
    const outcomes = await mapWithConcurrency(queried, LOOKUP_CONCURRENCY, async (candidate) => {
      if (!isValidDmoDeveloperName(candidate.apiName) || !isValidDataspace(candidate.dataspace)) {
        return {
          skippedQuery: true,
          attempted: false,
          failed: false,
          retried: false,
          skipped: 0,
          edges: [] as RelationshipEdge[],
          warnings: [{
            family: 'dmos' as const,
            code: 'RELATIONSHIP_QUERY_SKIPPED',
            message: `Relationship lookup skipped for DMO ${candidate.apiName}: its name or data space cannot be used safely in a REST path.`,
            severity: 'warning' as const,
          }],
        };
      }
      const path = buildDmoRelationshipsPath(candidate.apiName, apiVersion, candidate.dataspace);
      const context: NormalizeContext = { ...base, apiVersion, endpoint: path };
      try {
        const attempt = await withBoundedRetry(() =>
          fetchCollection(cli, alias, path, 'relationships', maxPages, RELATIONSHIP_REQUEST_PAGE_SIZE, true));
        const normalized = normalizeDmoRelationships(attempt.value.entries, context);
        return {
          skippedQuery: false,
          attempted: true,
          failed: false,
          retried: attempt.retried,
          skipped: normalized.skipped,
          edges: normalized.items,
          warnings: attempt.value.warnings.map((message) => ({
            family: 'dmos' as const,
            code: fetchWarningCode(message, 'RELATIONSHIP_PAGINATION_LIMIT', 'RELATIONSHIP_CONTINUATION_MISSING'),
            message: `Relationship lookup for DMO ${candidate.apiName}: ${message}`,
            severity: fetchWarningSeverity(message),
          })),
        };
      } catch (error) {
        const message = safeErrorMessage(error);
        const classified = classifyRestFailure(extractHttpStatus(message), message);
        return {
          skippedQuery: false,
          attempted: true,
          failed: true,
          retried: false,
          skipped: 0,
          edges: [] as RelationshipEdge[],
          warnings: [{
            family: 'dmos' as const,
            code: 'RELATIONSHIP_QUERY_FAILED',
            message: `Relationship lookup for DMO ${candidate.apiName} failed. ${classified.message}`,
            severity: (classified.status === 'unsupported' ? 'warning' : 'error') as RetrievalWarning['severity'],
          }],
        };
      }
    });
    for (const outcome of outcomes) {
      if (outcome.skippedQuery) skippedQueries += 1;
      if (outcome.attempted) attempts += 1;
      if (outcome.failed) failures += 1;
      if (outcome.retried) retried += 1;
      skipped += outcome.skipped;
      edges.push(...outcome.edges);
      warnings.push(...outcome.warnings);
    }
  }

  if (retried > 0) {
    warnings.push({
      family: 'dmos',
      code: 'RELATIONSHIP_RETRY_SUCCEEDED',
      message: `${retried} relationship lookup(s) succeeded after a transient retry.`,
      severity: 'info',
    });
  }
  if (skipped > 0) {
    warnings.push({
      family: 'dmos',
      code: 'RELATIONSHIP_ITEMS_SKIPPED',
      message: `${skipped} relationship row(s) were skipped because source or target object names were missing.`,
      severity: 'warning',
    });
  }
  if (skippedQueries > 0) {
    warnings.push({
      family: 'dmos',
      code: 'RELATIONSHIP_QUERIES_SKIPPED',
      message: `${skippedQueries} relationship lookup(s) were skipped because the DMO name or data space could not be used safely in a REST path.`,
      severity: 'warning',
    });
  }
  if (unique.length > queried.length) {
    warnings.push({
      family: 'dmos',
      code: 'RELATIONSHIP_QUERY_LIMIT',
      message: `Checked the first ${MAX_RELATIONSHIP_DMO_QUERIES} DMOs; remaining relationship lookups were not attempted.`,
      severity: 'warning',
    });
  }
  if (attempts > 0 && failures === attempts) {
    warnings.push({
      family: 'dmos',
      code: 'RELATIONSHIPS_UNAVAILABLE',
      message: 'No DMO relationship lookups succeeded; relationship edges may be incomplete.',
      severity: 'warning',
    });
  }

  return { edges, warnings };
}

function dedupeRelationships(edges: RelationshipEdge[]): RelationshipEdge[] {
  const seen = new Set<string>();
  return edges.filter((edge) => {
    if (seen.has(edge.id)) return false;
    seen.add(edge.id);
    return true;
  });
}

export function validateInventorySnapshot(snapshot: InventorySnapshot): InventorySnapshot {
  const parsed = inventorySnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    throw new CliError(
      'UNEXPECTED_RESPONSE',
      `The discovered inventory failed validation: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`,
    );
  }
  return parsed.data;
}

export async function discoverInventory(options: DiscoverOptions): Promise<InventorySnapshot> {
  const { cli, alias, org, maxPages = DEFAULT_MAX_PAGES } = options;
  const generatedAt = new Date().toISOString();
  const capabilities: ApiCapability[] = [];
  const warnings: RetrievalWarning[] = [];
  const base = {
    orgId: org.orgId ?? org.alias,
    orgAlias: org.alias,
    retrievedAt: generatedAt,
  };

  const versionsPath = buildVersionsPath();
  const versionsStarted = Date.now();
  const resolved = await resolveApiVersion(
    () => cli.restGet(alias, versionsPath),
    options.apiVersionSelection,
    options.onApiVersionResolved,
  );
  const described = describeApiVersionResult(resolved);
  capabilities.push({
    family: 'api-versions',
    status: resolved.apiVersion ? 'available' : resolved.probe.status,
    endpoint: versionsPath,
    apiVersion: resolved.apiVersion,
    message: described.message,
    durationMs: Date.now() - versionsStarted,
    itemCount: null,
  });

  if (!resolved.apiVersion) {
    warnings.push({
      family: 'api-versions',
      code: 'API_VERSION_UNAVAILABLE',
      message: `API version discovery failed. ${resolved.probe.message}`,
      severity: 'error',
    });
    const unavailableStatus = resolved.probe.status === 'unsupported' ? 'unsupported' : 'error';
    for (const family of RESOURCE_FAMILIES) {
      const turnedOff = isOptionalFamily(family) && options.includeOptionalFamilies === false;
      capabilities.push({
        family,
        status: turnedOff ? 'not-started' : unavailableStatus,
        endpoint: DATA360_ENDPOINT_REGISTRY[family],
        apiVersion: null,
        message: turnedOff ? 'Turned off in Settings' : 'No API version could be selected; no metadata was requested.',
        durationMs: null,
        itemCount: null,
      });
    }
    return validateInventorySnapshot({
      org,
      apiVersion: null,
      generatedAt,
      mode: 'live',
      capabilities,
      dataSpaces: [],
      dlos: [],
      dmos: [],
      mappings: [],
      dataStreams: [],
      dataTransforms: [],
      calculatedInsights: [],
      segments: [],
      activations: [],
      activationTargets: [],
      identityResolutions: [],
      dataGraphs: [],
      dataActions: [],
      dataActionTargets: [],
      relationships: [],
      warnings,
    });
  }

  if (described.warning) {
    warnings.push({
      family: 'api-versions',
      code: 'API_VERSION_PROBE_UNAVAILABLE',
      message: described.warning,
      severity: 'warning',
    });
  }

  const version = resolved.apiVersion;
  const [spaces, dlos, dmos, streams, transforms] = await Promise.all([
    retrieveFamily(cli, alias, 'data-spaces', version, base, normalizeDataSpaces, maxPages),
    retrieveFamily(cli, alias, 'dlos', version, base, normalizeDlos, maxPages),
    retrieveFamily(cli, alias, 'dmos', version, base, normalizeDmos, maxPages),
    retrieveFamily(cli, alias, 'data-streams', version, base, normalizeDataStreams, maxPages),
    retrieveFamily(cli, alias, 'data-transforms', version, base, normalizeDataTransforms, maxPages),
  ]);

  // Optional families load after the core five; they never gate the core
  // result above. Opted out means no optional requests at all.
  const runInsights = (): Promise<FamilyResult<NormalizedCollection<CalculatedInsight>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<CalculatedInsight>('calculated-insights', version))
      : retrieveFamily(cli, alias, 'calculated-insights', version, base, normalizeCalculatedInsights, maxPages);

  const spaceInfos = spaces.result.items
    .flatMap((space) => {
      const apiName = space.apiName.trim();
      return apiName ? [{ apiName, isDefault: space.isDefault === true }] : [];
    });
  const spaceNames = spaceInfos.map((space) => space.apiName);
  const extraSpaces = extraDataSpaceNames(spaceInfos);
  const runSegments = (): Promise<FamilyResult<NormalizedCollection<Segment>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<Segment>('segments', version))
      : retrieveOptionalChains(cli, alias, version, base, {
        family: 'segments',
        chainPaths: (spaceNames.length > 0 ? spaceNames : [null]).map((space) => buildSegmentPath(version, space)),
        normalizer: normalizeSegments,
        offsetPageSize: SEGMENT_PAGE_SIZE,
      }, maxPages);
  const runActivations = (): Promise<FamilyResult<NormalizedCollection<Activation>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<Activation>('activations', version))
      : retrieveOptionalChains(cli, alias, version, base, {
        family: 'activations',
        chainPaths: [buildActivationPath(version, null), ...extraSpaces.map((space) => buildActivationPath(version, space))],
        normalizer: normalizeActivations,
        offsetPageSize: ACTIVATION_PAGE_SIZE,
      }, maxPages);
  const runIdentityResolutions = (): Promise<FamilyResult<NormalizedCollection<IdentityResolution>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<IdentityResolution>('identity-resolutions', version))
      : retrieveOptionalChains(cli, alias, version, base, {
        family: 'identity-resolutions',
        chainPaths: [buildIdentityResolutionPath(version, null), ...extraSpaces.map((space) => buildIdentityResolutionPath(version, space))],
        normalizer: normalizeIdentityResolutions,
        outputLimitMessage: 'Identity resolution metadata is larger than one response can carry; some rulesets were not read.',
      }, maxPages);
  const runDataGraphs = (): Promise<FamilyResult<NormalizedCollection<DataGraph>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<DataGraph>('data-graphs', version))
      : retrieveOptionalChains(cli, alias, version, base, {
        family: 'data-graphs',
        chainPaths: (spaceNames.length > 0 ? spaceNames : [null]).map((space) => buildDataGraphMetadataPath(version, space)),
        normalizer: normalizeDataGraphs,
        maxOutputBytes: DATA_GRAPH_MAX_OUTPUT_BYTES,
        outputLimitMessage: 'Data graph metadata is larger than 8 MB; some graphs were not read.',
      }, maxPages);
  const runDataActions = (): Promise<FamilyResult<NormalizedCollection<DataAction>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<DataAction>('data-actions', version))
      : retrieveOptionalChains(cli, alias, version, base, {
        family: 'data-actions',
        chainPaths: (spaceNames.length > 0 ? spaceNames : [null]).map((space) => buildDataActionPath(version, space)),
        normalizer: normalizeDataActions,
        outputLimitMessage: 'Data action metadata is larger than one response can carry; some actions were not read.',
      }, maxPages);
  const runDataActionTargets = (): Promise<FamilyResult<NormalizedCollection<DataActionTarget>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<DataActionTarget>('data-action-targets', version))
      : retrieveOptionalChains(cli, alias, version, base, {
        family: 'data-action-targets',
        chainPaths: [buildDataActionTargetPath(version)],
        normalizer: normalizeDataActionTargets,
        outputLimitMessage: 'Data action target metadata is larger than one response can carry; some targets were not read.',
      }, maxPages);
  const runActivationTargets = (): Promise<FamilyResult<NormalizedCollection<ActivationTarget>>> =>
    options.includeOptionalFamilies === false
      ? Promise.resolve(turnedOffFamily<ActivationTarget>('activation-targets', version))
      : retrieveOptionalChains(cli, alias, version, base, {
        family: 'activation-targets',
        chainPaths: [buildActivationTargetPath(version)],
        normalizer: normalizeActivationTargets,
        offsetPageSize: ACTIVATION_TARGET_PAGE_SIZE,
      }, maxPages);

  // Mapping metadata needs a DMO developer name. Query only DMOs the source
  // marks as usable; unused standard DMOs answer NOT_FOUND and would otherwise
  // fill Needs attention with false failures.
  const defaultDataspace = spaces.result.items.find((space) => space.isDefault)?.apiName
    ?? spaces.result.items[0]?.apiName
    ?? null;
  const candidateDmos = mappingCandidateDmos(dmos.result.items);
  const mappingCandidates: MappingCandidate[] = candidateDmos.map((dmo) => ({
    apiName: dmo.apiName,
    dataspace: dmo.dataSpace ?? defaultDataspace,
  }));
  const runMappings = (): Promise<FamilyResult<NormalizedCollection<DataMapping>>> =>
    dmos.result.items.length === 0
      ? Promise.resolve(skippedMappings(version, base, dmos.capability))
      : mappingCandidates.length === 0
        ? Promise.resolve(skippedMappings(version, base, dmos.capability, 'no-eligible-dmos'))
        : retrieveMappingsByDmo(cli, alias, version, base, mappingCandidates, maxPages);
  const runRelationshipQueries = (): Promise<RelationshipQueryResult> =>
    mappingCandidates.length === 0
      ? Promise.resolve({ edges: [], warnings: [] })
      : retrieveRelationshipsByDmo(cli, alias, version, base, mappingCandidates, maxPages);
  const runEnrichment = () => enrichStreamConnectors({
    cli,
    alias,
    apiVersion: version,
    streams: streams.result.items,
    retrievedAt: generatedAt,
  });

  // Optional families, per-DMO lookups and connector enrichment depend only
  // on the core results above, so they run under one bound instead of one
  // family at a time. Results are collected by index; assembly below keeps
  // the original capability and warning order.
  const pooled = await mapWithConcurrency<() => Promise<unknown>, unknown>(
    [
      runInsights, runSegments, runActivations, runIdentityResolutions, runDataGraphs,
      runDataActions, runDataActionTargets, runActivationTargets, runMappings,
      runRelationshipQueries, runEnrichment,
    ],
    LOOKUP_CONCURRENCY,
    (run) => run(),
  );
  const [
    insights, segments, activations, identityResolutions, dataGraphs,
    dataActions, dataActionTargets, activationTargets, mappings,
    relationshipQueries, enrichedStreams,
  ] = pooled as unknown as [
    FamilyResult<NormalizedCollection<CalculatedInsight>>,
    FamilyResult<NormalizedCollection<Segment>>,
    FamilyResult<NormalizedCollection<Activation>>,
    FamilyResult<NormalizedCollection<IdentityResolution>>,
    FamilyResult<NormalizedCollection<DataGraph>>,
    FamilyResult<NormalizedCollection<DataAction>>,
    FamilyResult<NormalizedCollection<DataActionTarget>>,
    FamilyResult<NormalizedCollection<ActivationTarget>>,
    FamilyResult<NormalizedCollection<DataMapping>>,
    RelationshipQueryResult,
    Awaited<ReturnType<typeof enrichStreamConnectors>>,
  ];

  capabilities.push(
    spaces.capability,
    dlos.capability,
    dmos.capability,
    mappings.capability,
    streams.capability,
    transforms.capability,
    insights.capability,
    segments.capability,
    activations.capability,
    activationTargets.capability,
    identityResolutions.capability,
    dataGraphs.capability,
    dataActions.capability,
    dataActionTargets.capability,
  );
  warnings.push(
    ...enrichedStreams.warnings,
    ...spaces.warnings,
    ...dlos.warnings,
    ...dmos.warnings,
    ...mappings.warnings,
    ...relationshipQueries.warnings,
    ...streams.warnings,
    ...transforms.warnings,
    ...insights.warnings,
    ...segments.warnings,
    ...activations.warnings,
    ...activationTargets.warnings,
    ...identityResolutions.warnings,
    ...dataGraphs.warnings,
    ...dataActions.warnings,
    ...dataActionTargets.warnings,
    ...(cli.drainWarnings?.() ?? []),
  );

  const dmoContext: NormalizeContext = {
    ...base,
    apiVersion: version,
    endpoint: buildFamilyPath('dmos', version),
  };
  const relationships = dedupeRelationships([
    ...dmos.result.relationships,
    ...relationshipQueries.edges,
    ...deriveInferredRelationships(dmos.result.items, dmoContext),
  ]);

  return validateInventorySnapshot({
    org,
    apiVersion: version,
    generatedAt,
    mode: 'live',
    capabilities,
    dataSpaces: spaces.result.items,
    dlos: dlos.result.items,
    dmos: dmos.result.items,
    mappings: mappings.result.items,
    dataStreams: enrichedStreams.streams,
    dataTransforms: transforms.result.items,
    calculatedInsights: insights.result.items,
    segments: segments.result.items,
    activations: activations.result.items,
    activationTargets: activationTargets.result.items,
    identityResolutions: identityResolutions.result.items,
    dataGraphs: dataGraphs.result.items,
    dataActions: dataActions.result.items,
    dataActionTargets: dataActionTargets.result.items,
    relationships,
    warnings,
  });
}
