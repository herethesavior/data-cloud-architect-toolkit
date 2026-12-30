import type {
  DataMapping,
  InventorySnapshot,
  LiveItem,
  LiveKind,
  LiveLookupResponse,
  LiveLookupStatus,
  OrgSummary,
  RelationshipEdge,
} from '@dcat/core';
import { LIVE_LIMITS } from '@dcat/core';
import {
  buildDmoRelationshipsPath,
  buildMappingPath,
  buildObjectDetailPath,
  buildVersionsPath,
  classifyLiveFailure,
  isMappingAbsence,
  normalizeDmoRelationships,
  normalizeMappings,
  normalizeSingleObject,
  parseJsonResponse,
  resolveApiVersion,
  validateDmoDeveloperName,
} from '@dcat/data360-api';
import type { ObjectDetailFamily, SingleObjectKind } from '@dcat/data360-api';
import { CliError, safeErrorMessage } from '@dcat/salesforce-cli';
import { demoInventory } from '@dcat/test-fixtures';
import { formatDuration } from './bridge-logging.ts';
import type { AppState, LiveFlight } from './state.ts';

/** Live reads running at once per alias. More than this is asked to wait. */
export const LIVE_MAX_CONCURRENT_PER_ALIAS = 2;
/** A found object is reused for this long; the snapshot catches up well within it. */
const OK_TTL_MS = 60_000;
/** A miss is cached briefly so a wrong guess does not spend a CLI call each time. */
const MISS_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 256;
/** The CLI alone takes seconds per read; this is a ceiling, not an expectation. */
const LIVE_READ_TIMEOUT_MS = 45_000;
const LIVE_MAX_OUTPUT_BYTES = 1_000_000;

export class LiveBusyError extends Error {
  constructor() {
    super('Too many live lookups are running for this org. Try again in a moment.');
    this.name = 'LiveBusyError';
  }
}

export interface LiveLookupRequest {
  kind: LiveKind;
  name: string;
  dataspace?: string | null;
  apiVersionHint?: string | undefined;
}

export interface LiveLookupOutcome {
  response: LiveLookupResponse;
  /** `hit`: served from cache, `joined`: shared another caller's read, `miss`: spent a CLI call. */
  cache: 'hit' | 'joined' | 'miss';
  /** How long the read waited in the CLI queue before it started. */
  queuedMs: number | null;
}

const FAMILY_FOR_KIND: Record<SingleObjectKind, ObjectDetailFamily> = {
  dmo: 'dmos',
  dlo: 'dlos',
  stream: 'data-streams',
  insight: 'calculated-insights',
  segment: 'segments',
};

const NOT_OK_MESSAGES: Record<Exclude<LiveLookupStatus, 'ok'>, string> = {
  'not-found': 'The org did not return an object with that name. It may not exist, may sit in a data space this lookup does not search, or may not be visible to this user.',
  forbidden: 'This user is not allowed to read that object.',
  unsupported: 'This org does not offer that kind of metadata.',
};

/** Scope the maps to the current cache epoch: nothing read before a switch survives it. */
function liveState(state: AppState) {
  const live = state.liveLookup;
  if (live.epoch !== state.cacheEpoch) {
    live.epoch = state.cacheEpoch;
    live.cache.clear();
    live.inFlight.clear();
    live.versions.clear();
    live.versionFlights.clear();
    live.active.clear();
  }
  return live;
}

/**
 * Find the org's API version without ever waiting on a full inventory load:
 * the browser's hint, the connector's caches, the running session, then one
 * cheap versions read. A live lookup must not queue behind discovery.
 */
