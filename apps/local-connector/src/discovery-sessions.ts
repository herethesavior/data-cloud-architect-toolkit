import { randomBytes } from 'node:crypto';
import { RESOURCE_FAMILIES } from '@dcat/core';
import type { InventorySnapshot, OrgSummary, ResourceFamily } from '@dcat/core';
import { CliError, safeErrorMessage } from '@dcat/salesforce-cli';
import {
  advanceProgressiveDiscovery,
  initializeProgressiveDiscovery,
  interruptProgressiveDiscovery,
  interruptProgressiveFamilies,
  isProgressiveDiscoveryActive,
  progressiveSnapshot,
  restartProgressiveDiscovery,
  resumeProgressiveDiscovery,
  resumeSuspendedProgressiveDiscovery,
  setIncludeOptionalFamilies,
  suspendProgressiveDiscovery,
} from '@dcat/data360-api';
import { recordApiVersionResolution, refreshCliStatus } from './state.ts';
import type { AppState, DiscoverySessionRecord } from './state.ts';
import { demoInventory } from '@dcat/test-fixtures';

const SESSION_TTL_MS = 10 * 60_000;
const MAX_SESSIONS = 20;
const BATCH_DELAY_MS = 25;

// A session is not registered until its API version probe finishes. Serialize
// starts per state so two overlapping requests cannot both build a runner for
// the same alias and publish competing generations into the shared cache.
const startsByState = new WeakMap<AppState, Map<string, Promise<void>>>();

interface CallerAbortLink {
  signal: AbortSignal;
  handler: () => void;
}

// A reused session can be refreshed from several callers. Keep only the latest
// abort binding so one cancelled poll cannot stop a later refresh's runner.
const callerAborts = new WeakMap<DiscoverySessionRecord, CallerAbortLink>();

function unbindCallerAbort(record: DiscoverySessionRecord): void {
  const previous = callerAborts.get(record);
  if (previous) previous.signal.removeEventListener('abort', previous.handler);
  callerAborts.delete(record);
}

function bindCallerAbort(
  state: AppState,
  record: DiscoverySessionRecord,
  signal?: AbortSignal,
  scope: 'session' | 'families' = 'session',
  families: readonly ResourceFamily[] = [],
): boolean {
  unbindCallerAbort(record);
  if (!signal) return true;
  // An already-aborted caller must not stop a session other callers own:
  // report the abort instead and let the caller fail without side effects.
  if (signal.aborted) return false;
  const handler = () => {
    if (scope === 'families') {
      unbindCallerAbort(record);
      if (!isCurrent(state, record)) return;
      interruptProgressiveFamilies(record.state, families, 'page refresh cancelled');
      publish(state, record);
      return;
    }
    stopSession(state, record);
  };
  signal.addEventListener('abort', handler, { once: true });
  callerAborts.set(record, { signal, handler });
  return true;
}

function serializeStart<T>(state: AppState, alias: string, operation: () => Promise<T>): Promise<T> {
  let byAlias = startsByState.get(state);
  if (!byAlias) {
    byAlias = new Map();
    startsByState.set(state, byAlias);
  }
  const previous = byAlias.get(alias) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const settled = current.then(() => undefined, () => undefined);
  byAlias.set(alias, settled);
  void settled.finally(() => {
    if (byAlias.get(alias) === settled) byAlias.delete(alias);
  });
  return current;
}

export interface DiscoverySessionResult {
  sessionId: string;
  snapshot: InventorySnapshot;
}

export interface DiscoverySessionOptions {
  sessionId?: string;
  refresh?: boolean;
  resume?: boolean;
  family?: ResourceFamily;
  /** Families to re-run inside an existing session; omitted means all of them. */
  families?: readonly ResourceFamily[];
  /** Settings opt-out for the optional families; default loads them. */
  includeOptionalFamilies?: boolean;
  /** Request cancellation, including the version probe before a session exists. */
  signal?: AbortSignal;
}

function newId(): string {
  return randomBytes(12).toString('base64url');
}

function resultOf(record: DiscoverySessionRecord): DiscoverySessionResult {
  return { sessionId: record.id, snapshot: record.latest };
}

