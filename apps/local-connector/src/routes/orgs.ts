import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RESOURCE_FAMILIES, refreshFamiliesSchema } from '@dcat/core';
import type { InventorySnapshot, OrgSummary } from '@dcat/core';
import { CliError, safeErrorMessage, validateAlias } from '@dcat/salesforce-cli';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { createInventoryProgressReporter, familyScope, formatDuration } from '../bridge-logging.ts';
import { clearDiscoverySessions, getDiscoverySession, startDiscoverySession } from '../discovery-sessions.ts';
import type { AppState } from '../state.ts';
import { hasSessionToken, requireSessionToken } from '../security.ts';
import { sendRouteError } from './shared.ts';

const ORGS_CACHE_TTL_MS = 60_000;
const INVENTORY_CACHE_TTL_MS = 60_000;
const connectBodySchema = z.object({
  alias: z.string(),
  instanceUrl: z.string().optional(),
  browser: z.enum(['chrome', 'edge', 'firefox']).optional(),
});
const sessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

function clientAbortSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  // Neither Fastify's request.signal (keyed on the raw stream 'close', which
  // fires as soon as the body is consumed — usually before this handler even
  // accesses it) nor the deprecated raw 'aborted' event fires reliably for a
  // disconnect while the handler is still running. The socket 'close' event
  // does — but only until the response is sent: after that, a socket closing
  // is a normal idle/browser event and must not kill the background session
  // the caller will keep polling.
  const controller = new AbortController();
  if (request.raw.aborted) controller.abort();
  const socket = request.raw.socket;
  const onSocketClose = () => controller.abort();
  socket?.once('close', onSocketClose);
  const cleanup = () => socket?.removeListener('close', onSocketClose);
  reply.raw.once('finish', cleanup);
  reply.raw.once('close', cleanup);
  return controller.signal;
}
const discoveryStartSchema = z.object({
  sessionId: sessionIdSchema.optional(),
  refresh: z.boolean().optional(),
  families: refreshFamiliesSchema.optional(),
  includeOptionalFamilies: z.boolean().optional(),
});
const discoveryStatusSchema = z.object({
  resume: z.boolean().optional(),
  family: z.enum(RESOURCE_FAMILIES).optional(),
  includeOptionalFamilies: z.boolean().optional(),
});

export async function resolveOrgs(state: AppState, force = false): Promise<OrgSummary[]> {
  if (state.mode === 'demo') return demoOrgs;
  const cached = state.orgsCache;
  if (!force && cached && Date.now() - cached.at < ORGS_CACHE_TTL_MS) return cached.orgs;
  // Concurrent cold-cache callers share one CLI run instead of queueing N
  // serialized `sf org list` processes ahead of REST reads.
  if (!force && state.orgsInFlight) return state.orgsInFlight;
  const epoch = state.cacheEpoch;
  const run = (async () => {
    const orgs = await state.cli.listOrgs();
    // A mode switch or invalidation during the await must not be undone by
    // this completion writing pre-switch orgs back into the cache.
    if (state.cacheEpoch === epoch && state.mode === 'live') {
      state.orgsCache = { at: Date.now(), orgs };
    }
    return orgs;
  })();
  state.orgsInFlight = run;
  try {
    return await run;
  } finally {
    if (state.orgsInFlight === run) state.orgsInFlight = null;
  }
}

const INVENTORY_DRAIN_POLL_MS = 25;
const INVENTORY_DRAIN_MAX_SESSIONS = 3;

/**
 * Wait for a discovery session to settle and return its final snapshot. The
 * session runner is the only driver of the state machine; this just polls
 * the snapshot it publishes per page, so a caller that needs the finished
 * inventory (the `inventory.get` fallback and cold-cache transform detail)
 * shares one load with every other consumer instead of running a second
 * engine for the same org. The cache is maintained by the session publish
 * path (partial-aware), so no separate cache write happens here.
 */