export async function resolveApiVersionOnly(
  state: AppState,
  org: OrgSummary,
  hint?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (hint) return hint;
  const cached = state.inventoryCache?.alias === org.alias ? state.inventoryCache.inventory.apiVersion : null;
  if (cached) return cached;
  const sessionId = state.discoveryByAlias.get(org.alias);
  const record = sessionId ? state.discoverySessions.get(sessionId) : undefined;
  const fromSession = record?.alias === org.alias ? record.latest.apiVersion : null;
  if (fromSession) return fromSession;

  const live = liveState(state);
  const memo = live.versions.get(org.alias);
  if (memo) return memo;
  // One versions read per alias, however many lookups ask at once. It has its own signal: one caller
  // giving up must not cancel it for the others (a cancelled read is simply not remembered).
  let flight = live.versionFlights.get(org.alias);
  if (!flight) {
    const epoch = state.cacheEpoch;
    const created: Promise<string | null> = resolveApiVersion(
      () => state.cli.restGet(org.alias, buildVersionsPath(), { priority: 'interactive' }),
      state.compatibility.selection,
    ).then((resolved) => {
      // After a mode switch or a re-login the org may be a different one: never remember a version across that.
      if (resolved.apiVersion && state.cacheEpoch === epoch) live.versions.set(org.alias, resolved.apiVersion);
      return resolved.apiVersion;
    }).finally(() => {
      if (live.versionFlights.get(org.alias) === created) live.versionFlights.delete(org.alias);
    });
    live.versionFlights.set(org.alias, created);
    flight = created;
  }
  if (!signal) return flight;
  return Promise.race([
    flight,
    new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new CliError('TIMEOUT', 'Live lookup was cancelled.'));
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }),
  ]);
}

function respond(
  request: LiveLookupRequest,
  apiVersion: string | null,
  status: LiveLookupStatus,
  extra: Partial<Pick<LiveLookupResponse, 'item' | 'items' | 'truncated' | 'message'>> = {},
): LiveLookupResponse {
  return {
    kind: request.kind,
    name: request.name,
    source: 'live',
    status,
    apiVersion,
    retrievedAt: new Date().toISOString(),
    truncated: false,
    ...(status === 'ok' ? {} : { message: NOT_OK_MESSAGES[status] }),
    ...extra,
  };
}

/** Cut fields, mappings and relationships to the live caps. Returns whether anything was cut. */
export function capLiveResponse(response: LiveLookupResponse): LiveLookupResponse {
  let truncated = response.truncated;
  let item = response.item;
  let items = response.items;

  if (item && 'fields' in item && Array.isArray(item.fields) && item.fields.length > LIVE_LIMITS.fields) {
    item = { ...item, fields: item.fields.slice(0, LIVE_LIMITS.fields) } as LiveItem;
    truncated = true;
  }
  if (items && response.kind === 'mappings-for-dmo') {
    let mappings = items as DataMapping[];
    if (mappings.length > LIVE_LIMITS.mappings) {
      mappings = mappings.slice(0, LIVE_LIMITS.mappings);
      truncated = true;
    }
    items = mappings.map((mapping) => {
      if (mapping.fieldMappings.length <= LIVE_LIMITS.fieldMappingsPerMapping) return mapping;
      truncated = true;
      return { ...mapping, fieldMappings: mapping.fieldMappings.slice(0, LIVE_LIMITS.fieldMappingsPerMapping) };
    });
  } else if (items && response.kind === 'relationships' && items.length > LIVE_LIMITS.relationships) {
    items = (items as RelationshipEdge[]).slice(0, LIVE_LIMITS.relationships);
    truncated = true;
  }

  let capped: LiveLookupResponse = { ...response, ...(item ? { item } : {}), ...(items ? { items } : {}), truncated };
  // Final backstop on the serialized size: halve the biggest list until it fits.
  for (let guard = 0; guard < 8 && JSON.stringify(capped).length > LIVE_LIMITS.bytes; guard += 1) {
    const cappedItem = capped.item;
    if (cappedItem && 'fields' in cappedItem && Array.isArray(cappedItem.fields) && cappedItem.fields.length > 1) {
      capped = {
        ...capped,
        truncated: true,
        item: { ...cappedItem, fields: cappedItem.fields.slice(0, Math.ceil(cappedItem.fields.length / 2)) } as LiveItem,
      };
    } else if (capped.items && capped.items.length > 1) {
      capped = {
        ...capped,
        truncated: true,
        items: capped.items.slice(0, Math.ceil(capped.items.length / 2)) as DataMapping[] | RelationshipEdge[],
      };
    } else {
      break;
    }
  }
  return capped;
}