function isExpired(record: DiscoverySessionRecord): boolean {
  return Date.now() - record.updatedAt > SESSION_TTL_MS;
}

function stopSession(state: AppState, record: DiscoverySessionRecord): void {
  unbindCallerAbort(record);
  record.controller.abort();
  state.discoverySessions.delete(record.id);
  if (state.discoveryByAlias.get(record.alias) === record.id) {
    state.discoveryByAlias.delete(record.alias);
  }
}

function pruneSessions(state: AppState): void {
  for (const record of [...state.discoverySessions.values()]) {
    if (isExpired(record)) stopSession(state, record);
  }
  while (state.discoverySessions.size > MAX_SESSIONS) {
    const oldest = [...state.discoverySessions.values()]
      .sort((a, b) => a.updatedAt - b.updatedAt)[0];
    if (!oldest) break;
    stopSession(state, oldest);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isCurrent(state: AppState, record: DiscoverySessionRecord): boolean {
  return state.discoverySessions.get(record.id) === record && !record.controller.signal.aborted;
}

function publish(
  state: AppState,
  record: DiscoverySessionRecord,
  current = record.state,
): void {
  if (!isCurrent(state, record)) return;
  record.latest = progressiveSnapshot(current);
  record.updatedAt = Date.now();
  state.inventoryCache = {
    at: Date.now(),
    alias: record.alias,
    inventory: record.latest,
    // A suspended snapshot can compute as "complete" while rows are missing;
    // it must stay partial for the whole suspension window, not only at the
    // moment suspendDiscoverySessions publishes it.
    partial: current.suspendedForModeSwitch === true || record.latest.progress?.state !== 'complete',
  };
}

async function runSession(state: AppState, record: DiscoverySessionRecord): Promise<void> {
  record.running = true;
  try {
    while (isCurrent(state, record) && isProgressiveDiscoveryActive(record.state)) {
      await advanceProgressiveDiscovery(record.state, {
        // Each committed page is visible immediately, even while the same batch
        // continues with count probes or per-DMO lookups.
        onProgress: (current) => publish(state, record, current),
      });
      publish(state, record);
      if (!isProgressiveDiscoveryActive(record.state)) break;
      await sleep(BATCH_DELAY_MS, record.controller.signal);
    }
  } catch (error) {
    if (!isCurrent(state, record)) return;
    // Terminalize active cursors so a repeated runner exception cannot keep the
    // session alive and make the browser poll forever.
    const reason = error instanceof Error ? error.message : 'unknown error';
    interruptProgressiveDiscovery(record.state, reason);
    publish(state, record);
  } finally {
    record.running = false;
  }
}

function ensureRunner(state: AppState, record: DiscoverySessionRecord): void {
  if (record.running || !isProgressiveDiscoveryActive(record.state)) return;
  // runSession guards its own loop, but a throw from the catch-path publish
  // would reject this floating promise unhandled and kill the process.
  void runSession(state, record).catch((error) => {
    state.logger?.warn('inventory loading failed', { error: safeErrorMessage(error) });
  });
}

/** Start (or reuse) a progressive discovery session and return its first batch. */
export function startDiscoverySession(
  state: AppState,
  org: OrgSummary,
  options: DiscoverySessionOptions = {},
): Promise<DiscoverySessionResult> {
  if (options.signal?.aborted) {
    return Promise.reject(new CliError('COMMAND_FAILED', 'Discovery request was cancelled.'));
  }
  return serializeStart(state, org.alias, () => startDiscoverySessionNow(state, org, options));
}

async function startDiscoverySessionNow(
  state: AppState,
  org: OrgSummary,
  options: DiscoverySessionOptions = {},
): Promise<DiscoverySessionResult> {
  if (state.mode === 'demo') return { sessionId: 'demo', snapshot: demoInventory };
  // Starts are serialized per alias: a caller that disconnected while queued
  // must fail here, before it can stop the live session it queued behind.
  if (options.signal?.aborted) {
    throw new CliError('COMMAND_FAILED', 'Discovery request was cancelled.');
  }
  pruneSessions(state);

  // A scoped refresh reuses the live session and restarts only the requested
  // families. Without a reusable session there is no DMO/DLO seed for derived
  // families such as mappings, so the caller gets a normal first load instead.
  const scopedFamilies = options.families?.filter((family) => RESOURCE_FAMILIES.includes(family));
  if (options.refresh && scopedFamilies?.length && scopedFamilies.length < RESOURCE_FAMILIES.length && !options.sessionId) {
    const activeId = state.discoveryByAlias.get(org.alias);
    const active = activeId ? state.discoverySessions.get(activeId) : undefined;
    if (active && active.alias === org.alias && !isExpired(active)
      && !active.controller.signal.aborted && active.state.apiVersion) {
      setIncludeOptionalFamilies(active.state, options.includeOptionalFamilies);
      resumeSuspendedProgressiveDiscovery(active.state);
      restartProgressiveDiscovery(active.state, scopedFamilies);
      active.generation = active.state.generation;
      publish(state, active);
      // Cancelling a page-level refresh must not discard the reused session:
      // rows from other families are still valid and may still be loading.
      if (!bindCallerAbort(state, active, options.signal, 'families', scopedFamilies)) {
        throw new CliError('COMMAND_FAILED', 'Discovery request was cancelled.');
      }
      ensureRunner(state, active);
      return resultOf(active);
    }
  }

  const reusedId = options.sessionId ?? state.discoveryByAlias.get(org.alias);
  if (reusedId && !options.refresh) {
    const existing = state.discoverySessions.get(reusedId);
    if (existing && existing.alias === org.alias && !isExpired(existing)) {
      setIncludeOptionalFamilies(existing.state, options.includeOptionalFamilies);
      // Returning from demo after a suspension resumes the paused load.
      resumeSuspendedProgressiveDiscovery(existing.state);
      publish(state, existing);
      // The latest caller owns the abort binding (unbinds the previous one);
      // without this, the first caller's disconnect kills a session a later
      // caller is actively waiting on.
      if (!bindCallerAbort(state, existing, options.signal)) {
        throw new CliError('COMMAND_FAILED', 'Discovery request was cancelled.');
      }
      ensureRunner(state, existing);
      return resultOf(existing);
    }
  }

  // Validate a caller-supplied id before stopping any existing work: a rejected
  // request must not abort the target org's current discovery session.
  const conflicting = options.sessionId ? state.discoverySessions.get(options.sessionId) : undefined;
  if (conflicting && conflicting.alias !== org.alias) {
    // SESSION_EXPIRED (not INVALID_ARGUMENT): the status path reports the same
    // condition this way, and the web client recovers from it with a fresh
    // session instead of the too-old-bridge guidance INVALID_ARGUMENT maps to.
    throw new CliError('SESSION_EXPIRED', 'This discovery session belongs to another org.');
  }

  const previousId = state.discoveryByAlias.get(org.alias);
  if (previousId) {
    const previous = state.discoverySessions.get(previousId);
    if (previous) stopSession(state, previous);
  }
  if (conflicting) stopSession(state, conflicting);

  const sessionId = options.sessionId ?? newId();
  const generation = `${Date.now().toString(36)}-${newId().slice(0, 8)}`;
  const controller = new AbortController();
  if (options.signal?.aborted) {
    throw new CliError('COMMAND_FAILED', 'Discovery request was cancelled.');
  }
  // A disconnected browser must not leave the per-alias start lock held by a
  // slow version probe. Once the session exists, bindCallerAbort owns this.
  const abortProbe = () => controller.abort();
  options.signal?.addEventListener('abort', abortProbe, { once: true });
  // Return as soon as the API version is known. The runner publishes every
  // family page to the shared cache, so status polls see rows as they land.
  //
  // The probe is the only unregistered window: applyMode and a compatibility
  // save both bump cacheEpoch (and clear registered sessions), so an epoch
  // change mid-probe supersedes this start. Its resolution must neither
  // overwrite the newer in-memory compatibility nor register a session —
  // in demo mode that would fire CLI calls the switch exists to prevent.
  const epoch = state.cacheEpoch;
  let superseded = false;
  const recordResolution = recordApiVersionResolution(state);
  let progressive;
  try {
    progressive = await initializeProgressiveDiscovery({
      cli: state.cli,
      alias: org.alias,
      org,
      sessionId,
      generation,
      signal: controller.signal,
      includeOptionalFamilies: options.includeOptionalFamilies,
      apiVersionSelection: state.compatibility.selection,
      onApiVersionResolved: (result) => {
        if (state.cacheEpoch !== epoch) {
          superseded = true;
          return;
        }
        recordResolution(result);
      },
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new CliError('COMMAND_FAILED', 'Discovery request was cancelled.', { cause: error });
    }
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', abortProbe);
  }
  if (superseded || state.cacheEpoch !== epoch) {
    // A mode/API-version/org change superseded this probe. Report the same
    // code as an expired session so every recovery layer (web fresh-start,
    // resolveInventory retry) transparently starts over under the new
    // epoch instead of surfacing a hard cancellation to the user.
    controller.abort();
    throw new CliError('SESSION_EXPIRED', 'This discovery session was superseded. Starting a fresh inventory load.');
  }
  const record: DiscoverySessionRecord = {
    id: sessionId,
    alias: org.alias,
    generation,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    state: progressive,
    latest: progressiveSnapshot(progressive),
    controller,
    running: false,
  };
  state.discoverySessions.set(sessionId, record);
  state.discoveryByAlias.set(org.alias, sessionId);
  if (!bindCallerAbort(state, record, options.signal)) {
    stopSession(state, record);
    throw new CliError('COMMAND_FAILED', 'Discovery request was cancelled.');
  }
  publish(state, record);
  ensureRunner(state, record);
  return resultOf(record);
}

/** Read the latest partial/complete snapshot for an opaque session id. */
export async function getDiscoverySession(
  state: AppState,
  org: OrgSummary,
  options: DiscoverySessionOptions,
): Promise<DiscoverySessionResult> {
  if (state.mode === 'demo') return { sessionId: 'demo', snapshot: demoInventory };
  if (!options.sessionId) throw new CliError('INVALID_ARGUMENT', 'A discovery session id is required.');
  pruneSessions(state);
  const record = state.discoverySessions.get(options.sessionId);
  if (!record || record.alias !== org.alias) {
    throw new CliError('SESSION_EXPIRED', 'This discovery session expired. Starting a fresh inventory load.');
  }

  setIncludeOptionalFamilies(record.state, options.includeOptionalFamilies);
  if (options.resume) {
    resumeProgressiveDiscovery(record.state, options.family);
  }
  resumeSuspendedProgressiveDiscovery(record.state);
  // Always republish so an opt-out flip is reflected in this response even
  // when the caller did not ask to resume.
  publish(state, record);
  ensureRunner(state, record);
  return resultOf(record);
}

/**
 * The one mode-switch sequence for both transports (local route and hosted
 * bridge `mode.set`): suspend (or, when erasing, clear) discovery first,
 * then bump the cache epoch and drop the caches so no publish or in-flight
 * completion from before the switch can repopulate them afterwards.
 */
export function applyMode(state: AppState, mode: AppState['mode'], erase = false): void {
  if (erase) clearDiscoverySessions(state);
  else suspendDiscoverySessions(state);
  state.mode = mode;
  state.cacheEpoch += 1;
  state.orgsCache = null;
  state.inventoryCache = null;
  if (mode === 'live') void refreshCliStatus(state).catch(() => undefined);
}

/** Mode changes and workspace resets must abort every in-flight CLI batch. */
export function clearDiscoverySessions(state: AppState): void {
  for (const record of [...state.discoverySessions.values()]) stopSession(state, record);
}

/**
 * A live → demo switch pauses discovery instead of discarding it: rows and
 * cursors stay in memory, the runner stops, and returning to live resumes
 * the same session where it left off. Sessions are keyed by alias, so a
 * suspended record is only ever resumed for its own org.
 */
export function suspendDiscoverySessions(state: AppState): void {
  for (const record of [...state.discoverySessions.values()]) {
    if (record.controller.signal.aborted) continue;
    suspendProgressiveDiscovery(record.state);
    publish(state, record);
    // A suspended snapshot can compute as "complete" while rows are missing;
    // never let the legacy cache serve it as a finished inventory.
    if (state.inventoryCache?.alias === record.alias) state.inventoryCache.partial = true;
  }
}