async function drainDiscoverySession(
  state: AppState,
  org: OrgSummary,
  sessionId: string,
): Promise<InventorySnapshot> {
  for (;;) {
    if (state.mode === 'demo') {
      throw new CliError('COMMAND_FAILED', 'Discovery request was cancelled.');
    }
    const record = state.discoverySessions.get(sessionId);
    if (!record || record.alias !== org.alias) {
      throw new CliError('SESSION_EXPIRED', 'This discovery session expired. Starting a fresh inventory load.');
    }
    if (record.latest.progress?.state !== 'running') {
      // Final read through the session API so the returned snapshot, cache
      // entry, and any resumed work settle exactly as a status poll leaves them.
      return (await getDiscoverySession(state, org, { sessionId })).snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, INVENTORY_DRAIN_POLL_MS));
  }
}

export async function resolveInventory(state: AppState, org: OrgSummary, force = false): Promise<InventorySnapshot> {
  if (state.mode === 'demo') return demoInventory;
  const cached = state.inventoryCache;
  if (!force && cached && !cached.partial && cached.alias === org.alias
    && Date.now() - cached.at < INVENTORY_CACHE_TTL_MS) {
    return cached.inventory;
  }
  if (!force) {
    const inFlight = state.inventoryInFlight.get(org.alias);
    if (inFlight) return inFlight;
  }
  const run = (async () => {
    for (let attempt = 0; attempt < INVENTORY_DRAIN_MAX_SESSIONS; attempt += 1) {
      try {
        // Only the first attempt forces a fresh session. A retry after an
        // expiry joins whatever session is current for the alias instead of
        // stopping it, so two concurrent force callers settle on one load.
        const started = await startDiscoverySession(state, org, { refresh: force && attempt === 0 });
        return await drainDiscoverySession(state, org, started.sessionId);
      } catch (error) {
        // A session can expire (or be invalidated) mid-drain; starting a
        // fresh one preserves the load instead of failing the caller.
        if (!(error instanceof CliError) || error.code !== 'SESSION_EXPIRED' || attempt === INVENTORY_DRAIN_MAX_SESSIONS - 1) {
          throw error;
        }
      }
    }
    throw new CliError('SESSION_EXPIRED', 'This discovery session expired. Starting a fresh inventory load.');
  })();
  state.inventoryInFlight.set(org.alias, run);
  try {
    return await run;
  } finally {
    if (state.inventoryInFlight.get(org.alias) === run) state.inventoryInFlight.delete(org.alias);
  }
}

/**
 * After login, answer from the fast local listing when possible so connect
 * does not wait on a slow network probe; fall back to the full forced list,
 * then to a synthetic connected row. Shared by the local route and the
 * hosted bridge executor so both transports complete connect identically.
 */
export async function resolveConnectedOrg(state: AppState, alias: string): Promise<OrgSummary> {
  const local = await state.cli.listOrgsLocal().catch(() => []);
  const connected = local.find((entry) => entry.alias === alias);
  if (connected) return { ...connected, connectedStatus: 'Connected' };
  const orgs = await resolveOrgs(state, true);
  return orgs.find((entry) => entry.alias === alias) ?? {
    alias,
    username: null,
    orgId: null,
    environment: 'unknown',
    connectedStatus: 'Connected',
    isDefault: true,
    isDevHub: false,
    source: 'salesforce-cli',
  };
}

async function findOrg(state: AppState, alias: string): Promise<OrgSummary | null> {
  const orgs = await resolveOrgs(state);
  return orgs.find((entry) => entry.alias === alias) ?? null;
}

const inventoryReporters = new WeakMap<AppState, ReturnType<typeof createInventoryProgressReporter>>();

