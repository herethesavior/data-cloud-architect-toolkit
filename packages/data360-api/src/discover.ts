import type { InventorySnapshot, RetrievalWarning } from '@dcat/core';
import { inventorySnapshotSchema } from '@dcat/core';
import { CliError, safeErrorMessage } from '@dcat/salesforce-cli';
import {
  classifyRestFailure,
  extractHttpStatus,
  isOutputLimitMessage,
} from './capabilities.ts';
import {
  ACTIVATION_PAGE_LADDER,
  ACTIVATION_TARGET_PAGE_LADDER,
  CALCULATED_INSIGHT_PAGE_LADDER,
  DATA_SPACE_PAGE_LADDER,
  DATA_STREAM_PAGE_LADDER,
  DATA_TRANSFORM_COMPACT_FILTER_GROUP,
  DATA_TRANSFORM_FILTER_GROUP,
  DATA_TRANSFORM_PAGE_LADDER,
  DATA_TRANSFORM_PAGE_SIZE,
  DLO_PAGE_LADDER,
  DMO_PAGE_LADDER,
  RELATIONSHIP_PAGE_LADDER,
  SEGMENT_PAGE_LADDER,
} from './endpoints.ts';
import { extractCollection, parseJsonResponse } from './normalize.ts';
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

/**
 * Shared discovery primitives. Inventory discovery itself lives in
 * `progressive.ts` (the only engine, behind the session API); what remains
 * here is the paginated collection reader also used for transform run
 * history, transient-failure classification for bounded retries, and
 * snapshot validation.
 */

/** Default per-advance budget for per-DMO relationship lookups in progressive discovery. */
export const MAX_RELATIONSHIP_DMO_QUERIES = 500;

/** Minimal surface the discovery layer needs; the CLI adapter satisfies it. */
export interface RestClient {
  restGet(
    alias: string,
    path: string,
    options?: { signal?: AbortSignal; maxOutputBytes?: number; priority?: 'background' | 'interactive' },
  ): Promise<string>;
  /** Warnings raised below this layer (e.g. the CLI concurrency fallback). */
  drainWarnings?: () => RetrievalWarning[];
}

export { extractHttpStatus } from './capabilities.ts';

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
  hardPageCap = false,
): Promise<FetchedCollection> {
  // Hard-cap callers (transform run history) get exactly maxPages: the
  // effective cap is a floor scaled to the reported total, which would
  // walk hundreds of pages for a large reported total.
  const pageCap = (total: number | null, pageSize: number | null): number =>
    hardPageCap ? maxPages : effectiveMaxPages(maxPages, total, pageSize);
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
    if (pages >= pageCap(knownTotal, currentPageSize)) break;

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
    const cap = pageCap(knownTotal, currentPageSize);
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
