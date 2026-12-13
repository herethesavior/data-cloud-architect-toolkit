/// <reference types="@cloudflare/workers-types" />
import {
  apiVersionStatusSchema,
  BRIDGE_PROBE_MAX_TIMEOUT_MS,
  BRIDGE_PROBE_TIMEOUT_MS,
  BRIDGE_STALE_AFTER_MS,
  chunkRelayResult,
  cliStatusSchema,
  relayOperationSchema,
  relayResponseSchema,
  type ApiVersionStatus,
  type CliStatus,
  type RelayOperation,
  type RelayRequestState,
  type RelayResponse,
  type RelayTask,
} from '@dcat/core';
import { constantTimeEquals, tokenFingerprint } from './crypto.ts';
import { sanitizeExternalText } from './errors.ts';

/** Long-poll window. Short enough for fast pickup, long enough to avoid idle request churn. */
export const RELAY_LONG_POLL_MS = 20_000;
/** Browser request-state polls are held until this request finishes or the window elapses. */
export const RELAY_REQUEST_LONG_POLL_MS = 8_000;
const SEEN_THROTTLE_MS = 20_000;
/** One result is retained per session; this caps a hostile or accidental giant payload. */
export const MAX_RELAY_RESPONSE_BYTES = 5 * 1024 * 1024;
/** Stored chunks stay deliverable briefly past the queue deadline: the bucket
 * of time between the bridge responding and the browser acknowledging the
 * last chunk must not turn a fully stored result into an expiry. */
export const CHUNK_DELIVERY_GRACE_MS = 120_000;
/** A claimed task whose poll response never reached the bridge is redelivered after this age (read-only ops only). */
export const STALE_CLAIM_REDELIVER_MS = 30_000;
/**
 * Only pure reads may be redelivered after a lost claim response. Everything
 * else (org.connect, bridge.update, inventory.start, mode.set,
 * compatibility.set) has local side effects a blind re-execution could
 * duplicate or undo; those expire and the caller retries explicitly.
 */
const RECLAIMABLE_OPERATIONS: ReadonlySet<string> = new Set([
  'cli.status', 'org.list', 'inventory.status', 'transform.get',
]);
/**
 * Completed-result dedupe is only safe for operations a client creates
 * once and retries on a lost response — never for polled operations like
 * inventory.status, where an identical re-queue is the next legitimate
 * poll and deduping would freeze progress for the whole window.
 */
const COMPLETED_DEDUPE_OPERATIONS: ReadonlySet<string> = new Set(['org.connect', 'bridge.update']);
/** An identical operation re-queued this soon after completion returns the completed result instead of re-executing. */
const COMPLETED_REQUEUE_DEDUPE_MS = 30_000;

export interface SqlResultLike {
  toArray(): Array<Record<string, unknown>>;
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlResultLike;
}

interface StoredRequest {
  id: string;
  operation: RelayOperation;
  createdAt: number;
  expiresAt: number;
  claimedAt: number | null;
  response: RelayResponse | null;
  respondedAt: number | null;
}

export interface RelayAgentSnapshot {
  lastSeenAt: number | null;
  agentVersion: string | null;
  cli: CliStatus;
  compatibility: ApiVersionStatus | null;
  working: boolean;
}

