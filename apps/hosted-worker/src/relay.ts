import { Hono, type Context } from 'hono';
import {
  apiVersionStatusSchema,
  BRIDGE_PROBE_TIMEOUT_MS,
  BRIDGE_REPAIR_GRACE_MS,
  BRIDGE_STALE_AFTER_MS,
  cliStatusSchema,
  RELAY_OPERATION_TIMEOUT_MS,
  relayAgentCancelRequestSchema,
  relayCancelRequestSchema,
  relayOperationSchema,
  relayPairRequestSchema,
  relayPollRequestSchema,
  relayRespondRequestSchema,
  type ApiVersionStatus,
  type BridgeStatus,
  type CliStatus,
  type RelayPairing,
  type RelayRequestState,
} from '@dcat/core';
import { randomToken, tokenFingerprint } from './crypto.ts';
import { sendError, sendRouteError } from './errors.ts';
import { boundCli, boundCompatibility, RELAY_DO_PROTOCOL_VERSION, type RelayAgentSnapshot } from './relay-do.ts';
import { hasValidCsrf, loadSession, reloadSession, resolveSession, saveSession, sessionTtl } from './session.ts';
import type { Env, SessionRecord } from './types.ts';

export const RELAY_VERSION = '0.1.0';

/** Older published bridges cannot decode `bridge.update`, so they get a manual upgrade command. */
const SELF_UPDATE_MIN_VERSION = '0.1.4';
const NPM_LATEST_URL = 'https://registry.npmjs.org/@dcat-toolkit/bridge/latest';
const NPM_VERSION_TTL_MS = 60 * 60 * 1000;
const NPM_FETCH_TIMEOUT_MS = 5_000;
let cachedNpmVersion: { version: string; checkedAt: number } | null = null;
let npmVersionCheck: Promise<string | null> | null = null;
let npmFailureAt = 0;

type NpmFetch = (input: RequestInfo | URL, init?: RequestInit & { cf?: { cacheTtl: number } }) => Promise<Response>;

