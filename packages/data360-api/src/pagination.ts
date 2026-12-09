import { isRecord } from './normalize.ts';

/**
 * Salesforce and Data 360 endpoints do not share one continuation contract.
 * Treat every cursor as opaque and discover its key, nesting, and transport
 * from the response instead of assuming `nextToken` in every payload.
 */
export interface Continuation {
  cursor: string | null;
  /** Query parameter to use when the cursor is a plain value. */
  param: string | null;
  /** Followable REST path when Salesforce returned a URL-style continuation. */
  nextPath: string | null;
  total: number | null;
  hasMore: boolean;
  /** Salesforce said there is more data but did not expose a usable cursor. */
  uncertain: boolean;
}

const TOKEN_KEYS = [
  'nextToken',
  'nextPageToken',
  'nextPageUrl',
  'continuationToken',
  'paginationToken',
  'pageToken',
  'nextCursor',
  'endCursor',
  'cursor',
  'locator',
  'nextRecordsUrl',
  'nextUrl',
  'nextLink',
  'after',
  'offset',
  'start',
  'page',
  'nextPage',
  'next',
  'token',
] as const;

const NESTED_KEYS = [
  'collection',
  'pagination',
  'pageInfo',
  'paging',
  'page',
  'meta',
  'metadata',
  'result',
  'response',
  'data',
  'payload',
  'links',
] as const;

const PARAM_BY_KEY: Record<string, string> = {
  nextToken: 'nextToken',
  nextPageToken: 'nextPageToken',
  nextPageUrl: 'nextToken',
  continuationToken: 'continuationToken',
  paginationToken: 'paginationToken',
  pageToken: 'pageToken',
  nextCursor: 'nextCursor',
  endCursor: 'endCursor',
  cursor: 'cursor',
  locator: 'locator',
  after: 'after',
  offset: 'offset',
  start: 'start',
  page: 'page',
  nextPage: 'page',
  next: 'nextToken',
  token: 'token',
  nextRecordsUrl: 'nextToken',
  nextUrl: 'nextToken',
  nextLink: 'nextToken',
};

const TOTAL_KEYS = ['totalSize', 'totalCount', 'totalRecords', 'totalElements', 'totalItems', 'recordCount', 'total'];
const MORE_KEYS = ['hasMore', 'hasNext', 'hasNextPage', 'more'];
const DONE_KEYS = ['done', 'isLast', 'last', 'isLastPage'];

function normalizeNextPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  // A query-only continuation (`?offset=20`) carries no endpoint of its own:
  // it must not be mistaken for a token cursor. Surface it as a nextPath
  // fragment the caller can only follow through `buildNextPath`'s
  // same-endpoint check against the current request path.
  if (trimmed.startsWith('?')) return trimmed;
  let path = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      path = `${url.pathname.replace(/^\//, '')}${url.search}`;
    } catch {
      return null;
    }
  } else {
    path = trimmed.replace(/^\//, '');
  }
  return path.startsWith('services/data/') ? path : null;
}

function numericTotal(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/** Read the first trustworthy total exposed by a response envelope. */
export function extractTotal(value: unknown): number | null {
  const seen = new WeakSet<object>();
  let frontier: unknown[] = [value];
  for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
    const next: unknown[] = [];
    for (const candidate of frontier) {
      if (!isRecord(candidate) || seen.has(candidate)) continue;
      seen.add(candidate);
      for (const key of TOTAL_KEYS) {
        const total = numericTotal(candidate[key]);
        if (total !== null) return total;
      }
      for (const key of NESTED_KEYS) {
        const nested = candidate[key];
        if (isRecord(nested)) next.push(nested);
      }
    }
    frontier = next;
  }
  return null;
}

function explicitEnd(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of DONE_KEYS) {
    if (value[key] === true) return true;
  }
  for (const key of MORE_KEYS) {
    if (value[key] === false) return true;
  }
  return false;
}

/** Offset endpoints can also announce completion without exposing a cursor. */
export function hasExplicitEnd(value: unknown): boolean {
  const seen = new WeakSet<object>();
  let frontier: unknown[] = [value];
  for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
    const next: unknown[] = [];
    for (const candidate of frontier) {
      if (!isRecord(candidate) || seen.has(candidate)) continue;
      seen.add(candidate);
      if (explicitEnd(candidate)) return true;
      for (const key of NESTED_KEYS) {
        const nested = candidate[key];
        if (Array.isArray(nested)) next.push(...nested);
        else if (isRecord(nested)) next.push(nested);
      }
    }
    frontier = next;
  }
  return false;
}