function emptyCli(): CliStatus {
  return { installed: false, version: null, error: null };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function error(code: string, message: string, status: number): Response {
  return json({ error: { code, message } }, status);
}

async function readBody<T>(request: Request): Promise<T | null> {
  try {
    return await request.json() as T;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCli(value: unknown): CliStatus | null {
  const parsed = cliStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseCompatibility(value: unknown): ApiVersionStatus | null {
  const parsed = apiVersionStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Bridge-supplied text is bounded and redacted at ingestion, never rejected for size. */
export function boundCli(cli: CliStatus): CliStatus {
  return {
    ...cli,
    version: cli.version?.slice(0, 64) ?? null,
    error: cli.error ? sanitizeExternalText(cli.error) : cli.error,
  };
}

export function boundCompatibility(compatibility: ApiVersionStatus): ApiVersionStatus {
  const boundText = (value: string | null | undefined): string | null | undefined =>
    value === null || value === undefined ? value : sanitizeExternalText(value).slice(0, 64);
  return {
    ...compatibility,
    used: boundText(compatibility.used),
    latest: boundText(compatibility.latest),
    recommended: sanitizeExternalText(compatibility.recommended).slice(0, 64),
    verifiedAt: boundText(compatibility.verifiedAt),
    supported: compatibility.supported.slice(0, 128).map((version) => version.slice(0, 64)),
  };
}

function sanitizeResponse(response: RelayResponse): RelayResponse {
  if (response.ok) return response;
  return {
    ...response,
    error: {
      code: response.error.code.slice(0, 64),
      message: sanitizeExternalText(response.error.message),
    },
  };
}

export interface RelayCoreHooks {
  /** Schedule the DO alarm (runtime shell wires this to storage.setAlarm). */
  scheduleAlarm?: (timestamp: number) => void;
}

/**
 * Worker↔DO protocol level. Bump whenever the Worker starts requiring a DO
 * endpoint older deployments do not have (v2: the pairing claim). The Worker
 * probes `/protocol` so a stale DO Worker deployment is reported as outdated
 * instead of failing pairing with a generic relay error. The Pages site and
 * this DO class deploy separately, so the two versions can drift.
 */
export const RELAY_DO_PROTOCOL_VERSION = 2;

/** Claimed pairing redemptions expire quickly; the claim only covers init+save. */
const PAIR_CLAIM_TTL_MS = 120_000;
/** Never-initialized objects (bogus tokens) are wiped after a day. */
const UNINITIALIZED_CLEANUP_MS = 24 * 60 * 60_000;

/**
 * All hot relay state lives in one SQLite-backed Durable Object per agent token.
 * This class is deliberately free of Durable Object globals so the logic can be
 * unit-tested with an injected SQL shim; `RelaySessionDO` below is the runtime shell.
 */
export class RelayDurableObjectCore {
  private readonly waiters = new Set<() => void>();
  private readonly requestWaiters = new Map<string, Set<() => void>>();

  constructor(
    private readonly sql: SqlStorageLike,
    private readonly hooks: RelayCoreHooks = {},
  ) {
    this.ensureSchema();
    if (!this.hooks.scheduleAlarm) return;
    if (this.getMeta('session_id') === null && this.getMeta('claim_fingerprint') === null) {
      this.hooks.scheduleAlarm(Date.now() + UNINITIALIZED_CLEANUP_MS);
      return;
    }
    // Objects created before alarms existed have an expiry on record but no
    // alarm pending; schedule theirs on first instantiation after deploy.
    const expiresAt = this.getMetaNumber('session_expires_at') ?? this.getMetaNumber('claim_expires_at');
    if (expiresAt !== null) this.hooks.scheduleAlarm(expiresAt);
  }

  /**
   * Alarm handler: wipe expired sessions and never-initialized objects so
   * abandoned pairings and bogus-token objects do not accumulate forever.
   * Returns the next alarm timestamp, or null when no alarm remains.
   */
  alarm(): number | null {
    const now = Date.now();
    if (this.getMeta('session_id') !== null) {
      const expiresAt = this.getMetaNumber('session_expires_at');
      if (expiresAt !== null && now >= expiresAt) {
        this.wipe();
        return null;
      }
      return expiresAt;
    }
    const claimExpiresAt = this.getMetaNumber('claim_expires_at');
    if (claimExpiresAt === null || now >= claimExpiresAt) {
      this.wipe();
      return null;
    }
    return claimExpiresAt;
  }

  private wipe(): void {
    this.sql.exec('DELETE FROM relay_meta');
    this.sql.exec('DELETE FROM current_request');
  }

  private ensureSchema(): void {
    this.sql.exec('CREATE TABLE IF NOT EXISTS relay_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS current_request (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      id TEXT NOT NULL,
      operation TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      claimed_at INTEGER,
      response TEXT,
      responded_at INTEGER
    )`);
  }

  private getMeta(key: string): string | null {
    const row = this.sql.exec('SELECT value FROM relay_meta WHERE key = ?', key).toArray()[0];
    return typeof row?.value === 'string' ? row.value : null;
  }

  private getMetaNumber(key: string): number | null {
    const value = this.getMeta(key);
    if (value === null) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(`INSERT INTO relay_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
  }

  private clearMeta(): void {
    this.sql.exec('DELETE FROM relay_meta');
  }

  private clearChunks(): void {
    const count = this.getMetaNumber('chunk_count') ?? 0;
    for (let index = 0; index < count; index += 1) {
      this.sql.exec('DELETE FROM relay_meta WHERE key = ?', `chunk_${index}`);
    }
    this.sql.exec('DELETE FROM relay_meta WHERE key = ?', 'chunk_count');
    this.sql.exec('DELETE FROM relay_meta WHERE key = ?', 'chunk_index');
    this.sql.exec('DELETE FROM relay_meta WHERE key = ?', 'chunk_stored_at');
    this.sql.exec('DELETE FROM relay_meta WHERE key = ?', 'chunked_completed_count');
  }

  /** Chunked results get a delivery grace past the queue deadline (see CHUNK_DELIVERY_GRACE_MS). */
  private chunkEffectiveExpiry(request: StoredRequest): number {
    if (this.getMetaNumber('chunk_count') === null) return request.expiresAt;
    const storedAt = this.getMetaNumber('chunk_stored_at');
    return storedAt === null
      ? request.expiresAt
      : Math.max(request.expiresAt, storedAt + CHUNK_DELIVERY_GRACE_MS);
  }

  private async authorized(body: Record<string, unknown>): Promise<string | null> {
    const token = body.agentToken;
    if (typeof token !== 'string' || token.length < 16) return null;
    if (this.getMeta('revoked') === '1') return null;
    const sessionId = this.getMeta('session_id');
    if (!sessionId) return null;
    const expiresAt = this.getMetaNumber('session_expires_at');
    if (expiresAt !== null && Date.now() > expiresAt) return null;
    const fingerprint = await tokenFingerprint(token);
    return constantTimeEquals(fingerprint, this.getMeta('token_fingerprint') ?? '') ? sessionId : null;
  }

  private readRequest(): StoredRequest | null {
    const row = this.sql.exec(`SELECT id, operation, created_at, expires_at, claimed_at, response, responded_at
      FROM current_request WHERE slot = 1`).toArray()[0];
    if (!row || typeof row.id !== 'string' || typeof row.operation !== 'string') return null;
    const operation = relayOperationSchema.safeParse(JSON.parse(row.operation));
    if (!operation.success) return null;
    const createdAt = Number(row.created_at);
    const expiresAt = Number(row.expires_at);
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return null;
    const response = typeof row.response === 'string'
      ? relayResponseSchema.safeParse(JSON.parse(row.response)).data ?? null
      : null;
    return {
      id: row.id,
      operation: operation.data,
      createdAt,
      expiresAt,
      claimedAt: row.claimed_at === null || row.claimed_at === undefined ? null : Number(row.claimed_at),
      response,
      respondedAt: row.responded_at === null || row.responded_at === undefined ? null : Number(row.responded_at),
    };
  }

  private saveRequest(request: StoredRequest): void {
    // Replacing a cancelled request must not erase the evidence: keep a
    // tombstone so a browser still polling the old id reads CANCELLED
    // instead of a bare NOT_FOUND after the slot is overwritten.
    const previous = this.readRequest();
    if (previous && this.getMeta('canceled_request_id') === previous.id) {
      this.setMeta('canceled_tombstone_id', previous.id);
    }
    this.clearChunks();
    this.setMeta('canceled_request_id', '');
    this.sql.exec('DELETE FROM current_request');
    this.sql.exec(`INSERT INTO current_request
      (slot, id, operation, created_at, expires_at, claimed_at, response, responded_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
    request.id,
    JSON.stringify(request.operation),
    request.createdAt,
    request.expiresAt,
    request.claimedAt,
    request.response ? JSON.stringify(request.response) : null,
    request.respondedAt);
  }

  private pendingChunkCount(): number {
    const count = this.getMetaNumber('chunk_count');
    const index = this.getMetaNumber('chunk_index');
    return count === null || index === null ? 0 : Math.max(0, count - index);
  }

  private requestState(request: StoredRequest, now: number): RelayRequestState {
    if (this.getMeta('canceled_request_id') === request.id) {
      return {
        id: request.id,
        status: 'failed',
        result: null,
        error: { code: 'CANCELLED', message: 'The request was cancelled.' },
      };
    }
    if (request.response) {
      if (!request.response.ok) {
        return { id: request.id, status: 'failed', result: null, error: request.response.error };
      }
      // A chunk-promoted completion stored only the last chunk as the plain
      // response; keep reporting the chunked completion so a re-read after a
      // lost final acknowledgement is not mistaken for a complete result.
      const completedChunks = this.getMetaNumber('chunked_completed_count');
      return completedChunks !== null
        ? {
          id: request.id,
          status: 'completed',
          result: request.response.result,
          error: null,
          chunked: true,
          hasMore: false,
          chunkIndex: completedChunks - 1,
          chunkCount: completedChunks,
        }
        : { id: request.id, status: 'completed', result: request.response.result, error: null };
    }
    // An expired request must not be kept alive by undelivered chunks: that
    // would hold the single relay slot and block every later operation. The
    // chunk grace only extends delivery of an already-stored result.
    if (this.chunkEffectiveExpiry(request) <= now) {
      return {
        id: request.id,
        status: 'expired',
        result: null,
        error: { code: 'RELAY_TIMEOUT', message: 'The local bridge did not answer in time.' },
      };
    }
    if (this.pendingChunkCount() > 0) {
      return { id: request.id, status: 'running', result: null, error: null, chunked: true, hasMore: true };
    }
    return {
      id: request.id,
      status: request.claimedAt === null ? 'pending' : 'running',
      result: null,
      error: null,
    };
  }

  /**
   * Serve one chunk per poll, but only advance when the browser acknowledges
   * the chunk it received. A dropped or timed-out poll is re-delivered instead
   * of silently skipping rows.
   */
  private nextChunkState(request: StoredRequest, now: number, ack: number | null): RelayRequestState | null {
    if (request.response) return null;
    // A cancelled or expired request must report that terminal state even if a
    // stale poll arrives carrying an acknowledgement.
    if (this.getMeta('canceled_request_id') === request.id || this.chunkEffectiveExpiry(request) <= now) return null;
    const count = this.getMetaNumber('chunk_count');
    let index = this.getMetaNumber('chunk_index');
    if (count === null || index === null) return null;

    if (ack === index && index < count) {
      index += 1;
      this.setMeta('chunk_index', String(index));
    }
    if (index >= count) {
      // The final chunk has been acknowledged. The browser has already merged
      // every earlier chunk, so completing with the last chunk cannot lose rows.
      const raw = this.getMeta(`chunk_${count - 1}`);
      let result: unknown;
      try {
        if (raw === null) throw new Error('missing final chunk');
        result = JSON.parse(raw);
      } catch {
        this.clearChunks();
        return {
          id: request.id,
          status: 'failed',
          result: null,
          error: { code: 'BAD_RESPONSE', message: 'The relay result could not be read.' },
        };
      }
      this.clearChunks();
      this.setMeta('chunked_completed_count', String(count));
      this.sql.exec('UPDATE current_request SET response = ?, responded_at = ? WHERE slot = 1',
        JSON.stringify({ id: request.id, ok: true, result }), now);
      this.wakeRequestWaiters(request.id);
      return {
        id: request.id,
        status: 'completed',
        result,
        error: null,
        chunked: true,
        hasMore: false,
        chunkIndex: count - 1,
        chunkCount: count,
      };
    }

    const raw = this.getMeta(`chunk_${index}`);
    if (raw === null) return null;
    let result: unknown;
    try {
      result = JSON.parse(raw);
    } catch {
      this.clearChunks();
      return {
        id: request.id,
        status: 'failed',
        result: null,
        error: { code: 'BAD_RESPONSE', message: 'The relay result could not be read.' },
      };
    }
    return {
      id: request.id,
      status: 'running',
      result,
      error: null,
      chunked: true,
      hasMore: index + 1 < count,
      chunkIndex: index,
      chunkCount: count,
    };
  }

  private wakeWaiters(): void {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const wake of waiters) wake();
  }

  private wakeRequestWaiters(id: string): void {
    const waiters = this.requestWaiters.get(id);
    if (!waiters) return;
    this.requestWaiters.delete(id);
    for (const wake of waiters) wake();
  }

  private agentSnapshot(): RelayAgentSnapshot {
    const request = this.readRequest();
    const working = request !== null && this.requestState(request, Date.now()).status === 'running';
    const rawCli = this.getMeta('cli');
    let cli: CliStatus | null = null;
    if (rawCli) {
      try {
        cli = parseCli(JSON.parse(rawCli));
      } catch {
        cli = null;
      }
    }
    let compatibility: ApiVersionStatus | null = null;
    const rawCompatibility = this.getMeta('compatibility');
    if (rawCompatibility) {
      try {
        compatibility = parseCompatibility(JSON.parse(rawCompatibility));
      } catch {
        compatibility = null;
      }
    }
    return {
      lastSeenAt: this.getMetaNumber('last_seen_at'),
      agentVersion: this.getMeta('agent_version'),
      cli: cli ?? emptyCli(),
      compatibility,
      working,
    };
  }

  private markSeen(now: number, force = false): void {
    const seen = this.getMetaNumber('last_seen_at');
    if (force || seen === null || now - seen >= SEEN_THROTTLE_MS) {
      this.setMeta('last_seen_at', String(now));
    }
  }

  /**
   * Heartbeats are throttled, but a status probe needs to see every receipt.
   * This sequence changes on any authorized bridge traffic within the probe.
   */
  private noteBridgeActivity(): void {
    const sequence = this.getMetaNumber('activity_seq') ?? 0;
    this.setMeta('activity_seq', String(sequence + 1));
  }

  private updateAgent(body: Record<string, unknown>, now: number): void {
    const cli = parseCli(body.cli);
    const boundedCli = cli ? boundCli(cli) : null;
    if (boundedCli && JSON.stringify(boundedCli) !== this.getMeta('cli')) {
      this.setMeta('cli', JSON.stringify(boundedCli));
    }
    const compatibility = parseCompatibility(body.compatibility);
    const boundedCompatibility = compatibility ? boundCompatibility(compatibility) : null;
    if (boundedCompatibility && JSON.stringify(boundedCompatibility) !== this.getMeta('compatibility')) {
      this.setMeta('compatibility', JSON.stringify(boundedCompatibility));
    }
    const version = typeof body.version === 'string' ? body.version.slice(0, 64) : null;
    if (version && version !== this.getMeta('agent_version')) {
      this.setMeta('agent_version', version);
    }
    this.markSeen(now);
  }

  private claimPending(now: number): RelayTask | null {
    const request = this.readRequest();
    if (!request) return null;
    const status = this.requestState(request, now).status;
    if (status === 'pending') {
      this.sql.exec('UPDATE current_request SET claimed_at = ? WHERE slot = 1', now);
      return {
        id: request.id,
        operation: request.operation,
        createdAt: new Date(request.createdAt).toISOString(),
      };
    }
    // Lost claim response: the bridge repolls (it cannot be executing this
    // task, or it would not be polling), yet the slot stays 'running' until
    // expiry while probes report working:true. Redeliver a stale claim --
    // but only for read-only operations: re-executing org.connect or
    // bridge.update duplicate local side effects, so those expire instead.
    if (status === 'running'
      && request.claimedAt !== null
      && now - request.claimedAt > STALE_CLAIM_REDELIVER_MS
      && !request.response
      && this.pendingChunkCount() === 0
      && this.getMeta('canceled_request_id') !== request.id
      && RECLAIMABLE_OPERATIONS.has(request.operation.operation)) {
      this.sql.exec('UPDATE current_request SET claimed_at = ? WHERE slot = 1', now);
      return {
        id: request.id,
        operation: request.operation,
        createdAt: new Date(request.createdAt).toISOString(),
      };
    }
    return null;
  }

  async init(body: Record<string, unknown>): Promise<Response> {
    const token = body.agentToken;
    if (typeof token !== 'string' || token.length < 16 || typeof body.sessionId !== 'string') {
      return error('INVALID_ARGUMENT', 'Invalid pairing state.', 400);
    }
    const fingerprint = await tokenFingerprint(token);
    this.clearMeta();
    this.sql.exec('DELETE FROM current_request');
    this.setMeta('session_id', body.sessionId);
    this.setMeta('token_fingerprint', fingerprint);
    this.setMeta('paired_at', String(typeof body.pairedAt === 'number' ? body.pairedAt : Date.now()));
    if (typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)) {
      this.setMeta('session_expires_at', String(body.expiresAt));
    }
    this.setMeta('revoked', '0');
    const cli = boundCli(parseCli(body.cli) ?? emptyCli());
    this.setMeta('cli', JSON.stringify(cli));
    const compatibility = parseCompatibility(body.compatibility);
    if (compatibility) {
      this.setMeta('compatibility', JSON.stringify(boundCompatibility(compatibility)));
    }
    const sessionExpiresAt = this.getMetaNumber('session_expires_at');
    if (sessionExpiresAt !== null) this.hooks.scheduleAlarm?.(sessionExpiresAt);
    if (typeof body.agentVersion === 'string') {
      this.setMeta('agent_version', body.agentVersion.slice(0, 64));
    }
    return json({ initialized: true });
  }

  async state(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId || sessionId !== body.sessionId || this.getMeta('revoked') === '1') {
      return error('INVALID_AGENT_TOKEN', 'The bridge pairing is no longer active.', 401);
    }
    return json({ paired: true, ...this.agentSnapshot() });
  }

  /**
   * Wake the bridge's held poll and wait for fresh traffic. A stopped agent
   * leaves its long-poll waiting on the server, so a snapshot read alone cannot
   * tell it apart from a healthy bridge whose heartbeat is still recent.
   */
  async probe(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId || sessionId !== body.sessionId || this.getMeta('revoked') === '1') {
      return error('INVALID_AGENT_TOKEN', 'The bridge pairing is no longer active.', 401);
    }
    const before = this.getMetaNumber('activity_seq') ?? 0;
    // A claimed task keeps the bridge from polling; its running state is proof
    // of life and must not be treated as an offline bridge.
    const initial = this.agentSnapshot();
    if (initial.working) {
      return json({ ...initial, alive: true, working: true });
    }

    this.wakeWaiters();
    const requested = typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
      ? body.timeoutMs
      : BRIDGE_PROBE_TIMEOUT_MS;
    const timeoutMs = Math.min(Math.max(requested, 250), BRIDGE_PROBE_MAX_TIMEOUT_MS);
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      const snapshot = this.agentSnapshot();
      // A request can be claimed without a fresh poll: the held long poll wakes
      // and claims it, but only the bridge's next poll counts as traffic.
      if ((this.getMetaNumber('activity_seq') ?? 0) > before || snapshot.working) {
        return json({ ...snapshot, alive: true, working: snapshot.working });
      }
    }
    const snapshot = this.agentSnapshot();
    return json({ ...snapshot, alive: snapshot.working, working: snapshot.working });
  }

  async poll(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId) {
      return error('INVALID_AGENT_TOKEN', 'The site reset this bridge pairing. Run setup again.', 401);
    }
    const now = Date.now();
    this.updateAgent(body, now);
    this.noteBridgeActivity();
    const immediate = this.claimPending(now);
    if (immediate || body.wait !== true) {
      return json({ status: 'ok', tasks: immediate ? [immediate] : [] });
    }

    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, RELAY_LONG_POLL_MS);
      this.waiters.add(wake);
    });

    // A held poll can span a revocation. Recheck before handing it work so an
    // unpaired bridge exits on this response instead of one poll later.
    if (!(await this.authorized(body))) {
      return error('INVALID_AGENT_TOKEN', 'The site reset this bridge pairing. Run setup again.', 401);
    }
    const task = this.claimPending(Date.now());
    return json({ status: 'ok', tasks: task ? [task] : [] });
  }

  async respond(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId) {
      return error('INVALID_AGENT_TOKEN', 'The site reset this bridge pairing. Run setup again.', 401);
    }
    // A bridge executing a long task cannot poll, but posting its result is
    // proof it is alive. Refresh now so the next request is not falsely stale.
    this.markSeen(Date.now(), true);
    this.noteBridgeActivity();
    const parsed = relayResponseSchema.safeParse(body.response);
    if (!parsed.success) {
      return error('INVALID_ARGUMENT', 'The bridge response is not valid.', 400);
    }
    const response = { success: true as const, data: sanitizeResponse(parsed.data) };
    const request = this.readRequest();
    if (!request || request.id !== response.data.id) {
      return error('NOT_FOUND', 'The bridge response does not match a pending request.', 404);
    }
    if (request.response) return json({ ok: true });
    // A retried respond for an already-chunked result is a duplicate
    // delivery, not new work: resetting chunk_count/chunk_index here would
    // restart delivery the browser is already acknowledging through.
    if (this.getMetaNumber('chunk_count') !== null) return json({ ok: true });
    // A first response landing long after the deadline (past the
    // chunk-delivery grace) must not resurrect an expired request as
    // completed; the browser has already reported the timeout. Duplicate
    // acknowledges above stay ok even inside the grace window.
    if (Date.now() > request.expiresAt + CHUNK_DELIVERY_GRACE_MS) {
      return error('RELAY_TIMEOUT', 'The bridge answered after the request deadline.', 410);
    }
    const bytes = new TextEncoder().encode(JSON.stringify(response.data)).byteLength;
    if (bytes > MAX_RELAY_RESPONSE_BYTES && response.data.ok) {
      // Inventories are safe to split by row. Keeping every chunk under the cap
      // preserves the rows instead of turning a big org into a terminal error.
      const chunkMax = MAX_RELAY_RESPONSE_BYTES - 64 * 1024;
      const chunks = chunkRelayResult(response.data.result, chunkMax);
      if (chunks && chunks.length >= 1 && chunks.every((result) =>
        new TextEncoder().encode(JSON.stringify({ id: response.data.id, ok: true, result })).byteLength
          <= MAX_RELAY_RESPONSE_BYTES)) {
        this.clearChunks();
        this.setMeta('chunk_count', String(chunks.length));
        this.setMeta('chunk_index', '0');
        this.setMeta('chunk_stored_at', String(Date.now()));
        chunks.forEach((result, index) => this.setMeta(`chunk_${index}`, JSON.stringify(result)));
        this.wakeRequestWaiters(response.data.id);
        return json({ ok: true });
      }
    }
    if (bytes > MAX_RELAY_RESPONSE_BYTES) {
      // A rejected result is terminal for this request. Store it so the browser
      // gets the real reason instead of waiting for its deadline.
      const rejected: RelayResponse = {
        id: response.data.id,
        ok: false,
        error: { code: 'RESPONSE_TOO_LARGE', message: 'The result is too large to relay in one response.' },
      };
      this.sql.exec('UPDATE current_request SET response = ?, responded_at = ? WHERE slot = 1',
        JSON.stringify(rejected), Date.now());
      this.wakeRequestWaiters(response.data.id);
      return error('RESPONSE_TOO_LARGE', 'The result is too large to relay in one response.', 413);
    }
    this.sql.exec('UPDATE current_request SET response = ?, responded_at = ? WHERE slot = 1',
      JSON.stringify(response.data), Date.now());
    this.wakeRequestWaiters(response.data.id);
    return json({ ok: true });
  }

  async queue(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId || body.sessionId !== sessionId) {
      return error('BRIDGE_NOT_CONNECTED', 'Set up the SF CLI bridge before connecting an org.', 401);
    }
    const operation = relayOperationSchema.safeParse(body.operation);
    const now = typeof body.now === 'number' ? body.now : Date.now();
    if (!operation.success || typeof body.requestId !== 'string'
      || typeof body.createdAt !== 'number' || typeof body.expiresAt !== 'number') {
      return error('INVALID_ARGUMENT', 'Unsupported bridge operation.', 400);
    }
    const active = this.readRequest();
    if (active) {
      // requestState masks a cancelled request as 'failed', which would let
      // new work overwrite a task the bridge is still executing. A claimed,
      // cancelled task must finish (the bridge observes the cancellation
      // itself) before new work takes the slot — except mode.set, which
      // is how a mode change preempts the cancelled work.
      const canceledWhileClaimed = this.getMeta('canceled_request_id') === active.id && active.claimedAt !== null;
      // A claimed-but-cancelled task only holds the slot while it can still
      // produce output. Once it has responded, stored chunks, or expired,
      // the bridge is done with it (the cancel marker is never cleared), so
      // new work must proceed instead of wedging on BRIDGE_BUSY forever.
      const canceledTaskFinished = active.response !== null
        || this.pendingChunkCount() > 0
        || this.chunkEffectiveExpiry(active) <= now;
      if (canceledWhileClaimed && !canceledTaskFinished && operation.data.operation !== 'mode.set') {
        return error('BRIDGE_BUSY', `A ${active.operation.operation} request is still running. Wait for it to finish.`, 409);
      }
      // Identical re-queue right after a successful completion (the
      // client's create-response was lost and it retries): hand back the
      // completed id instead of executing twice and orphaning the result.
      // Chunked completions keep their existing path: the browser merges
      // them through running polls, so only plain completions dedupe here.
      if (active.response?.ok
        && COMPLETED_DEDUPE_OPERATIONS.has(operation.data.operation)
        && active.respondedAt !== null
        && now - active.respondedAt <= COMPLETED_REQUEUE_DEDUPE_MS
        && this.getMetaNumber('chunked_completed_count') === null
        && this.getMeta('canceled_request_id') !== active.id
        && JSON.stringify(active.operation) === JSON.stringify(operation.data)) {
        return json({ id: active.id, status: 'completed' });
      }
      const state = this.requestState(active, now);
      if (state.status === 'pending' || state.status === 'running') {
        if (JSON.stringify(active.operation) === JSON.stringify(operation.data)) {
          return json({ id: active.id, status: state.status });
        }
        // A cancellation that arrived before the bridge claimed the request
        // frees the slot; one already executing must finish before new work.
        const canceledBeforeClaim = this.getMeta('canceled_request_id') === active.id && active.claimedAt === null;
        if (!canceledBeforeClaim) {
          return error('BRIDGE_BUSY', `A ${active.operation.operation} request is still running. Wait for it to finish.`, 409);
        }
      }
    }
    // A bridge executing a claimed task cannot poll, so `last_seen_at` may be
    // old while work is still in flight. Busy state is handled above.
    // mode.set is exempt: it preempts exactly that claimed task, whose
    // execution is itself proof the bridge is alive.
    const seen = this.getMetaNumber('last_seen_at');
    if (operation.data.operation !== 'mode.set' && seen !== null && now - seen > BRIDGE_STALE_AFTER_MS) {
      return error('BRIDGE_NOT_CONNECTED', 'The local bridge is offline. Restart it and try again.', 409);
    }
    if (active) this.wakeRequestWaiters(active.id);
    this.saveRequest({
      id: body.requestId,
      operation: operation.data,
      createdAt: body.createdAt,
      expiresAt: body.expiresAt,
      claimedAt: null,
      response: null,
      respondedAt: null,
    });
    this.wakeWaiters();
    return json({ id: body.requestId, status: 'pending' });
  }

  async request(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId || body.sessionId !== sessionId) {
      // Same shape as cancel/cancelled/unpair: the Worker maps 401 to the
      // pairing-reset recovery instead of forwarding a generic 404.
      return error('INVALID_AGENT_TOKEN', 'The bridge pairing is no longer active.', 401);
    }
    const id = body.id;
    const ack = typeof body.ack === 'number'
      ? body.ack
      : typeof body.ack === 'string' && /^\d+$/.test(body.ack) ? Number(body.ack) : null;
    const read = () => this.readRequest();
    const current = read();
    if (!current || current.id !== id) {
      if (typeof id === 'string' && this.getMeta('canceled_tombstone_id') === id) {
        return json({
          id,
          status: 'failed',
          result: null,
          error: { code: 'CANCELLED', message: 'The request was cancelled.' },
        });
      }
      return error('NOT_FOUND', 'The bridge request was not found.', 404);
    }
    const stateOf = (): RelayRequestState | null => {
      const request = read();
      if (!request || request.id !== id) return null;
      const now = typeof body.now === 'number' ? body.now : Date.now();
      const chunk = this.nextChunkState(request, now, ack);
      if (chunk) return chunk;
      const state = this.requestState(request, now);
      return state.status === 'completed' || state.status === 'failed' || state.status === 'expired'
        ? state
        : null;
    };
    const immediate = stateOf();
    if (immediate) return json(immediate);
    if (body.wait !== true) {
      const request = read();
      return json(request
        ? this.nextChunkState(request, Date.now(), ack) ?? this.requestState(request, Date.now())
        : this.requestState(current, Date.now()));
    }

    await new Promise<void>((resolve) => {
      let waiters = this.requestWaiters.get(String(id));
      if (!waiters) {
        waiters = new Set();
        this.requestWaiters.set(String(id), waiters);
      }
      const pending = waiters;
      const wake = () => {
        clearTimeout(timer);
        pending.delete(wake);
        if (pending.size === 0) this.requestWaiters.delete(String(id));
        resolve();
      };
      const timer = setTimeout(wake, RELAY_REQUEST_LONG_POLL_MS);
      pending.add(wake);
    });

    const after = read();
    if (!after || after.id !== id) {
      // Mirror the non-waiting read above: a request that was cancelled and
      // then overwritten reports its cancelled terminal state, not a bare
      // 404 that looks like the request never existed.
      if (typeof id === 'string' && this.getMeta('canceled_tombstone_id') === id) {
        return json({
          id,
          status: 'failed',
          result: null,
          error: { code: 'CANCELLED', message: 'The request was cancelled.' },
        });
      }
      return error('NOT_FOUND', 'The bridge request was not found.', 404);
    }
    // The caller's timestamp predates the long poll; use the current time so a
    // request that expired while the browser was waiting is reported as expired.
    // The ack was already applied (or could not apply) before the wait, and
    // chunks stored during the wait start at index 0: re-applying the ack
    // here would advance past a chunk this poll never delivered.
    const chunk = this.nextChunkState(after, Date.now(), null);
    if (chunk) return json(chunk);
    return json(this.requestState(after, Date.now()));
  }

  async cancel(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId || body.sessionId !== sessionId) {
      return error('INVALID_AGENT_TOKEN', 'The bridge pairing is no longer active.', 401);
    }
    const active = this.readRequest();
    if (!active || (typeof body.requestId === 'string' && body.requestId !== active.id)) {
      return json({ cancelled: false });
    }
    this.setMeta('canceled_request_id', active.id);
    this.wakeRequestWaiters(active.id);
    return json({ cancelled: true });
  }

  async cancelled(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId) {
      return error('INVALID_AGENT_TOKEN', 'The site reset this bridge pairing. Run setup again.', 401);
    }
    const active = this.readRequest();
    const cancelled = Boolean(
      active && body.requestId === active.id && this.getMeta('canceled_request_id') === active.id,
    );
    return json({ cancelled });
  }

  async unpair(body: Record<string, unknown>): Promise<Response> {
    const sessionId = await this.authorized(body);
    if (!sessionId || body.sessionId !== sessionId) {
      return error('INVALID_AGENT_TOKEN', 'The bridge pairing is no longer active.', 401);
    }
    const active = this.readRequest();
    if (active) this.wakeRequestWaiters(active.id);
    this.sql.exec('DELETE FROM current_request');
    this.setMeta('revoked', '1');
    this.clearMeta();
    // An idle bridge is parked in a long poll. Wake it so it sees the revoked
    // token immediately instead of waiting for the poll window to expire.
    this.wakeWaiters();
    return json({ paired: false });
  }

  /**
   * Atomic pairing-code claim, serialized by this DO (one object per code):
   * the check-and-set below has no await between read and write, so exactly
   * one concurrent redemption wins. The claimant is the Worker itself; the
   * fingerprint is the SHA-256 of the agent token it is about to init.
   */
  async claim(body: Record<string, unknown>): Promise<Response> {
    const fingerprint = body.fingerprint;
    if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) {
      return error('INVALID_ARGUMENT', 'Invalid pairing claim.', 400);
    }
    const now = Date.now();
    const existing = this.getMeta('claim_fingerprint');
    const existingExpiry = this.getMetaNumber('claim_expires_at');
    if (existing && existing !== fingerprint && existingExpiry !== null && existingExpiry > now) {
      return error('PAIRING_IN_PROGRESS', 'This pairing code is already being redeemed.', 409);
    }
    const expiresAt = now + PAIR_CLAIM_TTL_MS;
    this.setMeta('claim_fingerprint', fingerprint);
    this.setMeta('claim_expires_at', String(expiresAt));
    this.hooks.scheduleAlarm?.(expiresAt);
    return json({ claimed: true });
  }

  async releaseClaim(body: Record<string, unknown>): Promise<Response> {
    const fingerprint = body.fingerprint;
    if (typeof fingerprint === 'string' && fingerprint === this.getMeta('claim_fingerprint')) {
      this.sql.exec('DELETE FROM relay_meta WHERE key = ?', 'claim_fingerprint');
      this.sql.exec('DELETE FROM relay_meta WHERE key = ?', 'claim_expires_at');
    }
    return json({ released: true });
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method !== 'POST') return error('NOT_FOUND', 'Unknown relay operation.', 404);
    const body = await readBody<Record<string, unknown>>(request);
    if (!isRecord(body)) return error('INVALID_ARGUMENT', 'Invalid relay payload.', 400);

    switch (pathname) {
      case '/protocol': return json({ protocol: RELAY_DO_PROTOCOL_VERSION });
      case '/init': return this.init(body);
      case '/state': return this.state(body);
      case '/probe': return this.probe(body);
      case '/poll': return this.poll(body);
      case '/respond': return this.respond(body);
      case '/queue': return this.queue(body);
      case '/request': return this.request(body);
      case '/cancel': return this.cancel(body);
      case '/cancelled': return this.cancelled(body);
      case '/unpair': return this.unpair(body);
      case '/claim': return this.claim(body);
      case '/release-claim': return this.releaseClaim(body);
      default: return error('NOT_FOUND', 'Unknown relay operation.', 404);
    }
  }
}