async function readLive(
  state: AppState,
  org: OrgSummary,
  request: LiveLookupRequest,
  apiVersion: string,
  signal: AbortSignal,
  onStart: () => void,
): Promise<LiveLookupResponse> {
  const name = validateDmoDeveloperName(request.name);
  const dataspace = request.dataspace?.trim() || null;
  const context = {
    orgId: org.orgId ?? org.alias,
    orgAlias: org.alias,
    apiVersion,
    retrievedAt: new Date().toISOString(),
  };
  const options = {
    signal,
    timeoutMs: LIVE_READ_TIMEOUT_MS,
    maxOutputBytes: LIVE_MAX_OUTPUT_BYTES,
    priority: 'interactive' as const,
    onStart,
  };

  try {
    if (request.kind === 'mappings-for-dmo') {
      const path = buildMappingPath(name, apiVersion, dataspace);
      let raw: unknown;
      try {
        raw = parseJsonResponse(await state.cli.restGet(org.alias, path, options), 'Mappings');
      } catch (error) {
        // A DMO nothing maps to answers NOT_FOUND: an empty result, not a failure.
        if (isMappingAbsence(error)) return respond(request, apiVersion, 'ok', { items: [] });
        throw error;
      }
      const { items } = normalizeMappings(raw, { ...context, endpoint: path });
      return capLiveResponse(respond(request, apiVersion, 'ok', { items }));
    }
    if (request.kind === 'relationships') {
      const path = buildDmoRelationshipsPath(name, apiVersion, dataspace);
      const raw = parseJsonResponse(await state.cli.restGet(org.alias, path, options), 'Relationships');
      const { items } = normalizeDmoRelationships(raw, { ...context, endpoint: path });
      return capLiveResponse(respond(request, apiVersion, 'ok', { items }));
    }

    const family = FAMILY_FOR_KIND[request.kind];
    const path = buildObjectDetailPath(family, name, apiVersion, dataspace);
    const raw = parseJsonResponse(await state.cli.restGet(org.alias, path, options), 'Object detail');
    const item = normalizeSingleObject(request.kind, raw, { ...context, endpoint: path }, name);
    return item
      ? capLiveResponse(respond(request, apiVersion, 'ok', { item }))
      : respond(request, apiVersion, 'not-found');
  } catch (error) {
    if (error instanceof CliError && (error.code === 'INVALID_ARGUMENT' || error.code === 'OUTPUT_LIMIT')) throw error;
    // Cancellation and real failures propagate; org answers become a status.
    if (signal.aborted) throw error;
    const failure = classifyLiveFailure(error);
    if (failure.status === 'error') throw error;
    return respond(request, apiVersion, failure.status, { message: failure.message });
  }
}

function demoMatches(inventory: InventorySnapshot, request: LiveLookupRequest): LiveLookupResponse {
  const wanted = request.name.trim().toLowerCase();
  const same = (value: string | null | undefined) => (value ?? '').toLowerCase() === wanted;
  const apiVersion = inventory.apiVersion ?? null;
  const found = (item: LiveItem | undefined) =>
    item ? respond(request, apiVersion, 'ok', { item }) : respond(request, apiVersion, 'not-found');

  switch (request.kind) {
    case 'dmo': return capLiveResponse(found(inventory.dmos.find((entry) => same(entry.apiName))));
    case 'dlo': return capLiveResponse(found(inventory.dlos.find((entry) => same(entry.apiName))));
    case 'stream': return found(inventory.dataStreams.find((entry) => same(entry.apiName)));
    case 'insight': return found(inventory.calculatedInsights.find((entry) => same(entry.apiName)));
    case 'segment': return found(inventory.segments.find((entry) => same(entry.apiName)));
    case 'mappings-for-dmo':
      return capLiveResponse(respond(request, apiVersion, 'ok', {
        items: inventory.mappings.filter((mapping) => same(mapping.targetObject)),
      }));
    case 'relationships':
      return capLiveResponse(respond(request, apiVersion, 'ok', {
        items: inventory.relationships.filter((edge) => same(edge.source) || same(edge.target)),
      }));
  }
}

/** Demo mode serves the labelled sample inventory, exactly like the other demo routes. */
export function lookupDemoMetadata(request: LiveLookupRequest): LiveLookupResponse {
  validateDmoDeveloperName(request.name);
  return demoMatches(demoInventory, request);
}

function cacheKey(state: AppState, org: OrgSummary, request: LiveLookupRequest, apiVersion: string): string {
  return [
    state.cacheEpoch,
    org.alias,
    apiVersion,
    request.kind,
    request.name.trim().toLowerCase(),
    request.dataspace?.trim().toLowerCase() ?? '',
  ].join('|');
}

