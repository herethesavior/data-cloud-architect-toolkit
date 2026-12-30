import type { LiveKind, LiveLookupResponse } from '@dcat/core';
import type { CitableKind } from './citations.ts';

/**
 * Live lookups: while the inventory is still loading, a record the snapshot
 * does not have yet can be read straight from the org by its exact API name.
 *
 * The code, not the model, decides when that is allowed (see `mayStillArrive`):
 * only for a family that is still loading, never for a family that is fully
 * loaded or that this user cannot read. A live read costs seconds because the
 * Salesforce CLI starts a process for it, so every lookup that the snapshot can
 * answer is answered from the snapshot.
 */

/** The same rule the connector enforces before it builds a path from a name. */
export const API_NAME = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

export interface LiveRequest {
  kind: LiveKind;
  name: string;
  dataspace?: string | null;
}

export type LiveLookupFn = (request: LiveRequest, signal: AbortSignal) => Promise<LiveLookupResponse>;

/** A record read live, kept so a citation to it can be shown and labelled. */
export interface LiveRecord {
  kind: CitableKind;
  apiName: string;
  label: string;
  retrievedAt: string;
}

export function liveRecordKey(kind: CitableKind, apiName: string): string {
  return `${kind}:${apiName}`.toLowerCase();
}

/** How long a tool waits on one live read before answering with what it has. */
export const LIVE_SOFT_BUDGET_MS = 25_000;
/** Live reads one question may start, and how many may run at once. */
export const LIVE_LOOKUPS_PER_QUESTION = 4;
export const LIVE_CONCURRENCY = 2;

/**
 * Which kind of object an API name names, when its suffix says: `__dlm` is a
 * data model object, `__dll` a data lake object, `__cio` a calculated insight.
 * Names without a known suffix return null (the caller tries both object kinds).
 */
export function kindFromSuffix(name: string): 'dmo' | 'dlo' | 'insight' | null {
  if (/__dlm$/i.test(name)) return 'dmo';
  if (/__dll$/i.test(name)) return 'dlo';
  if (/__cio$/i.test(name)) return 'insight';
  return null;
}

export type LiveOutcome<T> =
  | { type: 'ok'; value: T }
  /** The org has no such record, or this user cannot see it. */
  | { type: 'absent' }
  | { type: 'blocked'; status: 'forbidden' | 'unsupported'; message: string }
  /** The read did not finish within the soft budget; it keeps going and will be cached. */
  | { type: 'slow' }
  /** The read could not be made (busy, offline, hosted). */
  | { type: 'failed' };

/** Run one live read, turning every way it can end into a value the tool can describe. */
export async function attemptLive(
  lookup: LiveLookupFn,
  request: LiveRequest,
  signal: AbortSignal,
  softBudgetMs = LIVE_SOFT_BUDGET_MS,
): Promise<LiveOutcome<LiveLookupResponse>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<'slow'>((resolve) => {
    timer = setTimeout(() => resolve('slow'), softBudgetMs);
  });
  try {
    const result = await Promise.race([lookup(request, signal), slow]);
    if (result === 'slow') return { type: 'slow' };
    if (result.status === 'ok') return { type: 'ok', value: result };
    if (result.status === 'not-found') return { type: 'absent' };
    return { type: 'blocked', status: result.status, message: result.message ?? '' };
  } catch (error) {
    if (signal.aborted) throw error;
    return { type: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

/** Wait for a promise, but only up to a budget. On overrun the promise keeps running (and fills its cache). */
export async function withinBudget<T>(promise: Promise<T>, ms: number): Promise<{ type: 'value'; value: T } | { type: 'slow' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<{ type: 'slow' }>((resolve) => {
    timer = setTimeout(() => resolve({ type: 'slow' }), ms);
  });
  try {
    return await Promise.race([promise.then((value) => ({ type: 'value' as const, value })), slow]);
  } finally {
    clearTimeout(timer);
  }
}