function explicitMore(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of MORE_KEYS) {
    if (value[key] === true) return true;
  }
  for (const key of DONE_KEYS) {
    if (value[key] === false) return true;
  }
  return false;
}

function declaredParam(record: Record<string, unknown>): string | null {
  for (const key of ['param', 'parameter', 'pageParameter']) {
    const value = record[key];
    if (typeof value === 'string' && /^[A-Za-z0-9_$-]{1,64}$/.test(value)) return value;
  }
  return null;
}

function cursorFromValue(key: string, value: unknown, parent: Record<string, unknown>): Omit<Continuation, 'total' | 'hasMore' | 'uncertain'> | null {
  const param = declaredParam(parent) ?? PARAM_BY_KEY[key] ?? null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const nextPath = normalizeNextPath(trimmed);
    return { cursor: nextPath ? null : trimmed, param, nextPath };
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return { cursor: String(value), param, nextPath: null };
  }
  if (!isRecord(value)) return null;

  // Object-shaped continuations such as `next: { cursor, param }` or
  // `pagination: { token, url }` carry their own transport hints.
  for (const inner of ['nextToken', 'token', 'cursor', 'value', 'locator', 'after']) {
    const candidate = value[inner];
    if (typeof candidate === 'string' && candidate.trim()) {
      return {
        cursor: candidate.trim(),
        param: declaredParam(value) ?? declaredParam(parent) ?? PARAM_BY_KEY[inner] ?? param,
        nextPath: null,
      };
    }
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate)) {
      return {
        cursor: String(candidate),
        param: declaredParam(value) ?? declaredParam(parent) ?? PARAM_BY_KEY[inner] ?? param,
        nextPath: null,
      };
    }
  }
  for (const inner of ['url', 'href', 'nextUrl', 'path', 'nextRecordsUrl']) {
    const candidate = value[inner];
    if (typeof candidate === 'string') {
      const nextPath = normalizeNextPath(candidate);
      if (nextPath) return { cursor: null, param, nextPath };
    }
  }
  return null;
}

/**
 * Find a continuation anywhere in a response without treating an unrelated
 * `next: true` flag or a `total` field as a cursor.
 */
export function extractContinuation(value: unknown): Continuation {
  const total = extractTotal(value);
  const empty: Continuation = {
    cursor: null,
    param: null,
    nextPath: null,
    total,
    hasMore: explicitMore(value),
    uncertain: explicitMore(value),
  };

  const seen = new WeakSet<object>();
  let sawMore = empty.hasMore;
  let frontier: unknown[] = [value];
  for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
    const next: unknown[] = [];
    for (const candidate of frontier) {
      if (!isRecord(candidate) || seen.has(candidate)) continue;
      seen.add(candidate);

      if (explicitMore(candidate)) sawMore = true;
      if (explicitEnd(candidate)) return { ...empty, hasMore: false, uncertain: false };

      for (const key of TOKEN_KEYS) {
        const found = cursorFromValue(key, candidate[key], candidate);
        if (!found) continue;
        return { ...found, total, hasMore: true, uncertain: false };
      }

      for (const key of NESTED_KEYS) {
        const nested = candidate[key];
        if (Array.isArray(nested)) next.push(...nested);
        else if (isRecord(nested)) next.push(nested);
      }
    }
    frontier = next;
  }

  return { ...empty, hasMore: sawMore, uncertain: sawMore };
}

