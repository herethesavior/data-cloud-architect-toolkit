import {
  BRIDGE_PROBE_MAX_TIMEOUT_MS,
  BRIDGE_PROBE_TIMEOUT_MS,
  createApiVersionStatus,
  inferOrgEnvironment,
  RELAY_OPERATION_TIMEOUT_MS,
} from '@dcat/core';
import type {
  ApiVersionSelection,
  ApiVersionStatus,
  BridgeStatus,
  CliStatus,
  ConnectorHealth,
  InventorySnapshot,
  LiveKind,
  LiveLookupResponse,
  OrgSummary,
  RelayOperation,
  RelayPairing,
  RelayRequestState,
  ResourceFamily,
  SessionInfo,
  TransformBundle,
} from '@dcat/core';
import { withFamilyDefaults } from './inventory.ts';
import { getLoadOptionalFamilies } from './preferences.ts';
import { isHosted } from './hosted.ts';
import { isFullRefresh, scopeInventorySnapshot } from './refreshScope.ts';

export class ApiError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

interface ErrorPayload {
  error?: { code?: string; message?: string };
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  token?: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const SESSION_TIMEOUT_MS = 15_000;
/** One Salesforce CLI read takes seconds; the connector's own ceiling is 45 s. */
const LIVE_LOOKUP_TIMEOUT_MS = 50_000;
const RELAY_POLL_TIMEOUT_MS = 10_000;

interface TimedSignal {
  signal?: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
}

/** Combine caller cancellation with a hard deadline so no request can hang forever. */
function createTimedSignal(signal: AbortSignal | undefined, timeoutMs?: number): TimedSignal {
  if (!signal && !timeoutMs) return { signal: undefined, didTimeout: () => false, cleanup: () => {} };

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener('abort', onAbort, { once: true });

  const timer = timeoutMs === undefined ? undefined : window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

/** Older bridges return `unknown`; upgrade them from the same safe URL metadata. */
function normalizeOrg(org: OrgSummary): OrgSummary {
  const environment = inferOrgEnvironment(org);
  return environment === org.environment ? org : { ...org, environment };
}

function normalizeOrgs(orgs: OrgSummary[]): OrgSummary[] {
  return orgs.map(normalizeOrg);
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const timed = createTimedSignal(options.signal, options.timeoutMs);
  try {
    const response = await fetch(path, {
      method: options.method ?? 'GET',
      headers: {
        ...(options.token ? { 'x-dcat-token': options.token } : {}),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: timed.signal,
      credentials: 'same-origin',
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as ErrorPayload | null;
      throw new ApiError(
        payload?.error?.code ?? 'REQUEST_FAILED',
        payload?.error?.message ?? 'The request could not be completed.',
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      // An HTML error page or a truncated body produces a native SyntaxError.
      throw new ApiError('BAD_RESPONSE', 'The service returned an unexpected response. Try again.');
    }
  } catch (error) {
    if (timed.didTimeout()) throw new ApiError('TIMEOUT', 'The request took too long. Try again.');
    if (options.signal?.aborted) throw new ApiError('ABORTED', 'Request cancelled.');
    if (error instanceof ApiError) throw error;
    throw new ApiError('NETWORK_ERROR', "We couldn't reach the service. Check your connection and try again.");
  } finally {
    timed.cleanup();
  }
}

let cachedSession: Promise<SessionInfo> | null = null;

export function getSession(): Promise<SessionInfo> {
  cachedSession ??= request<SessionInfo>('/api/session', { timeoutMs: SESSION_TIMEOUT_MS }).catch((error: unknown) => {
    // A failed request must not poison the cache: "Try again" has to work.
    cachedSession = null;
    throw error;
  });
  return cachedSession;
}

export function setCachedSession(session: SessionInfo): void {
  cachedSession = Promise.resolve(session);
}

export function clearCachedSession(): void {
  cachedSession = null;
}

/** Token-authenticated call that retries once if the connector restarted. */
async function requestWithToken<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const session = await getSession();
  const withToken: RequestOptions = { ...options, token: session.token };
  try {
    return await request<T>(path, withToken);
  } catch (error) {
    // The local connector rotates its token on every run. A restart while the UI
    // is open invalidates the cached one, so refresh once and retry the call.
    if (!(error instanceof ApiError) || error.code !== 'INVALID_SESSION_TOKEN') throw error;
    clearCachedSession();
    const refreshed = await getSession();
    return request<T>(path, { ...withToken, token: refreshed.token });
  }
}

async function postJson<T>(
  path: string,
  body: unknown,
  options: Pick<RequestOptions, 'signal' | 'timeoutMs'> = {},
): Promise<T> {
  return requestWithToken<T>(path, { method: 'POST', body, ...options });
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new ApiError('ABORTED', 'Request cancelled.'));
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new ApiError('ABORTED', 'Request cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const PROGRESS_POLL_MS = 750;

interface InventorySessionResult {
  sessionId: string;
  snapshot: InventorySnapshot;
}

export interface InventoryRequestOptions {
  force?: boolean;
  signal?: AbortSignal;
  sessionId?: string;
  resume?: boolean;
  family?: ResourceFamily;
  /** Families to refresh when this is a scoped page refresh. */
  families?: readonly ResourceFamily[];
  /** Settings opt-out for the optional families; defaults to the stored preference. */
  includeOptionalFamilies?: boolean;
  /** Called for every partial snapshot so the UI can render rows immediately. */
  onSnapshot?: (snapshot: InventorySnapshot) => void;
}


// The Worker relay accepts one operation at a time. React Query can fire an
// org-list refresh while an inventory load or org login is still in flight, so
// serialize calls here instead of surfacing BRIDGE_BUSY for ordinary navigation.
let relayChain: Promise<unknown> = Promise.resolve();

async function hostedUsesFixtures(): Promise<boolean> {
  return (await getSession()).mode === 'demo';
}

/** Send one typed operation to the paired local bridge and wait for its result. */
async function relayCall<T>(operation: RelayOperation, signal?: AbortSignal, onChunk?: (value: T) => void): Promise<T> {
  if (signal?.aborted) throw new ApiError('ABORTED', 'Request cancelled.');
  const session = await getSession();
  let token = session.token;

  /**
   * Discovery polls for minutes. A session replaced while it runs invalidates
   * the token captured at the start, so every request refreshes it once instead
   * of failing an otherwise valid operation at the next poll.
   */
  const relayRequest = async <T>(path: string, options: RequestOptions): Promise<T> => {
    try {
      return await request<T>(path, { ...options, token });
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'INVALID_SESSION_TOKEN') throw error;
      clearCachedSession();
      token = (await getSession()).token;
      return request<T>(path, { ...options, token });
    }
  };

  // Abort releases the UI, then best-effort cancels the queued relay request so
  // a reload cannot hit BRIDGE_BUSY behind an abandoned operation.
  let activeRequestId: string | null = null;
  let ackedChunkIndex: number | null = null;
  let cancelSent = false;
  // The next relay caller must wait for the cancellation to land server-side,
  // not just for its POST to start: a create that overtakes the cancel hits
  // BRIDGE_BUSY against the operation being abandoned. Deferred (rather than
  // the send promise itself) because the send may only start after the
  // aborted caller has already released the chain slot.
  let finishCancel: () => void = () => undefined;
  const cancelSettled = new Promise<void>((resolve) => { finishCancel = resolve; });
  const cancelRelayRequest = (id: string) => {
    if (cancelSent) return;
    cancelSent = true;
    // Long-running operations refresh the token mid-flight. Cancelling with the
    // original token would leave the bridge operation running until its deadline.
    const send = (cancelToken: string) => request('/api/relay/cancel', {
      method: 'POST',
      token: cancelToken,
      body: { requestId: id },
      timeoutMs: SESSION_TIMEOUT_MS,
    });
    void send(token).catch(async (error) => {
      if (!(error instanceof ApiError) || error.code !== 'INVALID_SESSION_TOKEN') return;
      clearCachedSession();
      token = (await getSession()).token;
      await send(token);
    }).catch(() => undefined).then(() => finishCancel(), () => finishCancel());
  };
  // The next relay caller waits for an aborted call's create POST to settle,
  // but not for the rest of that call: the browser is already released and the
  // abandoned request is cancelled by id as soon as it exists.
  let finishCreate: () => void = () => undefined;
  const createSettled = new Promise<void>((resolve) => { finishCreate = resolve; });
  let onAbort: (() => void) | undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      if (activeRequestId) cancelRelayRequest(activeRequestId);
      reject(new ApiError('ABORTED', 'Request cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  const execute = async (): Promise<T> => {
    try {
      if (signal?.aborted) throw new ApiError('ABORTED', 'Request cancelled.');
      if (isHosted() && await hostedUsesFixtures() && operation.operation !== 'cli.status') {
        throw new ApiError('INVALID_ARGUMENT', 'Switch to live mode to use the local bridge.');
      }
      let deadline = Date.now() + RELAY_OPERATION_TIMEOUT_MS[operation.operation];
      // Chunk arrivals prove progress past the original deadline (the relay
      // grants stored chunks a delivery grace), so extend the client budget
      // per chunk — bounded so a dripping bridge cannot extend forever.
      const hardDeadline = deadline + 600_000;
      const createRequest = () => relayRequest<{ id: string }>('/api/relay/requests', {
        method: 'POST',
        body: operation,
        // Do not abort the create POST itself: if the worker already queued the
        // request, the caller needs its id to send an explicit cancellation.
        timeoutMs: RELAY_POLL_TIMEOUT_MS,
      });

      let created!: { id: string };
      try {
        created = await createRequest();
      } catch (error) {
        // A slow creation response is recoverable: the Worker reuses the id of an
        // identical active request, so retrying cannot enqueue a duplicate.
        if (!(error instanceof ApiError && error.code === 'TIMEOUT') || Date.now() >= deadline) throw error;
        created = await createRequest();
      }
      activeRequestId = created.id;
      if (signal?.aborted) {
        cancelRelayRequest(created.id);
        throw new ApiError('ABORTED', 'Request cancelled.');
      }
      // The relay slot is identified now. Later polls can keep running while a
      // cancelled caller releases the queue.
      finishCreate();

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new ApiError('ABORTED', 'Request cancelled.');
        let state: RelayRequestState;
        try {
          // The Durable Object holds this read until the request settles, so
          // progressive discovery costs one session read per status poll.
          const ack = ackedChunkIndex === null ? '' : `&ack=${ackedChunkIndex}`;
          state = await relayRequest<RelayRequestState>(`/api/relay/requests/${encodeURIComponent(created.id)}?wait=1${ack}`, {
            signal,
            timeoutMs: RELAY_POLL_TIMEOUT_MS,
          });
        } catch (error) {
          if (signal?.aborted) throw new ApiError('ABORTED', 'Request cancelled.');
          // A slow status poll is recoverable until the operation deadline. Keep
          // polling so a bridge that answers late still completes the user action.
          if (error instanceof ApiError && error.code === 'TIMEOUT' && Date.now() < deadline) {
            await wait(Math.min(1_200, Math.max(0, deadline - Date.now())), signal);
            continue;
          }
          throw error;
        }
        if (signal?.aborted) throw new ApiError('ABORTED', 'Request cancelled.');
        if (state.status === 'completed') return state.result as T;
        // The Worker can split an oversized inventory into consecutive polls.
        // Emit each partial result immediately; the final poll completes normally.
        if (state.chunked && state.result !== null && state.result !== undefined) {
          // Only acknowledge a chunk that actually reached the caller. The next
          // poll uses this index so a timeout can re-deliver rather than skip it.
          ackedChunkIndex = state.chunkIndex ?? null;
          deadline = Math.max(deadline, Math.min(hardDeadline, Date.now() + 30_000));
          onChunk?.(state.result as T);
          continue;
        }
        if (state.status === 'failed' || state.status === 'expired') {
          throw new ApiError(state.error?.code ?? 'RELAY_FAILED', 'The local bridge request failed.');
        }
        await wait(Math.min(1_200, Math.max(0, deadline - Date.now())), signal);
      }

      // A deadline is a give-up too: release the single relay slot even though
      // the user did not press Cancel. Otherwise BRIDGE_BUSY blocks later loads.
      if (activeRequestId) cancelRelayRequest(activeRequestId);
      throw new ApiError('RELAY_TIMEOUT', 'The local bridge did not answer in time. Check that it is still running.');
    } finally {
      // Covers early failures before a relay request id exists.
      finishCreate();
      // No cancellation was sent on this path, so nothing can overtake the
      // next caller; release it here instead of stranding the queue.
      if (!cancelSent) finishCancel();
    }
  };

  const result = relayChain.then(execute);
  const settled = Promise.race([result, cancellation]);
  // A normal caller keeps the queue until it settles. An aborted caller only
  // blocks the next one until its un-abortable create POST has resolved and
  // its cancellation has landed; the abandoned request then cannot steal
  // that next caller's slot.
  relayChain = settled.then(
    () => undefined,
    () => Promise.all([createSettled, cancelSettled]).then(() => undefined),
  );
  try {
    return await settled;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    activeRequestId = null;
  }
}

function snapshotWithOrg(snapshot: InventorySnapshot): InventorySnapshot {
  return { ...withFamilyDefaults(snapshot), org: normalizeOrg(snapshot.org) };
}

async function startInventorySession(
  alias: string,
  options: InventoryRequestOptions,
  hostedLive: boolean,
): Promise<InventorySessionResult> {
  const operation: RelayOperation = {
    operation: 'inventory.start',
    alias,
    sessionId: options.sessionId,
    refresh: options.force,
    families: options.families ? [...options.families] : undefined,
    // Only the opt-out is sent; absence means the bridge default (on), which
    // also keeps older bridges that strip unknown keys fully compatible.
    // Send explicit values (both directions): an older bridge strips the
    // unknown key, which defaults to "on" there.
    includeOptionalFamilies: options.includeOptionalFamilies,
  };
  if (hostedLive) {
    return relayCall<InventorySessionResult>(operation, options.signal, (chunk) => options.onSnapshot?.(chunk.snapshot));
  }
  return requestWithToken<InventorySessionResult>(`/api/orgs/${encodeURIComponent(alias)}/inventory/session`, {
    method: 'POST',
    body: {
      sessionId: options.sessionId,
      refresh: options.force,
      ...(options.families ? { families: [...options.families] } : {}),
      ...(options.includeOptionalFamilies !== undefined
        ? { includeOptionalFamilies: options.includeOptionalFamilies }
        : {}),
    },
    signal: options.signal,
    timeoutMs: RELAY_OPERATION_TIMEOUT_MS['inventory.start'],
  });
}

async function readInventorySession(
  alias: string,
  sessionId: string,
  options: InventoryRequestOptions,
  hostedLive: boolean,
): Promise<InventorySessionResult> {
  const includeOptionalFamilies = options.includeOptionalFamilies;
  const operation: RelayOperation = {
    operation: 'inventory.status',
    alias,
    sessionId,
    resume: options.resume,
    family: options.family,
    includeOptionalFamilies,
  };
  if (hostedLive) {
    return relayCall<InventorySessionResult>(operation, options.signal, (chunk) => options.onSnapshot?.(chunk.snapshot));
  }
  return requestWithToken<InventorySessionResult>(
    `/api/orgs/${encodeURIComponent(alias)}/inventory/session/${encodeURIComponent(sessionId)}`,
    {
      method: 'POST',
      body: {
        resume: options.resume,
        family: options.family,
        ...(includeOptionalFamilies !== undefined ? { includeOptionalFamilies } : {}),
      },
      signal: options.signal,
      timeoutMs: RELAY_OPERATION_TIMEOUT_MS['inventory.status'],
    },
  );
}

/**
 * A missing progressive endpoint means the bridge or connector predates
 * session-based loading (bridge < 0.1.5) and cannot load inventory at all;
 * transport and relay failures must surface unchanged. Match on codes so a
 * copy change cannot silently misread the signal. Each transport signals a
 * missing endpoint with its own code: a local route 404s (NOT_FOUND), while
 * a hosted bridge rejects the unknown operation as INVALID_ARGUMENT — a
 * hosted NOT_FOUND means something else (e.g. a relay mismatch) and must
 * surface as-is.
 */
function isUnsupportedProgressiveError(error: unknown, hostedLive: boolean): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.code === 'INVALID_ARGUMENT') return true;
  if (!hostedLive && error.code === 'NOT_FOUND') return true;
  return false;
}

/** Start once, then poll the connector's accumulated snapshot until it settles. */
async function progressiveInventory(
  alias: string,
  options: InventoryRequestOptions,
  hostedLive: boolean,
): Promise<InventorySnapshot> {
  let result = options.sessionId
    ? await readInventorySession(alias, options.sessionId, options, hostedLive)
    : await startInventorySession(alias, options, hostedLive);
  let snapshot = snapshotWithOrg(result.snapshot);
  options.onSnapshot?.(snapshot);

  // A resume clears failed families once. Repeating it on every poll would hide
  // a second failure and turn a bounded retry into an endless retry loop.
  const pollOptions: InventoryRequestOptions = { ...options, resume: false };
  // A terminal `partial` snapshot has no active cursors; polling it again can
  // never add rows and would keep the shared spinner alive indefinitely.
  while (snapshot.progress?.state === 'running') {
    await wait(PROGRESS_POLL_MS, options.signal);
    result = await readInventorySession(alias, result.sessionId, pollOptions, hostedLive);
    snapshot = snapshotWithOrg(result.snapshot);
    options.onSnapshot?.(snapshot);
  }
  return snapshot;
}

async function bridgeStatus(options: { signal?: AbortSignal } = {}): Promise<BridgeStatus> {
  if (isHosted()) {
    return request<BridgeStatus>('/api/relay/status', { signal: options.signal, timeoutMs: SESSION_TIMEOUT_MS });
  }
  // Local parity with the hosted branch: the caller's signal and a hard
  // timeout both apply (getSession's shared promise is not cancellable and
  // is intentionally left to settle on its own).
  const [health, session] = await Promise.all([
    request<ConnectorHealth>('/api/health', { signal: options.signal, timeoutMs: SESSION_TIMEOUT_MS }),
    getSession(),
  ]);
  return {
    paired: true,
    mode: session.mode,
    version: health.version,
    cli: health.cli,
    compatibility: health.compatibility ?? createApiVersionStatus(),
    lastSeenAt: health.time,
    relay: 'connected',
    working: false,
    canRepairPairing: false,
    pairing: null,
    // The local connector is the agent in this mode; report its real version
    // so diagnostics render the same version row as a paired hosted bridge.
    agentVersion: health.version,
    latestVersion: null,
    updateAvailable: false,
    selfUpdateSupported: false,
  };
}

export const api = {
  health: async (): Promise<ConnectorHealth> => {
    if (isHosted()) {
      const status = await bridgeStatus();
      return {
        status: status.mode === 'demo' || status.relay === 'connected' ? 'ok' : 'degraded',
        mode: status.mode,
        version: status.version,
        time: new Date().toISOString(),
        cli: status.cli,
        compatibility: status.compatibility ?? createApiVersionStatus(),
      };
    }
    return request<ConnectorHealth>('/api/health', { timeoutMs: SESSION_TIMEOUT_MS });
  },
  orgs: async (options: { signal?: AbortSignal } = {}): Promise<OrgSummary[]> => {
    if (isHosted() && !await hostedUsesFixtures()) {
      return normalizeOrgs(await relayCall<OrgSummary[]>({ operation: 'org.list' }, options.signal));
    }
    return normalizeOrgs(await request<OrgSummary[]>('/api/orgs', {
      signal: options.signal,
      timeoutMs: RELAY_OPERATION_TIMEOUT_MS['org.list'],
    }));
  },
  org: async (alias: string): Promise<OrgSummary> => {
    if (isHosted() && !await hostedUsesFixtures()) {
      const orgs = normalizeOrgs(await relayCall<OrgSummary[]>({ operation: 'org.list' }));
      const found = orgs.find((entry) => entry.alias === alias);
      if (!found) throw new ApiError('ORG_NOT_FOUND', 'Org alias is not authenticated.');
      return found;
    }
    return normalizeOrg(await request<OrgSummary>(`/api/orgs/${encodeURIComponent(alias)}`, {
      timeoutMs: RELAY_OPERATION_TIMEOUT_MS['org.list'],
    }));
  },
  inventory: async (alias: string, options: InventoryRequestOptions = {}): Promise<InventorySnapshot> => {
    const hostedLive = isHosted() && !await hostedUsesFixtures();
    // A scoped refresh still receives a complete connector snapshot, but only
    // the requested families are allowed to replace cached rows in the UI.
    const scopeFamilies = options.families && !isFullRefresh(options.families) ? options.families : undefined;
    const baseOptions: InventoryRequestOptions = options.includeOptionalFamilies === undefined
      ? { ...options, includeOptionalFamilies: getLoadOptionalFamilies() }
      : options;
    const requestOptions: InventoryRequestOptions = scopeFamilies
      ? {
          ...baseOptions,
          onSnapshot: (snapshot) => options.onSnapshot?.(scopeInventorySnapshot(snapshot, scopeFamilies)),
        }
      : baseOptions;
    // Two bounded recoveries: drop a stale session id, then force a brand new
    // session. A connector that keeps reporting expiry must surface the error
    // rather than sending the caller into an endless retry loop.
    const run = async (attempt: number, requestOptions: InventoryRequestOptions): Promise<InventorySnapshot> => {
      try {
        return await progressiveInventory(alias, requestOptions, hostedLive);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'SESSION_EXPIRED' && attempt < 2) {
          const recovered: InventoryRequestOptions = {
            ...requestOptions,
            sessionId: undefined,
            force: attempt > 0 ? true : requestOptions.force,
          };
          return run(attempt + 1, recovered);
        }
        // A relay that still rejects a result gets one fresh, forced session;
        // replaying the same terminal session can never produce new rows.
        if (error instanceof ApiError && error.code === 'RESPONSE_TOO_LARGE' && attempt < 1) {
          return run(attempt + 1, { ...requestOptions, sessionId: undefined, force: true });
        }
        // A bridge or connector too old to expose the progressive operations
        // (bridge < 0.1.5) cannot load inventory anymore. Surface update
        // guidance instead of the raw rejection; every other failure throws as-is.
        if (!isUnsupportedProgressiveError(error, hostedLive)) throw error;
        throw new ApiError('BRIDGE_TOO_OLD', 'Your bridge or local connector is too old to load inventory.');
      }
    };
    const snapshot = await run(0, requestOptions);
    return scopeFamilies ? scopeInventorySnapshot(snapshot, scopeFamilies) : snapshot;
  },
  transformBundle: async (
    alias: string,
    id: string,
    options: {
      signal?: AbortSignal;
      apiVersion?: string | null;
      /**
       * A person is waiting on this one (a question being answered): read it
       * ahead of queued background loading, and only the definition, not run
       * history or schedule. Local connector only; the hosted relay ignores it.
       */
      forQuestion?: boolean;
    } = {},
  ): Promise<TransformBundle> => {
    const apiVersion = options.apiVersion?.trim() || undefined;
    if (isHosted() && !await hostedUsesFixtures()) {
      return relayCall<TransformBundle>(
        { operation: 'transform.get', alias, id, ...(apiVersion ? { apiVersion } : {}) },
        options.signal,
      );
    }
    const params = new URLSearchParams();
    if (apiVersion) params.set('apiVersion', apiVersion);
    if (options.forQuestion) {
      params.set('priority', 'interactive');
      params.set('scope', 'explanation');
    }
    const query = params.size > 0 ? `?${params.toString()}` : '';
    return request<TransformBundle>(
      `/api/orgs/${encodeURIComponent(alias)}/data-transforms/${encodeURIComponent(id)}${query}`,
      { signal: options.signal, timeoutMs: RELAY_OPERATION_TIMEOUT_MS['transform.get'] },
    );
  },
  /**
   * One named Data 360 metadata object read from the org right now, for a
   * question asked while the inventory is still loading. Local connector only.
   */
  liveMetadata: async (
    alias: string,
    kind: LiveKind,
    name: string,
    options: { signal?: AbortSignal; apiVersion?: string | null; dataspace?: string | null } = {},
  ): Promise<LiveLookupResponse> => {
    if (isHosted()) {
      throw new ApiError('UNSUPPORTED', 'Live lookups are available when you run DCAT on your own computer.');
    }
    const params = new URLSearchParams();
    if (options.apiVersion?.trim()) params.set('apiVersion', options.apiVersion.trim());
    if (options.dataspace?.trim()) params.set('dataspace', options.dataspace.trim());
    const query = params.size > 0 ? `?${params.toString()}` : '';
    return request<LiveLookupResponse>(
      `/api/orgs/${encodeURIComponent(alias)}/live/${kind}/${encodeURIComponent(name)}${query}`,
      { signal: options.signal, timeoutMs: LIVE_LOOKUP_TIMEOUT_MS },
    );
  },
  refreshOrgs: async (options: { signal?: AbortSignal } = {}): Promise<OrgSummary[]> => {
    if (isHosted() && !await hostedUsesFixtures()) {
      return normalizeOrgs(await relayCall<OrgSummary[]>({ operation: 'org.list' }, options.signal));
    }
    return normalizeOrgs(await postJson<OrgSummary[]>('/api/orgs/refresh', {}, {
      signal: options.signal,
      timeoutMs: RELAY_OPERATION_TIMEOUT_MS['org.list'],
    }));
  },
  refreshCli: async (options: { signal?: AbortSignal } = {}): Promise<CliStatus> => {
    if (isHosted()) {
      const status = await bridgeStatus(options);
      return status.cli;
    }
    return postJson<CliStatus>('/api/cli/refresh', {}, { signal: options.signal, timeoutMs: RELAY_OPERATION_TIMEOUT_MS['cli.status'] });
  },
  /**
   * Liveness check used by the UI. The hosted relay wakes the bridge's held
   * poll and waits for a fresh check-in; it never queues a user operation.
   */
  checkBridgeStatus: async (options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<BridgeStatus> => {
    if (isHosted()) {
      const requested = options.timeoutMs;
      const timeoutMs = typeof requested === 'number' && Number.isFinite(requested)
        ? Math.min(Math.max(requested, 250), BRIDGE_PROBE_MAX_TIMEOUT_MS)
        : BRIDGE_PROBE_TIMEOUT_MS;
      const query = timeoutMs === BRIDGE_PROBE_TIMEOUT_MS ? '' : `?timeoutMs=${encodeURIComponent(String(timeoutMs))}`;
      return requestWithToken<BridgeStatus>(`/api/relay/status/check${query}`, {
        signal: options.signal,
        timeoutMs: timeoutMs + 3_000,
      });
    }
    return bridgeStatus(options);
  },
  compatibility: async (): Promise<ApiVersionStatus> => {
    if (isHosted()) return (await bridgeStatus()).compatibility ?? createApiVersionStatus();
    return request<ApiVersionStatus>('/api/compatibility', { timeoutMs: SESSION_TIMEOUT_MS });
  },
  setCompatibility: async (selection: ApiVersionSelection): Promise<ApiVersionStatus> => {
    if (isHosted()) {
      if (await hostedUsesFixtures()) {
        throw new ApiError('INVALID_ARGUMENT', 'Switch to live mode before changing the API version.');
      }
      return relayCall<ApiVersionStatus>({ operation: 'compatibility.set', selection });
    }
    return postJson<ApiVersionStatus>('/api/compatibility', selection, {
      timeoutMs: RELAY_OPERATION_TIMEOUT_MS['compatibility.set'],
    });
  },
  setMode: async (
    mode: 'live' | 'demo',
    options: { erase?: boolean } = {},
  ): Promise<{ mode: 'live' | 'demo' }> => {
    const result = await postJson<{ mode: 'live' | 'demo' }>(
      '/api/mode',
      options.erase ? { mode, erase: true } : { mode },
      { timeoutMs: RELAY_OPERATION_TIMEOUT_MS['mode.set'] },
    );
    clearCachedSession();
    return result;
  },
  connectOrg: async (
    alias: string,
    instanceUrl?: string,
    browser?: 'chrome' | 'edge' | 'firefox',
    options: { signal?: AbortSignal } = {},
  ): Promise<OrgSummary> => {
    if (isHosted() && await hostedUsesFixtures()) {
      throw new ApiError('INVALID_ARGUMENT', 'Switch to live mode before connecting an org.');
    }
    if (isHosted()) {
      const connected = await relayCall<OrgSummary>({
        operation: 'org.connect',
        alias,
        ...(instanceUrl ? { instanceUrl } : {}),
        ...(browser ? { browser } : {}),
      }, options.signal);
      return normalizeOrg({ ...connected, instanceUrl: connected.instanceUrl ?? instanceUrl ?? null });
    }
    const connected = await postJson<OrgSummary>('/api/orgs/connect', {
      alias,
      ...(instanceUrl ? { instanceUrl } : {}),
      ...(browser ? { browser } : {}),
    }, { signal: options.signal, timeoutMs: RELAY_OPERATION_TIMEOUT_MS['org.connect'] });
    return normalizeOrg({ ...connected, instanceUrl: connected.instanceUrl ?? instanceUrl ?? null });
  },
  bridgeStatus,
  relayPairing: (): Promise<RelayPairing> => requestWithToken<RelayPairing>('/api/relay/pairing', { method: 'POST', timeoutMs: SESSION_TIMEOUT_MS }),
  unpairBridge: (): Promise<{ paired: false }> => postJson<{ paired: false }>('/api/relay/unpair', {}, { timeoutMs: SESSION_TIMEOUT_MS }),
};