function inventoryReporter(state: AppState): ReturnType<typeof createInventoryProgressReporter> | undefined {
  if (!state.logger) return undefined;
  let reporter = inventoryReporters.get(state);
  if (!reporter) {
    reporter = createInventoryProgressReporter(state.logger);
    inventoryReporters.set(state, reporter);
  }
  return reporter;
}

function reportInventory(state: AppState, request: string, result: unknown, startedAt: number): void {
  try {
    inventoryReporter(state)?.(request, result, startedAt);
  } catch {
    // Preview only: a malformed progress envelope must not fail discovery.
  }
}

function logFailure(state: AppState, action: string, startedAt: number, error: unknown): void {
  state.logger?.warn(`${action} failed`, {
    duration: formatDuration(Date.now() - startedAt),
    error: safeErrorMessage(error),
  });
}

/** An alias can be re-pointed to a different org, so none of its state survives login. */
export function invalidateOrgState(state: AppState): void {
  state.cacheEpoch += 1;
  state.orgsCache = null;
  state.inventoryCache = null;
  clearDiscoverySessions(state);
}

export function registerOrgRoutes(app: FastifyInstance, state: AppState): void {
  app.get('/api/orgs', async (_request, reply) => {
    const startedAt = Date.now();
    state.logger?.info('org list started');
    try {
      const orgs = await resolveOrgs(state);
      state.logger?.info('org list finished', { count: orgs.length, duration: formatDuration(Date.now() - startedAt) });
      return orgs;
    } catch (error) {
      logFailure(state, 'org list', startedAt, error);
      return sendRouteError(reply, error);
    }
  });

  app.post('/api/orgs/refresh', { preHandler: requireSessionToken(state.config) }, async (_request, reply) => {
    const startedAt = Date.now();
    state.logger?.info('org list started');
    try {
      const orgs = await resolveOrgs(state, true);
      state.logger?.info('org list finished', { count: orgs.length, duration: formatDuration(Date.now() - startedAt) });
      return orgs;
    } catch (error) {
      logFailure(state, 'org list', startedAt, error);
      return sendRouteError(reply, error);
    }
  });

  app.post('/api/orgs/connect', { preHandler: requireSessionToken(state.config) }, async (request, reply) => {
    let connectStartedAt: number | null = null;
    let connectAlias: string | null = null;
    try {
      const parsed = connectBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'INVALID_ARGUMENT', message: 'A valid org alias is required.' } });
      }
      if (state.mode === 'demo') {
        return reply.code(400).send({
          error: { code: 'INVALID_ARGUMENT', message: 'Switch to live mode before connecting an org.' },
        });
      }
      const alias = validateAlias(parsed.data.alias);
      connectAlias = alias;
      const startedAt = Date.now();
      connectStartedAt = startedAt;
      state.logger?.info('org connect started', { alias });
      await state.cli.loginOrg(alias, parsed.data.instanceUrl, parsed.data.browser);
      invalidateOrgState(state);
      const connected = await resolveConnectedOrg(state, alias);
      state.logger?.info('org connect finished', { alias, duration: formatDuration(Date.now() - startedAt) });
      return connected;
    } catch (error) {
      if (connectStartedAt !== null) {
        state.logger?.warn('org connect failed', {
          alias: connectAlias ?? undefined,
          duration: formatDuration(Date.now() - connectStartedAt),
          error: safeErrorMessage(error),
        });
      }
      return sendRouteError(reply, error);
    }
  });

  app.get('/api/orgs/:alias', async (request, reply) => {
    try {
      const alias = validateAlias((request.params as { alias: string }).alias);
      const orgs = await resolveOrgs(state);
      const found = orgs.find((org) => org.alias === alias);
      if (!found) {
        return reply.code(404).send({ error: { code: 'ORG_NOT_FOUND', message: 'Org alias is not authenticated.' } });
      }
      return state.mode === 'demo' ? found : state.cli.displayOrg(alias);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get('/api/orgs/:alias/inventory', async (request, reply) => {
    let startedAt: number | null = null;
    let startedAlias: string | null = null;
    try {
      const alias = validateAlias((request.params as { alias: string }).alias);
      const org = await findOrg(state, alias);
      if (!org) {
        return reply.code(404).send({ error: { code: 'ORG_NOT_FOUND', message: 'Org alias is not authenticated.' } });
      }
      const query = request.query as { refresh?: string };
      const force = query.refresh === '1' || query.refresh === 'true';
      // An <img> or fetch from another page can reach a loopback GET without a
      // token. Force-refresh spawns slow CLI processes, so require the token.
      if (force && !hasSessionToken(state.config, request.headers['x-dcat-token'])) {
        return reply.code(401).send({
          error: { code: 'INVALID_SESSION_TOKEN', message: 'Inventory refresh requires a session token.' },
        });
      }
      startedAt = Date.now();
      startedAlias = alias;
      state.logger?.info('inventory loading started', { alias, families: 'all' });
      const inventory = await resolveInventory(state, org, force);
      if (inventory.progress) {
        reportInventory(state, alias, inventory, startedAt);
      } else {
        state.logger?.info('inventory loading finished state=complete', {
          alias,
          duration: formatDuration(Date.now() - startedAt),
        });
      }
      return inventory;
    } catch (error) {
      if (startedAt !== null) {
        state.logger?.warn('inventory loading failed', {
          alias: startedAlias ?? undefined,
          duration: formatDuration(Date.now() - startedAt),
          error: safeErrorMessage(error),
        });
      }
      return sendRouteError(reply, error);
    }
  });

  // Progressive discovery. The first call returns the first page and starts a
  // background worker; status calls are cheap and can resume a failed family.
  app.post('/api/orgs/:alias/inventory/session', { preHandler: requireSessionToken(state.config) }, async (request, reply) => {
    let startedAt: number | null = null;
    let startedAlias: string | null = null;
    try {
      const alias = validateAlias((request.params as { alias: string }).alias);
      const org = await findOrg(state, alias);
      if (!org) {
        return reply.code(404).send({ error: { code: 'ORG_NOT_FOUND', message: 'Org alias is not authenticated.' } });
      }
      const parsed = discoveryStartSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid discovery session request.' } });
      }
      startedAt = Date.now();
      startedAlias = alias;
      state.logger?.info('inventory loading started', { alias, families: familyScope(parsed.data.families) });
      const result = await startDiscoverySession(state, org, { ...parsed.data, signal: clientAbortSignal(request, reply) });
      reportInventory(state, 'session', result, startedAt);
      return result;
    } catch (error) {
      if (startedAt !== null) {
        state.logger?.warn('inventory loading failed', {
          alias: startedAlias ?? undefined,
          duration: formatDuration(Date.now() - startedAt),
          error: safeErrorMessage(error),
        });
      }
      return sendRouteError(reply, error);
    }
  });

  app.post('/api/orgs/:alias/inventory/session/:sessionId', { preHandler: requireSessionToken(state.config) }, async (request, reply) => {
    try {
      const alias = validateAlias((request.params as { alias: string }).alias);
      const org = await findOrg(state, alias);
      if (!org) {
        return reply.code(404).send({ error: { code: 'ORG_NOT_FOUND', message: 'Org alias is not authenticated.' } });
      }
      const sessionId = sessionIdSchema.safeParse((request.params as { sessionId: string }).sessionId);
      if (!sessionId.success) {
        return reply.code(400).send({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid discovery session id.' } });
      }
      const parsed = discoveryStatusSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid discovery status request.' } });
      }
      const startedAt = Date.now();
      if (parsed.data.resume) {
        state.logger?.info('inventory loading resumed', { alias, family: parsed.data.family ?? 'all' });
      }
      const result = await getDiscoverySession(state, org, { sessionId: sessionId.data, ...parsed.data });
      reportInventory(state, 'session', result, startedAt);
      return result;
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
}