function pathOffset(path: string): number | null {
  try {
    const value = new URL(path, 'https://dcat.local').searchParams.get('offset');
    if (value === null || !/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Offset endpoints such as DMOs expose no next-page URL. A full page means
 * another page may exist; a short page is the end unless a total says otherwise.
 */
export function offsetContinuation(
  decoded: unknown,
  requestPath: string,
  pageSize: number,
  pageItemCount: number,
): Continuation {
  const total = extractTotal(decoded);
  if (hasExplicitEnd(decoded)) {
    return { cursor: null, param: 'offset', nextPath: null, total, hasMore: false, uncertain: false };
  }
  const offset = pathOffset(requestPath) ?? 0;
  const loaded = offset + pageItemCount;
  // A reported total is authoritative: a full final page must not trigger one
  // more request. This matters for one-record fallback pages, where every
  // non-empty page is "full" by definition.
  const hasMore = pageItemCount > 0
    && (total !== null ? loaded < total : pageItemCount >= pageSize);
  return {
    cursor: hasMore ? String(loaded) : null,
    param: 'offset',
    nextPath: null,
    total,
    hasMore,
    uncertain: false,
  };
}

/** One shared wording for a page-size reduction, so the info warning fires once per family. */
export const PAGE_SIZE_REDUCED_MESSAGE =
  'Page size was reduced after a response was too large or timed out; loading continues with smaller pages.';

/** Honest wording for an empty page that still advertises more results. */
export function emptyPageMessage(label: string, reported: number | null): string {
  const tail = 'This often means the signed-in user can see the count but not the records.';
  return reported !== null
    ? `Salesforce reports ${reported} ${label} records but returned an empty page, so loading stopped. ${tail}`
    : `Salesforce returned an empty page but indicated more ${label} records, so loading stopped. ${tail}`;
}

/** Replace one query parameter on an allowlisted path, preserving the rest. */
export function replaceQueryParam(path: string, param: string, value: string): string {
  try {
    const url = new URL(path, 'https://dcat.local');
    url.searchParams.set(param, value);
    return `${url.pathname.replace(/^\//, '')}${url.search}`;
  } catch {
    return path;
  }
}

/** The page-size parameter carried by a path, if it has one (`limit` or `batchSize`). */
export function pageSizeParamForPath(path: string): { param: string; value: number } | null {
  try {
    const params = new URL(path, 'https://dcat.local').searchParams;
    for (const param of ['limit', 'batchSize']) {
      const raw = params.get(param);
      if (raw === null) continue;
      const value = Number(raw);
      if (Number.isSafeInteger(value) && value >= 1) return { param, value };
      return null;
    }
  } catch {
    // A malformed path simply has no readable page size.
  }
  return null;
}

/** Rewrite only the page-size parameter (`limit` or `batchSize`) to a fixed value. */
export function setPageSizeParam(path: string, value: number): string | null {
  const current = pageSizeParamForPath(path);
  if (!current || !Number.isSafeInteger(value) || value < 1) return null;
  return replaceQueryParam(path, current.param, String(value));
}

/**
 * Step the page size one rung down a fixed ladder, keeping `offset`, tokens and
 * filters untouched. Returns null when already at (or below) the smallest rung.
 */
export function stepDownLimit(path: string, ladder: readonly number[]): string | null {
  const current = pageSizeParamForPath(path)?.value;
  if (current === undefined) return null;
  const next = ladder.filter((rung) => rung < current).sort((a, b) => b - a)[0];
  return next === undefined ? null : setPageSizeParam(path, next);
}

/** Step the page size one rung up a fixed ladder; null when already at the top. */
export function stepUpLimit(path: string, ladder: readonly number[]): string | null {
  const current = pageSizeParamForPath(path)?.value;
  if (current === undefined) return null;
  const next = ladder.filter((rung) => rung > current).sort((a, b) => a - b)[0];
  return next === undefined ? null : setPageSizeParam(path, next);
}

/**
 * Page cap scaled to the data: the configured cap is a floor, and a family with
 * a known total always gets at least enough pages to reach it (plus slack for
 * short or repeated pages). Loop guards still stop a runaway continuation.
 */
export function effectiveMaxPages(floor: number, total: number | null, pageSize: number | null): number {
  if (total === null || pageSize === null || total < 0 || pageSize < 1) return floor;
  return Math.max(floor, Math.ceil(total / pageSize) + 10);
}

function endpointOf(path: string): string {
  try {
    return new URL(path, 'https://dcat.local').pathname.replace(/\/+$/, '').toLowerCase();
  } catch {
    return (path.split('?')[0] ?? path).replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Append or replace a cursor on an already allowlisted Data 360 REST path.
 * A URL-style cursor that leaves the current endpoint is ignored: following it
 * would let one family's response redirect a read into an unrelated REST path.
 */
export function buildNextPath(path: string, continuation: Continuation): string {
  if (continuation.nextPath) {
    // Query-only continuations (`?offset=20`) apply to the current endpoint.
    if (continuation.nextPath.startsWith('?')) {
      const base = path.split('?')[0] ?? path;
      return `${base}${continuation.nextPath}`;
    }
    return endpointOf(continuation.nextPath) === endpointOf(path) ? continuation.nextPath : path;
  }
  if (!continuation.cursor) return path;
  const param = continuation.param ?? 'nextToken';
  try {
    const url = new URL(path, 'https://dcat.local');
    url.searchParams.set(param, continuation.cursor);
    return `${url.pathname.replace(/^\//, '')}${url.search}`;
  } catch {
    const separator = path.includes('?') ? '&' : '?';
    return `${path}${separator}${param}=${encodeURIComponent(continuation.cursor)}`;
  }
}