async function fetchLatestBridgeVersion(fetchFn: NpmFetch): Promise<string | null> {
  try {
    // Bounded: a hung registry fetch must not poison this isolate's
    // single-flight promise and wedge every later status check.
    const response = await fetchFn(NPM_LATEST_URL, {
      cf: { cacheTtl: 3600 },
      signal: AbortSignal.timeout(NPM_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      npmFailureAt = Date.now();
      return cachedNpmVersion?.version ?? null;
    }
    const payload = (await response.json()) as { version?: unknown };
    if (typeof payload.version !== 'string' || !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(payload.version.trim())) {
      npmFailureAt = Date.now();
      return cachedNpmVersion?.version ?? null;
    }
    cachedNpmVersion = { version: payload.version, checkedAt: Date.now() };
    npmFailureAt = 0;
    return cachedNpmVersion.version;
  } catch {
    npmFailureAt = Date.now();
    return cachedNpmVersion?.version ?? null;
  }
}

/**
 * The Worker checks the npm registry itself so the browser never calls an
 * external URL. Concurrent status requests share one registry call.
 */
async function latestBridgeVersion(fetchFn: NpmFetch = fetch): Promise<string | null> {
  if (cachedNpmVersion && Date.now() - cachedNpmVersion.checkedAt < NPM_VERSION_TTL_MS) {
    return cachedNpmVersion.version;
  }
  // Negative cache: during a registry outage, serve the last known answer
  // (or null) for the TTL window instead of refetching on every status.
  if (npmFailureAt && Date.now() - npmFailureAt < NPM_VERSION_TTL_MS) {
    return cachedNpmVersion?.version ?? null;
  }
  npmVersionCheck ??= fetchLatestBridgeVersion(fetchFn).finally(() => {
    npmVersionCheck = null;
  });
  return npmVersionCheck;
}

/** Reset only for tests; production relies on the one-hour cache. */
export function resetNpmVersionCache(): void {
  cachedNpmVersion = null;
  npmVersionCheck = null;
  npmFailureAt = 0;
}

interface ParsedVersion {
  core: [number, number, number];
  prerelease: string[] | null;
}

function parseVersion(value: string | null | undefined): ParsedVersion | null {
  const match = value?.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

function compareVersions(left: string | null | undefined, right: string | null | undefined): number {
  const leftParts = parseVersion(left);
  const rightParts = parseVersion(right);
  if (!leftParts || !rightParts) return Number.NaN;
  for (let index = 0; index < 3; index += 1) {
    if (leftParts.core[index]! > rightParts.core[index]!) return 1;
    if (leftParts.core[index]! < rightParts.core[index]!) return -1;
  }
  // A release outranks every prerelease of the same core version.
  if (leftParts.prerelease === null && rightParts.prerelease === null) return 0;
  if (leftParts.prerelease === null) return 1;
  if (rightParts.prerelease === null) return -1;
  const length = Math.max(leftParts.prerelease.length, rightParts.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftId = leftParts.prerelease[index];
    const rightId = rightParts.prerelease[index];
    if (leftId === undefined) return -1;
    if (rightId === undefined) return 1;
    if (leftId === rightId) continue;
    const leftNumeric = /^\d+$/.test(leftId) ? Number(leftId) : null;
    const rightNumeric = /^\d+$/.test(rightId) ? Number(rightId) : null;
    if (leftNumeric !== null && rightNumeric !== null) return leftNumeric > rightNumeric ? 1 : -1;
    if (leftNumeric !== null) return -1;
    if (rightNumeric !== null) return 1;
    return leftId > rightId ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(latest: string, current: string | null): boolean {
  return compareVersions(latest, current) > 0;
}

function supportsSelfUpdate(current: string | null): boolean {
  return compareVersions(current, SELF_UPDATE_MIN_VERSION) >= 0;
}

const PAIRING_TTL_SECONDS = 10 * 60;

const RELAY_DO_ORIGIN = 'https://relay.invalid';

function emptyCli(): CliStatus {
  return { installed: false, version: null, error: null };
}

function resetSessionRelay(session: SessionRecord): void {
  session.relay = {
    agentToken: null,
    pairedAt: null,
    lastSeenAt: null,
    working: false,
    agentVersion: null,
    cli: emptyCli(),
    compatibility: null,
    pairingCode: null,
    pairingExpiresAt: null,
    request: null,
  };
}

/**
 * A status read reports a DO-confirmed reset without rewriting KV. Only explicit
 * unpair or pairing routes own session mutation, so a passive check cannot race
 * a concurrent pair, unpair, or mode change.
 */
function unpairedStatusView(session: SessionRecord): SessionRecord {
  return {
    ...session,
    relay: {
      agentToken: null,
      pairedAt: null,
      lastSeenAt: null,
      working: false,
      agentVersion: null,
      cli: session.relay.cli,
      compatibility: session.relay.compatibility,
      pairingCode: null,
      pairingExpiresAt: null,
      request: null,
    },
  };
}

function parseCli(value: unknown): CliStatus | null {
  const parsed = cliStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseCompatibility(value: unknown): ApiVersionStatus | null {
  const parsed = apiVersionStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** Derive the DO id from the token itself: no KV read on any agent request. */
async function relayFetch(
  env: Env,
  agentToken: string,
  path: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const fingerprint = await tokenFingerprint(agentToken);
  // The fingerprint is not a namespace-minted object id. idFromName gives the
  // same deterministic object while keeping it valid for this namespace.
  const id = env.RELAY_DO.idFromName(fingerprint);
  const stub = env.RELAY_DO.get(id);
  return stub.fetch(new Request(`${RELAY_DO_ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

/** Fetch a relay DO by explicit object name (pairing-claim objects are named by code, not token). */
async function relayNameFetch(
  env: Env,
  name: string,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const stub = env.RELAY_DO.get(env.RELAY_DO.idFromName(name));
  return stub.fetch(new Request(`${RELAY_DO_ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  }));
}

/**
 * Claim a pairing code in its dedicated DO before initializing the token DO:
 * KV cannot atomically consume a code, so two concurrent redemptions would
 * otherwise both pass validation and mint two live agent tokens.
 */
async function claimPairing(env: Env, code: string, fingerprint: string): Promise<Response> {
  return relayNameFetch(env, `pairclaim:${code}`, '/claim', { fingerprint });
}

export interface RelayDoStatus {
  /** `ok` meets the required protocol; `outdated` is a pre-probe DO deployment; `unavailable` could not be read. */
  state: 'ok' | 'outdated' | 'unavailable';
  protocol: number | null;
  requiredProtocol: number;
}

const RELAY_DO_STATUS_TTL_MS = 60_000;
const RELAY_DO_PROBE_TIMEOUT_MS = 2_000;
let cachedRelayDoStatus: { checkedAt: number; status: RelayDoStatus } | null = null;
let relayDoStatusInFlight: Promise<RelayDoStatus> | null = null;

/**
 * Probe the DO class the Pages binding actually reaches. The site (Pages
 * `_worker.js`) and the DO class (separately deployed Worker script) ship
 * independently, so a DO deployment older than the Worker must be visible —
 * in `/api/health` and at pairing time — instead of surfacing as a generic
 * relay failure. Cached briefly per isolate like the npm version check.
 */
export async function relayDoStatus(env: Env): Promise<RelayDoStatus> {
  if (cachedRelayDoStatus && Date.now() - cachedRelayDoStatus.checkedAt < RELAY_DO_STATUS_TTL_MS) {
    return cachedRelayDoStatus.status;
  }
  // Single-flight like the npm version check: concurrent cold-isolate health
  // calls share one probe, and the probe itself is deadline-bounded so a
  // wedged DO class reports `unavailable` instead of hanging /api/health.
  relayDoStatusInFlight ??= probeRelayDo(env).finally(() => {
    relayDoStatusInFlight = null;
  });
  return relayDoStatusInFlight;
}

async function probeRelayDo(env: Env): Promise<RelayDoStatus> {
  const requiredProtocol = RELAY_DO_PROTOCOL_VERSION;
  let status: RelayDoStatus = { state: 'unavailable', protocol: null, requiredProtocol };
  try {
    const response = await relayNameFetch(env, 'protocol-probe', '/protocol', {}, AbortSignal.timeout(RELAY_DO_PROBE_TIMEOUT_MS));
    if (response.status === 404) {
      // Pre-probe deployments answer "unknown operation" to every new path.
      status = { state: 'outdated', protocol: null, requiredProtocol };
    } else if (response.ok) {
      const body = await response.json().catch(() => null) as { protocol?: unknown } | null;
      const protocol = typeof body?.protocol === 'number' && Number.isFinite(body.protocol) ? body.protocol : null;
      // A 200 without a protocol number is not proof of compatibility: a
      // drifted deployment answering the path without the probe contract
      // must read as outdated, not ok.
      status = protocol === null || protocol < requiredProtocol
        ? { state: 'outdated', protocol, requiredProtocol }
        : { state: 'ok', protocol, requiredProtocol };
    }
  } catch {
    status = { state: 'unavailable', protocol: null, requiredProtocol };
  }
  cachedRelayDoStatus = { checkedAt: Date.now(), status };
  return status;
}

/** Reset only for tests; production relies on the short cache. */
export function resetRelayDoStatusCache(): void {
  cachedRelayDoStatus = null;
  relayDoStatusInFlight = null;
}

async function releasePairingClaim(env: Env, code: string, fingerprint: string): Promise<void> {
  try {
    await relayNameFetch(env, `pairclaim:${code}`, '/release-claim', { fingerprint });
  } catch {
    // Best-effort: the claim expires on its own within two minutes.
  }
}

async function relayJson<T>(
  env: Env,
  agentToken: string,
  path: string,
  body: Record<string, unknown>,
): Promise<{ response: Response; body: T | null }> {
  const response = await relayFetch(env, agentToken, path, body);
  const payload = await response.json().catch(() => null) as T | null;
  return { response, body: payload };
}

function pairingFor(session: SessionRecord, origin: string): RelayPairing | null {
  const { pairingCode, pairingExpiresAt, agentToken } = session.relay;
  if (agentToken || !pairingCode || !pairingExpiresAt || pairingExpiresAt <= Date.now()) return null;
  return {
    code: pairingCode,
    expiresAt: new Date(pairingExpiresAt).toISOString(),
    installCommand: `npx -y @dcat-toolkit/bridge@latest setup --relay ${origin} --code ${pairingCode}`,
  };
}

interface StatusOverride {
  relay?: BridgeStatus['relay'];
  working?: boolean;
}

export function getBridgeStatus(session: SessionRecord, origin: string, override: StatusOverride = {}): BridgeStatus {
  const { agentToken, lastSeenAt, agentVersion, pairedAt } = session.relay;
  const now = Date.now();
  const stale = lastSeenAt !== null && now - lastSeenAt > BRIDGE_STALE_AFTER_MS;
  // A bridge that paired but never checked in is only "waiting" during the
  // grace window. Past that, it needs the same repair affordance as a stale one.
  const neverCheckedIn = lastSeenAt === null && pairedAt !== null && now - pairedAt > BRIDGE_REPAIR_GRACE_MS;
  const offline = stale || neverCheckedIn;
  const unavailable = override.relay === 'unavailable';
  // Once a bridge has checked in, grace runs from that check-in. Pairing days
  // ago must not turn the first stale status into a destructive re-pair prompt.
  const graceElapsed = lastSeenAt === null
    ? pairedAt !== null && now - pairedAt > BRIDGE_REPAIR_GRACE_MS
    : now - lastSeenAt > BRIDGE_REPAIR_GRACE_MS;
  const working = override.working === false ? false : Boolean(agentToken && session.relay.working);
  const relay = override.relay ?? (
    working ? 'working'
      : !agentToken || lastSeenAt === null && !neverCheckedIn ? 'waiting'
        : offline ? 'stale' : 'connected'
  );
  return {
    paired: Boolean(agentToken),
    mode: session.mode,
    version: RELAY_VERSION,
    cli: session.relay.cli ?? emptyCli(),
    lastSeenAt: lastSeenAt === null ? null : new Date(lastSeenAt).toISOString(),
    relay,
    working,
    // An unreadable relay state is retryable until an explicit wake check
    // confirms it; only then does the UI turn it into a pairing repair prompt.
    canRepairPairing: Boolean(agentToken && pairedAt !== null && !unavailable && offline && graceElapsed),
    pairing: pairingFor(session, origin),
    agentVersion: agentVersion ?? null,
    latestVersion: null,
    updateAvailable: false,
    selfUpdateSupported: false,
    compatibility: session.relay.compatibility ?? null,
  };
}

/** Status for the setup card: compare the paired agent version with npm's latest. */
export async function getBridgeUpdateStatus(
  session: SessionRecord,
  origin: string,
  override: StatusOverride = {},
): Promise<BridgeStatus> {
  const status = getBridgeStatus(session, origin, override);
  // An offline bridge reports a frozen version. An update notice based on it
  // cannot be resolved by installing npm's latest, so show only the recovery step.
  if (!status.paired || !status.agentVersion || (status.relay !== 'connected' && status.relay !== 'working')) {
    return status;
  }
  const latestVersion = await latestBridgeVersion();
  return {
    ...status,
    latestVersion,
    updateAvailable: latestVersion !== null && isNewerVersion(latestVersion, status.agentVersion),
    selfUpdateSupported: supportsSelfUpdate(status.agentVersion),
  };
}

type AgentStateBody = RelayAgentSnapshot & {
  paired?: boolean;
  error?: { code?: string; message?: string };
};

type PairingState = 'active' | 'inactive' | 'unavailable';

function isInvalidAgentToken(body: AgentStateBody | null, status: number): boolean {
  return status === 401 && body?.error?.code === 'INVALID_AGENT_TOKEN';
}

function isExplicitlyUnpaired(body: AgentStateBody | null, status: number): boolean {
  return status === 200 && body?.paired === false;
}

/**
 * Best-effort revocation: a dead DO must not prevent local session recovery,
 * but a transient failure gets retries — otherwise the old token stays
 * authorized in the DO until its session deadline (up to 30 days) even
 * though the browser believes the bridge was unpaired.
 */
async function revokeAgentToken(env: Env, session: SessionRecord): Promise<void> {
  const token = session.relay.agentToken;
  if (!token) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await relayFetch(env, token, '/unpair', { agentToken: token, sessionId: session.id });
      // A resolved 401 means the DO does not know this token (already gone);
      // any other non-OK is a revocation that did not happen and is retried.
      if (response.ok || response.status === 401) return;
    } catch {
      // Fall through to the next attempt; the browser session is reset
      // regardless once attempts are exhausted.
    }
  }
}

async function agentState(
  env: Env,
  session: SessionRecord,
): Promise<{ status: number; body: AgentStateBody | null }> {
  const token = session.relay.agentToken;
  if (!token) return { status: 401, body: null };
  try {
    const { response, body } = await relayJson<AgentStateBody>(env, token, '/state', {
      agentToken: token,
      sessionId: session.id,
    });
    return { status: response.status, body };
  } catch {
    return { status: 502, body: null };
  }
}

interface BridgeStatusOptions {
  /** Explicit checks wake the bridge and wait for proof of life; passive reads do not. */
  probe?: boolean;
  /** How long the DO should wait for a fresh check-in when probing. */
  timeoutMs?: number;
}

export async function bridgeStatusForSession(
  env: Env,
  session: SessionRecord,
  origin: string,
  options: BridgeStatusOptions = {},
): Promise<BridgeStatus> {
  const agentToken = session.relay.agentToken;
  if (!agentToken) return getBridgeUpdateStatus(session, origin);

  // Start the (single-flight, cached) npm lookup now so it overlaps the
  // state/probe reads below instead of extending the client's time budget
  // by a cold registry fetch at the end.
  void latestBridgeVersion();
  const { status, body } = await agentState(env, session);
  if (isInvalidAgentToken(body, status) || isExplicitlyUnpaired(body, status)) {
    return getBridgeUpdateStatus(unpairedStatusView(session), origin);
  }
  if (status !== 200 || !body?.paired) {
    // A network blip or 5xx is not evidence of an unpaired bridge. Keep the
    // last known pairing and show a retryable degraded state instead.
    return getBridgeUpdateStatus(session, origin, { relay: 'unavailable', working: false });
  }

  let snapshot: AgentStateBody = body;
  const override: StatusOverride = {};
  if (options.probe && body.working !== true) {
    const probe = await relayJson<AgentStateBody & { alive?: boolean }>(env, agentToken, '/probe', {
      agentToken,
      sessionId: session.id,
      timeoutMs: options.timeoutMs ?? BRIDGE_PROBE_TIMEOUT_MS,
    });
    if (isInvalidAgentToken(probe.body, probe.response.status) || isExplicitlyUnpaired(probe.body, probe.response.status)) {
      return getBridgeUpdateStatus(unpairedStatusView(session), origin);
    }
    if (!probe.response.ok || typeof probe.body?.alive !== 'boolean') {
      return getBridgeUpdateStatus(session, origin, { relay: 'unavailable', working: false });
    }
    snapshot = probe.body;
    if (!probe.body.alive && snapshot.lastSeenAt !== null) {
      // The heartbeat has not aged out yet, but the bridge did not answer a
      // wake-up. Report the failed liveness check instead of a cached success.
      override.relay = 'stale';
      override.working = false;
    }
  }

  return getBridgeUpdateStatus({
    ...session,
    relay: {
      ...session.relay,
      lastSeenAt: snapshot.lastSeenAt,
      agentVersion: snapshot.agentVersion,
      cli: snapshot.cli,
      compatibility: snapshot.compatibility ?? session.relay.compatibility,
      working: snapshot.working === true,
    },
  }, origin, override);
}

async function pairingState(env: Env, session: SessionRecord): Promise<PairingState> {
  if (!session.relay.agentToken) return 'inactive';
  const { status, body } = await agentState(env, session);
  if (status === 200 && body?.paired === true) return 'active';
  // Only an explicit revocation proves the pairing is gone. A throw, 5xx or
  // drifted DO must not reset a live pairing (the old token would become
  // valid again when the DO recovers, orphaned from the session).
  if (isInvalidAgentToken(body, status) || isExplicitlyUnpaired(body, status)) return 'inactive';
  return 'unavailable';
}

async function recoverUnpairedSession(env: Env, session: SessionRecord): Promise<void> {
  await revokeAgentToken(env, session);
  resetSessionRelay(session);
}

/**
 * Tell the bridge about a workspace mode change so it can suspend (live →
 * demo) or resume (demo → live) discovery instead of discarding progress.
 * Fire-and-forget like cancellation: the mode already flipped server-side,
 * and an unreachable bridge simply keeps its previous behavior.
 */
export async function queueModeChange(
  env: Env,
  session: SessionRecord,
  mode: 'live' | 'demo',
): Promise<void> {
  const agentToken = session.relay.agentToken;
  if (!agentToken) return;
  try {
    await relayFetch(env, agentToken, '/queue', {
      agentToken,
      sessionId: session.id,
      requestId: `mode-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      operation: { operation: 'mode.set', mode },
      createdAt: Date.now(),
      // A busy bridge may not poll again until its current task finishes,
      // which can take minutes; the queued mode change must survive that.
      expiresAt: Date.now() + 600_000,
    });
  } catch {
    // Best-effort: the browser session already reflects the new mode.
  }
}

/** Browser-owned cancellation used by both unpair and workspace mode changes. */
export async function clearRelayRequest(env: Env, session: SessionRecord): Promise<void> {
  const agentToken = session.relay.agentToken;
  if (!agentToken) return;
  try {
    await relayFetch(env, agentToken, '/cancel', { agentToken, sessionId: session.id });
  } catch {
    // Cancellation is best-effort; the request still expires at its deadline.
  }
}

export function relayRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  async function statusResponse(context: Context<{ Bindings: Env }>, probe = false): Promise<Response> {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      // The probe side-effects (wakes the bridge poll, spins the DO): like
      // every other mutation it requires the CSRF token the session issued.
      // A cross-site top-level navigation carries the Lax cookie but no token.
      if (probe && !hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      const requestedTimeout = Number(context.req.query('timeoutMs'));
      const timeoutMs = Number.isFinite(requestedTimeout) ? requestedTimeout : undefined;
      return context.json(await bridgeStatusForSession(
        context.env,
        session,
        originOf(context.req.url),
        { probe, timeoutMs },
      ));
    } catch (error) {
      return sendRouteError(context, error);
    }
  }

  app.get('/api/relay/status', (context) => statusResponse(context));

  // A real liveness check: wake the bridge's held poll and wait for it to check
  // in again. It never queues user work, and a busy bridge is reported from the
  // relay's current operation state instead of being probed.
  app.get('/api/relay/status/check', (context) => statusResponse(context, true));

  app.post('/api/relay/pairing', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      let recoveredStalePairing = false;
      if (session.relay.agentToken) {
        const state = await pairingState(context.env, session);
        if (state === 'active') {
          return sendError(context, 409, 'BRIDGE_ALREADY_PAIRED', 'This browser is already paired with a bridge.');
        }
        if (state === 'unavailable') {
          // A transient relay failure must not destroy a working pairing:
          // report retryable instead of clearing the session token while
          // the old bridge may become valid again with it.
          return sendRouteError(context, {
            code: 'BRIDGE_RELAY_UNAVAILABLE',
            message: 'Bridge relay unavailable. Check the deployment, then try again.',
          });
        }
        // The DO explicitly reports this pairing revoked: clear it and
        // issue a fresh code so the user is never trapped with no setup command.
        await recoverUnpairedSession(context.env, session);
        recoveredStalePairing = true;
      }
      const existing = pairingFor(session, originOf(context.req.url));
      if (existing) {
        // The session record and its KV key can diverge (a lost update, a
        // failed save after key deletion, TTL skew). Never hand out a code
        // that can no longer be redeemed: fall through to a fresh code.
        const keyOwner = await context.env.DCAT_SESSIONS.get(`pairing:${existing.code}`, 'text');
        if (keyOwner === session.id) return context.json(existing);
      }

      const code = randomToken(9);
      const previousCode = session.relay.pairingCode;
      const pairingExpiresAt = Date.now() + PAIRING_TTL_SECONDS * 1000;
      await context.env.DCAT_SESSIONS.put(`pairing:${code}`, session.id, {
        expirationTtl: PAIRING_TTL_SECONDS,
      });
      if (previousCode && previousCode !== code) await context.env.DCAT_SESSIONS.delete(`pairing:${previousCode}`);
      const latest = await reloadSession(context.env, session);
      // The recovery above only mutated the snapshot; re-apply it to the
      // reloaded record so its stale token does not block the fresh code.
      if (recoveredStalePairing) resetSessionRelay(latest);
      latest.relay.pairingCode = code;
      latest.relay.pairingExpiresAt = pairingExpiresAt;
      await saveSession(context, context.env, latest);
      return context.json(pairingFor(latest, originOf(context.req.url)));
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/relay/pair', async (context) => {
    try {
      const parsed = relayPairRequestSchema.safeParse(await context.req.json().catch(() => ({})));
      if (!parsed.success) {
        return sendError(context, 400, 'INVALID_PAIRING_CODE', 'The pairing code is not valid.');
      }
      const sessionId = await context.env.DCAT_SESSIONS.get(`pairing:${parsed.data.code}`, 'text');
      if (!sessionId) {
        return sendError(context, 400, 'INVALID_PAIRING_CODE', 'The pairing code is invalid or has expired.');
      }
      const session = await loadSession(context.env, sessionId);
      if (!session) {
        await context.env.DCAT_SESSIONS.delete(`pairing:${parsed.data.code}`);
        return sendError(context, 400, 'INVALID_PAIRING_CODE', 'The pairing code is invalid or has expired.');
      }
      // Capture the pairing fields before recovery: resetting a stale-token
      // session clears them, which would make the validation below fail on
      // the very code being redeemed (and delete its still-valid KV key).
      const capturedPairing = {
        pairingCode: session.relay.pairingCode,
        pairingExpiresAt: session.relay.pairingExpiresAt,
      };
      if (session.relay.agentToken) {
        const state = await pairingState(context.env, session);
        if (state === 'active') {
          return sendError(context, 409, 'BRIDGE_ALREADY_PAIRED', 'This browser is already paired with a bridge.');
        }
        if (state === 'unavailable') {
          return sendRouteError(context, {
            code: 'BRIDGE_RELAY_UNAVAILABLE',
            message: 'Bridge relay unavailable. Check the deployment, then try setup again.',
          });
        }
        await recoverUnpairedSession(context.env, session);
        session.relay.pairingCode = capturedPairing.pairingCode;
        session.relay.pairingExpiresAt = capturedPairing.pairingExpiresAt;
      }
      const { pairingCode, pairingExpiresAt } = session.relay;
      if (!pairingCode || pairingCode !== parsed.data.code || !pairingExpiresAt || pairingExpiresAt <= Date.now()) {
        await context.env.DCAT_SESSIONS.delete(`pairing:${parsed.data.code}`);
        return sendError(context, 400, 'INVALID_PAIRING_CODE', 'The pairing code is invalid or has expired.');
      }

      const agentToken = randomToken(32);
      const fingerprint = await tokenFingerprint(agentToken);
      const claim = await claimPairing(context.env, parsed.data.code, fingerprint).catch(() => null);
      if (claim?.status === 409) {
        return sendError(context, 409, 'BRIDGE_ALREADY_PAIRED', 'This pairing code is already being redeemed. Wait for the first setup to finish, then run setup again.');
      }
      if (!claim?.ok) {
        // A 404 from the claim object means the deployed DO class predates the
        // pairing claim: the site and relay deployments have drifted. The code
        // is deliberately not consumed, so the same setup command works once
        // the relay Worker is redeployed (`npm run worker:deploy`).
        if (claim?.status === 404) {
          return sendRouteError(context, {
            code: 'BRIDGE_RELAY_OUTDATED',
            message: 'The bridge relay component is older than this site and must be redeployed by the site maintainer before pairing. Then run setup again with the same code.',
          });
        }
        return sendRouteError(context, {
          code: 'BRIDGE_RELAY_UNAVAILABLE',
          message: 'Bridge relay unavailable. Check the deployment, then try setup again.',
        });
      }
      // Re-validate after acquiring the claim: a concurrent redemption that
      // validated before the first finished may claim only after the first
      // releases. The first redemption deletes the KV key and clears the
      // session code, so a still-live key + code prove this claim is the
      // first (and only) redemption; anything else must not mint a token.
      const keyOwner = await context.env.DCAT_SESSIONS.get(`pairing:${parsed.data.code}`, 'text');
      const freshSession = keyOwner === session.id ? await loadSession(context.env, session.id) : null;
      if (!freshSession
        || freshSession.relay.pairingCode !== parsed.data.code
        || !freshSession.relay.pairingExpiresAt
        || freshSession.relay.pairingExpiresAt <= Date.now()) {
        await releasePairingClaim(context.env, parsed.data.code, fingerprint);
        return sendError(context, 400, 'INVALID_PAIRING_CODE', 'The pairing code is invalid or has expired.');
      }
      try {
        const pairedAt = Date.now();
        const agentVersion = parsed.data.version ?? null;
        // Bound bridge-supplied text before it is stored in the KV session,
        // matching the DO ingestion bounds: an unbounded error string would
        // otherwise be persisted and re-parsed on every later request.
        const cli = boundCli(parseCli(parsed.data.cli) ?? emptyCli());
        const parsedCompatibility = parseCompatibility(parsed.data.compatibility);
        const compatibility = parsedCompatibility ? boundCompatibility(parsedCompatibility) : null;
        const initialized = await relayFetch(context.env, agentToken, '/init', {
          agentToken,
          sessionId: session.id,
          pairedAt,
          expiresAt: session.expiresAt ?? Date.now() + sessionTtl(context.env) * 1000,
          agentVersion,
          cli,
          compatibility,
        });
        if (!initialized.ok) {
          // Never leave a usable-looking command behind when the relay cannot
          // initialize; the user must be able to retry without stale state.
          await releasePairingClaim(context.env, parsed.data.code, fingerprint);
          await context.env.DCAT_SESSIONS.delete(`pairing:${parsed.data.code}`);
          const latest = await reloadSession(context.env, session);
          resetSessionRelay(latest);
          await saveSession(context, context.env, latest);
          return sendRouteError(context, {
            code: 'BRIDGE_RELAY_UNAVAILABLE',
            message: 'Bridge relay unavailable. Check the deployment, then create a new pairing code.',
          });
        }

        const latest = await reloadSession(context.env, session);
        latest.relay = {
          agentToken,
          pairedAt,
          lastSeenAt: null,
          working: false,
          agentVersion,
          cli,
          compatibility,
          pairingCode: null,
          pairingExpiresAt: null,
          request: null,
        };
        await context.env.DCAT_SESSIONS.delete(`pairing:${parsed.data.code}`);
        await saveSession(context, context.env, latest);
        await releasePairingClaim(context.env, parsed.data.code, fingerprint);
        return context.json({ agentToken });
      } catch (error) {
        await releasePairingClaim(context.env, parsed.data.code, fingerprint);
        throw error;
      }
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/relay/poll', async (context) => {
    try {
      const parsed = relayPollRequestSchema.safeParse(await context.req.json().catch(() => ({})));
      if (!parsed.success) {
        return sendError(context, 401, 'INVALID_AGENT_TOKEN', 'The bridge pairing token is not valid.');
      }
      const response = await relayFetch(context.env, parsed.data.agentToken, '/poll', {
        agentToken: parsed.data.agentToken,
        version: parsed.data.version,
        cli: parsed.data.cli,
        compatibility: parsed.data.compatibility,
        wait: parsed.data.wait === true,
      });
      if (response.status === 401) {
        return sendError(context, 401, 'INVALID_AGENT_TOKEN', 'The site reset this bridge pairing. Run setup again.');
      }
      return response;
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/relay/respond', async (context) => {
    try {
      const parsed = relayRespondRequestSchema.safeParse(await context.req.json().catch(() => ({})));
      if (!parsed.success) {
        return sendError(context, 401, 'INVALID_AGENT_TOKEN', 'The bridge pairing token is not valid.');
      }
      const response = await relayFetch(context.env, parsed.data.agentToken, '/respond', {
        agentToken: parsed.data.agentToken,
        response: parsed.data.response,
      });
      if (response.status === 401) {
        return sendError(context, 401, 'INVALID_AGENT_TOKEN', 'The site reset this bridge pairing. Run setup again.');
      }
      return response;
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/relay/requests', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      const parsed = relayOperationSchema.safeParse(await context.req.json().catch(() => ({})));
      if (!parsed.success) {
        return sendError(context, 400, 'INVALID_ARGUMENT', 'Unsupported bridge operation.');
      }
      const agentToken = session.relay.agentToken;
      if (!agentToken) {
        return sendError(context, 409, 'BRIDGE_NOT_CONNECTED', 'Set up the SF CLI bridge before connecting an org.');
      }
      const now = Date.now();
      const requestId = randomToken(16);
      const { response, body } = await relayJson<{ id: string; status: string } & { error?: { code: string; message: string } }>(
        context.env,
        agentToken,
        '/queue',
        {
          agentToken,
          sessionId: session.id,
          requestId,
          operation: parsed.data,
          now,
          createdAt: now,
          expiresAt: now + RELAY_OPERATION_TIMEOUT_MS[parsed.data.operation],
        },
      );
      if (response.status === 401) {
        return sendError(
          context,
          409,
          'BRIDGE_PAIRING_RESET',
          'This bridge pairing was reset. Create a new pairing code in Connect org, then rerun setup.',
        );
      }
      if (!response.ok) {
        const code = body?.error?.code ?? 'BRIDGE_NOT_CONNECTED';
        const message = body?.error?.message ?? 'The local bridge could not accept this request.';
        return sendError(context, response.status as 400 | 409, code, message);
      }
      return context.json(body);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.get('/api/relay/requests/:id', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      const agentToken = session.relay.agentToken;
      if (!agentToken) {
        return sendError(context, 404, 'NOT_FOUND', 'The bridge request was not found.');
      }
      const { response, body } = await relayJson<RelayRequestState & {
        error?: { code?: string; message?: string };
      }>(
        context.env,
        agentToken,
        '/request',
        {
          agentToken,
          sessionId: session.id,
          id: context.req.param('id'),
          now: Date.now(),
          wait: context.req.query('wait') === '1',
          ack: context.req.query('ack'),
        },
      );
      if (response.status === 401) {
        return sendError(
          context,
          409,
          'BRIDGE_PAIRING_RESET',
          'This bridge pairing was reset. Create a new pairing code in Connect org, then rerun setup.',
        );
      }
      if (!response.ok) {
        const code = body?.error?.code ?? 'NOT_FOUND';
        const message = body?.error?.message ?? 'The bridge request was not found.';
        return sendError(context, response.status as 400 | 404 | 409, code, message);
      }
      return context.json(body);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/relay/cancel', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      const parsed = relayCancelRequestSchema.safeParse(await context.req.json().catch(() => ({})));
      if (!parsed.success) {
        return sendError(context, 400, 'INVALID_ARGUMENT', 'The request id is not valid.');
      }
      const agentToken = session.relay.agentToken;
      if (!agentToken) return context.json({ cancelled: false });
      const { response, body } = await relayJson<{ cancelled: boolean } & { error?: { code?: string } }>(
        context.env,
        agentToken,
        '/cancel',
        { agentToken, sessionId: session.id, requestId: parsed.data.requestId },
      );
      if (response.status === 401) {
        return sendError(context, 409, 'BRIDGE_PAIRING_RESET', 'This bridge pairing was reset.');
      }
      return context.json(body ?? { cancelled: false });
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/relay/cancelled', async (context) => {
    try {
      const parsed = relayAgentCancelRequestSchema.safeParse(await context.req.json().catch(() => ({})));
      if (!parsed.success) {
        return sendError(context, 401, 'INVALID_AGENT_TOKEN', 'The bridge pairing token is not valid.');
      }
      const response = await relayFetch(context.env, parsed.data.agentToken, '/cancelled', {
        agentToken: parsed.data.agentToken,
        requestId: parsed.data.requestId,
      });
      if (response.status === 401) {
        return sendError(context, 401, 'INVALID_AGENT_TOKEN', 'The site reset this bridge pairing. Run setup again.');
      }
      return response;
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/relay/unpair', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      const agentToken = session.relay.agentToken;
      const pairingCode = session.relay.pairingCode;
      if (agentToken) await revokeAgentToken(context.env, session);
      const latest = await reloadSession(context.env, session);
      // A pairing that completed while the revocation above was in flight
      // saved a different token: revoke that one too before clearing, or
      // its bridge stays authorized in its DO until the session expires.
      const latestToken = latest.relay.agentToken;
      if (latestToken && latestToken !== agentToken) {
        await revokeAgentToken(context.env, latest);
      }
      const latestPairingCode = latest.relay.pairingCode;
      resetSessionRelay(latest);
      if (pairingCode) await context.env.DCAT_SESSIONS.delete(`pairing:${pairingCode}`);
      if (latestPairingCode && latestPairingCode !== pairingCode) {
        await context.env.DCAT_SESSIONS.delete(`pairing:${latestPairingCode}`);
      }
      // A pairing that completed during the deletes above saved a fresh
      // token after our reload: saving the reset snapshot would orphan it
      // (null in KV, still authorized in its DO). Reload once more and
      // revoke + reset that token instead of overwriting blindly.
      const final = await reloadSession(context.env, latest);
      if (final.relay.agentToken && final.relay.agentToken !== agentToken && final.relay.agentToken !== latestToken) {
        await revokeAgentToken(context.env, final);
        const finalPairingCode = final.relay.pairingCode;
        resetSessionRelay(final);
        if (finalPairingCode && finalPairingCode !== pairingCode && finalPairingCode !== latestPairingCode) {
          await context.env.DCAT_SESSIONS.delete(`pairing:${finalPairingCode}`);
        }
        await saveSession(context, context.env, final);
      } else if (agentToken || pairingCode || latestToken || latestPairingCode
        || final.relay.pairingCode || final.relay.request) {
        await saveSession(context, context.env, latest);
      }
      return context.json({ paired: false });
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  return app;
}