function remember(live: ReturnType<typeof liveState>, key: string, response: LiveLookupResponse): void {
  if (live.cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = live.cache.keys().next().value;
    if (oldest !== undefined) live.cache.delete(oldest);
  }
  live.cache.set(key, {
    expiresAt: Date.now() + (response.status === 'ok' ? OK_TTL_MS : MISS_TTL_MS),
    value: response,
  });
}

/**
 * Read one named metadata object (or a DMO's mappings / relationships) from the
 * org right now, ahead of any queued discovery reads. Reuses a recent answer,
 * shares an identical read already running, and never runs more than
 * {@link LIVE_MAX_CONCURRENT_PER_ALIAS} reads at once for one alias.
 */
export async function lookupLiveMetadata(
  state: AppState,
  org: OrgSummary,
  request: LiveLookupRequest,
  signal: AbortSignal,
): Promise<LiveLookupOutcome> {
  validateDmoDeveloperName(request.name);
  const startedAt = Date.now();
  const apiVersion = await resolveApiVersionOnly(state, org, request.apiVersionHint, signal);
  if (!apiVersion) {
    // Not knowing the version is a failure to ask, not an answer about the org: an error is never cached, so the
    // next question tries again, where a 200 saying "unsupported" would be remembered for a minute.
    throw new CliError('UNEXPECTED_RESPONSE', 'The org did not report which API version to use just now. Try again in a moment.');
  }

  const live = liveState(state);
  const key = cacheKey(state, org, request, apiVersion);
  const cached = live.cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { response: cached.value as LiveLookupResponse, cache: 'hit', queuedMs: null };
  }

  let flight = live.inFlight.get(key);
  const joined = flight !== undefined;
  if (!flight) {
    const running = live.active.get(org.alias) ?? 0;
    if (running >= LIVE_MAX_CONCURRENT_PER_ALIAS) throw new LiveBusyError();
    live.active.set(org.alias, running + 1);

    // The shared read has its own controller: one waiting caller disconnecting
    // must not cancel the read for the others. It stops only when every
    // waiter has gone.
    const controller = new AbortController();
    const queuedAt = Date.now();
    let queuedMs: number | null = null;
    const created: LiveFlight = { run: Promise.resolve(), controller, waiters: 0 };
    // A mode switch or re-login starts the maps over. A read that began before it must not write into,
    // or free a slot in, the new epoch's maps.
    const epoch = state.cacheEpoch;
    created.run = (async (): Promise<LiveLookupOutcome> => {
      try {
        const response = await readLive(state, org, request, apiVersion, controller.signal, () => {
          queuedMs = Date.now() - queuedAt;
        });
        if (state.cacheEpoch === epoch) remember(live, key, response);
        return { response, cache: 'miss', queuedMs };
      } finally {
        if (state.cacheEpoch === epoch) {
          const count = live.active.get(org.alias) ?? 1;
          if (count <= 1) live.active.delete(org.alias);
          else live.active.set(org.alias, count - 1);
          if (live.inFlight.get(key) === created) live.inFlight.delete(key);
        }
      }
    })();
    live.inFlight.set(key, created);
    flight = created;
  }

  const current = flight;
  current.waiters += 1;
  // This caller stops waiting as soon as it is cancelled, even if others keep
  // the read alive.
  let onAbort: () => void = () => undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new CliError('TIMEOUT', 'Live lookup was cancelled.'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const outcome = await Promise.race([current.run as Promise<LiveLookupOutcome>, cancelled]);
    state.logger?.info('live lookup finished', {
      kind: request.kind,
      duration: formatDuration(Date.now() - startedAt),
      ...(outcome.queuedMs === null ? {} : { queued: formatDuration(outcome.queuedMs) }),
      cache: joined ? 'joined' : outcome.cache,
    });
    return joined ? { ...outcome, cache: 'joined' } : outcome;
  } catch (error) {
    state.logger?.warn('live lookup failed', {
      kind: request.kind,
      duration: formatDuration(Date.now() - startedAt),
      error: safeErrorMessage(error),
    });
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    current.waiters -= 1;
    if (current.waiters <= 0) {
      // Nobody is waiting any more: stop the read, and stop offering it, so a question asked straight after
      // starts its own read instead of joining one that is being cancelled.
      if (live.inFlight.get(key) === current) live.inFlight.delete(key);
      current.controller.abort();
    }
  }
}
