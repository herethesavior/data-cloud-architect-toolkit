import type {
  CliStatus,
  OrgSummary,
  RelayOperation,
  RelayRequestState,
  RelayResponse,
  RelayTask,
} from '@dcat/core';
import { agentTokenSchema, relayOperationSchema } from '@dcat/core';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { createUnsupportedTransformBundle, fetchTransformBundle, validateTransformId } from '@dcat/data360-api';
import { CliError, safeErrorMessage, validateAlias } from '@dcat/salesforce-cli';
import {
  createBridgeLogger,
  createFailureReporter,
  createInventoryProgressReporter,
  familyScope,
  formatDuration,
  INVENTORY_HEARTBEAT_MS,
  type BridgeLogLevel,
  type BridgeLogger,
} from './bridge-logging.ts';
import { applyMode, clearDiscoverySessions, getDiscoverySession, startDiscoverySession } from './discovery-sessions.ts';
import { resolveTransformContext } from './transform-context.ts';
import { refreshCliStatus, setApiVersionSelection } from './state.ts';
import type { AppState } from './state.ts';
import { invalidateOrgState, resolveConnectedOrg, resolveOrgs } from './routes/orgs.ts';

export { createInventoryProgressReporter, INVENTORY_HEARTBEAT_MS };

export interface RelayHttp {
  post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T>;
}

/** A missing pairing cannot recover without a new setup code, so the agent must stop. */
export class RelayAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayAuthError';
  }
}

/** A rejected result cannot succeed for this stored request; the bridge must not spin on it. */
export class RelayTerminalError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RelayTerminalError';
    this.code = code;
  }
}

export class FetchRelayHttp implements RelayHttp {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.fetchFn(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const payload = (await response.json().catch(() => null)) as
      | T
      | { error?: { code?: string; message?: string } }
      | null;
    if (!response.ok) {
      const error = payload as { error?: { code?: string; message?: string } } | null;
      const message = error?.error?.message ?? `Relay request failed with status ${response.status}.`;
      if (response.status === 401 || error?.error?.code === 'INVALID_AGENT_TOKEN') {
        throw new RelayAuthError(message);
      }
      const code = error?.error?.code;
      if (response.status === 413 || code === 'RESPONSE_TOO_LARGE') {
        throw new RelayTerminalError(code ?? 'RESPONSE_TOO_LARGE', message);
      }
      throw new CliError('COMMAND_FAILED', message);
    }
    return payload as T;
  }
}

interface PairResult {
  agentToken: string;
}

interface PollResult {
  tasks: RelayTask[];
  status: 'ok' | 'unpaired';
}

/**
 * The CLI installs the pinned version first, but only starts the replacement
 * after the result is safely stored. A failed POST must leave this agent alive.
 */
export interface BridgeUpdateHandoff {
  result: unknown;
  complete: () => void | Promise<void>;
}

export interface BridgeOptions {
  relayUrl: string;
  state: AppState;
  code?: string;
  token?: string;
  pollIntervalMs?: number;
  http?: RelayHttp;
  signal?: AbortSignal;
  logger?: (message: string) => void;
  logLevel?: BridgeLogLevel;
  /** Colorize log lines; the CLI resolves this from argv/env/TTY. Plain by default. */
  color?: boolean;
  onPaired?: (token: string) => void | Promise<void>;
  /** Supplied by the bridge CLI: installs the latest npm package and restarts the agent. */
  onUpdate?: () => Promise<BridgeUpdateHandoff>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CliError('COMMAND_FAILED', 'Bridge stopped.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CliError('COMMAND_FAILED', 'Bridge stopped.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const RELAY_TIMEOUT_MESSAGE = 'The relay did not respond in time. Check the site connection.';
const PAIR_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 45_000;
const CANCEL_TIMEOUT_MS = 10_000;
const RESPOND_TIMEOUT_MS = 30_000;

/**
 * A hung socket must not strand an always-on agent. The worker holds an idle
 * poll for 20 seconds, so the poll deadline leaves room for a slow network.
 */
function postWithDeadline<T>(
  http: RelayHttp,
  path: string,
  body: unknown,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new CliError('COMMAND_FAILED', 'Bridge stopped.'));
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    void Promise.resolve()
      .then(() => http.post<T>(path, body, controller.signal))
      .then(resolve, (error: unknown) => {
        reject(timedOut ? new CliError('COMMAND_FAILED', RELAY_TIMEOUT_MESSAGE) : error);
      })
      .finally(cleanup);
  });
}

function errorResponse(id: string, error: unknown): RelayResponse {
  const code = error instanceof CliError ? error.code : 'REQUEST_FAILED';
  return { id, ok: false, error: { code, message: safeErrorMessage(error) } };
}

function actionLabel(operation: string): string {
  if (operation === 'org.list') return 'org list';
  if (operation === 'org.connect') return 'org connect';
  if (operation === 'inventory.start' || operation === 'inventory.status') {
    return 'inventory loading';
  }
  return operation;
}

function resultCount(result: unknown): number | undefined {
  return Array.isArray(result) ? result.length : undefined;
}

async function findOrg(state: AppState, alias: string, signal?: AbortSignal): Promise<OrgSummary> {
  const safeAlias = validateAlias(alias);
  const orgs = await resolveOrgs(state, false, signal);
  const org = orgs.find((entry) => entry.alias === safeAlias);
  // Match the local routes' code so both transports surface the same
  // org-not-found copy instead of a generic invalid-argument error.
  if (!org) throw new CliError('ORG_NOT_FOUND', 'Org alias is not authenticated.');
  return org;
}

interface ExecutedOperation {
  result: unknown;
  handoff: BridgeUpdateHandoff | null;
}

/** Execute one allowlisted operation. The operation shape is always re-validated. */
async function executeRelayOperationWithHandoff(
  state: AppState,
  operation: unknown,
  onUpdate?: () => Promise<BridgeUpdateHandoff>,
  signal?: AbortSignal,
): Promise<ExecutedOperation> {
  const parsed = relayOperationSchema.safeParse(operation);
  if (!parsed.success) throw new CliError('INVALID_ARGUMENT', 'Unsupported bridge operation.');
  const task = parsed.data;
  const done = (result: unknown): ExecutedOperation => ({ result, handoff: null });

  switch (task.operation) {
    case 'cli.status':
      // Demo mode never invokes the CLI (same invariant as the local routes):
      // report the cached startup status instead of probing `sf --version`.
      if (state.mode === 'demo') return done(state.cliStatus satisfies CliStatus);
      await refreshCliStatus(state, signal);
      return done(state.cliStatus satisfies CliStatus);
    case 'org.list':
      return done(await resolveOrgs(state, true, signal));
    case 'org.connect': {
      if (state.mode === 'demo') {
        throw new CliError('INVALID_ARGUMENT', 'Switch to live mode before connecting an org.');
      }
      const alias = validateAlias(task.alias);
      await state.cli.loginOrg(alias, task.instanceUrl, task.browser, signal ? { signal } : {});
      invalidateOrgState(state);
      return done(await resolveConnectedOrg(state, alias));
    }
    case 'inventory.start': {
      const org = await findOrg(state, task.alias, signal);
      return done(await startDiscoverySession(state, org, {
        sessionId: task.sessionId,
        refresh: task.refresh,
        families: task.families,
        includeOptionalFamilies: task.includeOptionalFamilies,
        signal,
      }));
    }
    case 'inventory.status': {
      const org = await findOrg(state, task.alias, signal);
      return done(await getDiscoverySession(state, org, {
        sessionId: task.sessionId,
        resume: task.resume,
        family: task.family,
        includeOptionalFamilies: task.includeOptionalFamilies,
        signal,
      }));
    }
    case 'transform.get': {
      // Demo fixtures are served by the transports; the executor is the live
      // path and must not fall through to real CLI bundle fetches in demo.
      if (state.mode === 'demo') {
        throw new CliError('INVALID_ARGUMENT', 'Switch to live mode before reading transform details.');
      }
      const alias = validateAlias(task.alias);
      const id = validateTransformId(task.id);
      const org = await findOrg(state, alias, signal);
      const context = await resolveTransformContext(state, org, id, task.apiVersion, signal);
      // Mirror the local route: an unresolvable version is an informative
      // unsupported bundle seeded from inventory, not a load failure.
      if (!context.apiVersion) {
        return done(createUnsupportedTransformBundle(
          context.seed,
          'No API version is available for this org, so transform detail endpoints were not requested.',
        ));
      }
      return done(await fetchTransformBundle({
        client: state.cli,
        alias,
        apiVersion: context.apiVersion,
        id,
        seed: context.seed,
        signal,
      }));
    }
    case 'mode.set':
      // Same sequence as the local route (see discovery-sessions applyMode):
      // suspend first, then epoch-bump and clear caches so the suspend
      // publish cannot repopulate them under the new mode.
      applyMode(state, task.mode);
      return done({ mode: state.mode });
    case 'compatibility.set': {
      if (state.mode === 'demo') {
        throw new CliError('INVALID_ARGUMENT', 'Switch to live mode before changing the API version.');
      }
      const compatibility = setApiVersionSelection(state, task.selection);
      invalidateOrgState(state);
      return done(compatibility);
    }
    case 'bridge.update': {
      if (!onUpdate) throw new CliError('INVALID_ARGUMENT', 'Bridge updates require the installed bridge CLI.');
      const handoff = await onUpdate();
      return { result: handoff.result, handoff };
    }
  }
}

/**
 * Keep the operation helper's result-only contract for direct callers. The
 * relay loop uses the internal form so it can defer the update handoff.
 */
export async function executeRelayOperation(
  state: AppState,
  operation: unknown,
  onUpdate?: () => Promise<BridgeUpdateHandoff>,
  signal?: AbortSignal,
): Promise<unknown> {
  const executed = await executeRelayOperationWithHandoff(state, operation, onUpdate, signal);
  return executed.result;
}

function isRestarting(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'restarting' in result && result.restarting === true;
}

async function taskCancelled(http: RelayHttp, token: string, taskId: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const state = await postWithDeadline<{ cancelled?: boolean }>(http, '/api/relay/cancelled', {
      agentToken: token,
      requestId: taskId,
    }, signal, CANCEL_TIMEOUT_MS);
    return state.cancelled === true;
  } catch (error) {
    // A bridge shutdown during the check is not a transport blip: propagate
    // it instead of executing a task whose owner is already gone.
    if (signal?.aborted) throw error;
    // A revoked pairing (401) is also not a blip: executing anyway would run
    // local side effects (login browser, npm install) for a pairing the
    // user just revoked. The outer loop stops on RelayAuthError.
    if (error instanceof RelayAuthError) throw error;
    // A status check must never block an otherwise valid task.
    return false;
  }
}

const RESPOND_ATTEMPTS = 3;
const RESPOND_RETRY_MS = 250;

/**
 * Work already done is worth delivering. A dropped respond POST would otherwise
 * leave the request claimed forever and time the browser out; the relay accepts
 * a repeat response for the same id while it has no stored result.
 */
async function postResponse(http: RelayHttp, token: string, response: RelayResponse, signal?: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await postWithDeadline(http, '/api/relay/respond', { agentToken: token, response }, signal, RESPOND_TIMEOUT_MS);
      return;
    } catch (error) {
      if (signal?.aborted || error instanceof RelayTerminalError || error instanceof RelayAuthError) throw error;
      if (attempt >= RESPOND_ATTEMPTS) throw error;
      await sleep(RESPOND_RETRY_MS * 2 ** (attempt - 1), signal);
    }
  }
}

/**
 * Long-lived outbound agent. It never opens a listener or accepts inbound
 * connections. Whatever exit path the loop takes (Ctrl+C, auth stop, update
 * handoff), discovery sessions owned by this process stop with it: a stopped
 * bridge must not keep spawning Salesforce CLI calls, and a replaced bridge
 * must not compete with its successor for the CLI token cache.
 */
export async function runBridge(options: BridgeOptions): Promise<void> {
  const stopSessions = () => clearDiscoverySessions(options.state);
  options.signal?.addEventListener('abort', stopSessions, { once: true });
  try {
    await runBridgeLoop(options);
  } finally {
    options.signal?.removeEventListener('abort', stopSessions);
    stopSessions();
  }
}

async function runBridgeLoop(options: BridgeOptions): Promise<void> {
  let sentinelWritten = false;
  const noteReadySentinel = async (): Promise<void> => {
    const sentinelPath = process.env.DCAT_BRIDGE_READY_SENTINEL;
    // Only ever write our own handshake filenames, never an arbitrary path
    // that happened to land in the environment.
    if (!sentinelPath || sentinelWritten || !basename(sentinelPath).startsWith('.update-ready-')) return;
    sentinelWritten = true;
    try {
      await mkdir(dirname(sentinelPath), { recursive: true });
      await writeFile(sentinelPath, 'ready\n', 'utf8');
    } catch {
      // The update handoff times out and keeps serving with this process.
    }
  };
  const logger = createBridgeLogger(
    options.logger ?? (() => {}),
    options.logLevel ?? 'info',
    'bridge',
    undefined,
    { color: options.color },
  );
  const failures = createFailureReporter(logger);
  const http = options.http ?? new FetchRelayHttp(options.relayUrl);
  const state = options.state;
  // Polls are DEBUG; family changes, throttled heartbeats, and the terminal
  // result are the only inventory lines at normal verbosity.
  const reportInventoryResult = createInventoryProgressReporter(logger);
  // The installer has already probed `sf`; avoid a second probe on every start.
  if (!state.cliStatus.installed) await refreshCliStatus(state);

  let token = options.token;
  if (!token) {
    if (!options.code) throw new CliError('INVALID_ARGUMENT', 'A pairing code is required to set up the bridge.');
    const paired = await postWithDeadline<PairResult>(http, '/api/relay/pair', {
      code: options.code,
      version: state.config.version,
      cli: state.cliStatus,
      compatibility: state.compatibility,
    }, options.signal, PAIR_TIMEOUT_MS);
    // Never persist an unchecked token: a malformed 200 would overwrite the
    // saved pairing with garbage and strand the bridge on auth errors.
    if (!agentTokenSchema.safeParse(paired?.agentToken).success) {
      throw new CliError('UNEXPECTED_RESPONSE', 'The relay returned an invalid pairing response.');
    }
    token = paired.agentToken;
    await options.onPaired?.(token);
    logger.info('paired with the site', { relay: options.relayUrl });
  }

  // Idle polls are held open by the relay. This delay only backs off failures.
  const interval = options.pollIntervalMs ?? 2_000;
  logger.info('ready; press Ctrl+C to stop', {
    version: state.config.version,
    cli: state.cliStatus.version ?? 'unknown',
  });

  let failureStreak = 0;
  let sleepMs = interval;
  while (!options.signal?.aborted) {
    try {
      logger.debug('polling the relay for work');
      const pollStartedAt = Date.now();
      const poll = await postWithDeadline<PollResult>(http, '/api/relay/poll', {
        agentToken: token,
        version: state.config.version,
        cli: state.cliStatus,
        compatibility: state.compatibility,
        // The relay holds this request until work arrives, so a queued browser
        // action reaches the bridge without a two-second polling delay.
        wait: true,
      }, options.signal, POLL_TIMEOUT_MS);
      if (!poll || typeof poll !== 'object' || !Array.isArray(poll.tasks)) {
        throw new CliError('INVALID_ARGUMENT', 'Relay returned a malformed poll response.');
      }
      logger.debug(`relay returned ${poll.tasks.length} ${poll.tasks.length === 1 ? 'task' : 'tasks'}`);
      if (poll.status === 'unpaired') {
        throw new RelayAuthError('The site reset this bridge pairing. Run setup again.');
      }
      failures.success();
      await noteReadySentinel();
      failureStreak = 0;
      sleepMs = interval;
      // A successful empty long-poll ends when its window expires or the relay
      // wakes it for queued work. Re-poll immediately so a new task is picked up
      // without a backoff; failures and executed tasks back off below. Only a
      // relay that ignores the hold and answers instantly is rate-limited to
      // the poll interval, so it cannot spin this loop into a hot request cycle.
      if (poll.tasks.length === 0) {
        const elapsed = Date.now() - pollStartedAt;
        if (elapsed < interval) await sleep(interval - elapsed, options.signal);
        continue;
      }

      for (const task of poll.tasks) {
        // Shape guard: a malformed task must be answered (when it carries an
        // id) instead of crashing the loop and being re-polled forever.
        const rawTask = task as { id?: unknown; operation?: unknown };
        if (typeof rawTask.id !== 'string' || !rawTask.operation || typeof rawTask.operation !== 'object') {
          logger.error('relay returned a malformed task; answering with an error', {
            request: typeof rawTask.id === 'string' ? rawTask.id.slice(0, 8) : undefined,
          });
          if (typeof rawTask.id === 'string') {
            try {
              await postResponse(http, token, errorResponse(
                rawTask.id,
                new CliError('INVALID_ARGUMENT', 'Relay task was malformed.'),
              ), options.signal);
            } catch { /* Best effort: the outer backoff handles transport failure. */ }
          }
          continue;
        }
        const operation = task.operation.operation;
        const request = task.id.slice(0, 8);
        const action = actionLabel(operation);
        const taskLogger = operation === 'inventory.status' ? logger.debug : logger.info;
        if (operation === 'org.list') {
          logger.info('org list started', { request });
        } else if (task.operation.operation === 'org.connect') {
          logger.info('org connect started', { request, alias: task.operation.alias });
        } else if (task.operation.operation === 'inventory.start') {
          logger.info('inventory loading started', {
            request,
            alias: task.operation.alias,
            families: familyScope(task.operation.families),
          });
        } else if (operation === 'inventory.status') {
          logger.debug('inventory progress check started', { request });
        } else {
          taskLogger(`${operation} started`, { request });
        }
        const startedAt = Date.now();
        if (await taskCancelled(http, token, task.id, options.signal)) {
          logger.info(`${action} skipped`, { request, reason: 'cancelled' });
          // Answer terminally so the relay slot frees now; skipping silently
          // would leave the cancelled task holding the slot until its expiry.
          await postResponse(http, token, {
            id: task.id,
            ok: false,
            error: { code: 'CANCELLED', message: 'The request was cancelled.' },
          }, options.signal).catch(() => undefined);
          continue;
        }
        let response: RelayResponse;
        let handoff: BridgeUpdateHandoff | null = null;
        try {
          const executed = await executeRelayOperationWithHandoff(state, task.operation, options.onUpdate, options.signal);
          handoff = executed.handoff;
          const result = executed.result;
          response = { id: task.id, ok: true, result };
          failures.success();
          const duration = formatDuration(Date.now() - startedAt);
          if (operation === 'org.list') {
            logger.info('org list finished', { request, count: resultCount(result), duration });
          } else if (task.operation.operation === 'org.connect') {
            logger.info('org connect finished', { request, alias: task.operation.alias, duration });
          } else if (operation === 'inventory.status') {
            reportInventoryResult(request, result, startedAt);
            logger.debug('inventory progress check finished', { request, duration });
          } else if (operation === 'inventory.start') {
            reportInventoryResult(request, result, startedAt);
            logger.debug('inventory.start finished', { request, duration });
          } else {
            taskLogger(`${operation} finished`, { request, duration });
          }
        } catch (error) {
          response = errorResponse(task.id, error);
          const message = safeErrorMessage(error);
          failures.report({
            key: `${operation}:${message}`,
            message: `${action} failed: ${message}`,
            fields: { request, duration: formatDuration(Date.now() - startedAt) },
          });
        }
        try {
          await postResponse(http, token, response, options.signal);
        } catch (error) {
          if (error instanceof RelayTerminalError) {
            // The Worker has stored a terminal failure for the browser; the
            // bridge itself is still healthy and must keep serving new tasks.
            const detail = safeErrorMessage(error).replace(/\.\s*$/, '');
            logger.error(
              `could not deliver ${operation} result: ${detail}. The browser can retry in smaller batches.`,
              { request },
            );
            continue;
          }
          throw error;
        }
        if (handoff) {
          // Stop this process's discovery before the replacement starts so
          // the two never run CLI calls against the same auth state.
          clearDiscoverySessions(state);
          try {
            await handoff.complete();
          } catch (error) {
            // The install succeeded but the replacement could not start. Keep
            // serving with this process so the user is not left with no bridge.
            logger.error(`could not start the updated bridge: ${safeErrorMessage(error)}`, { request });
            continue;
          }
        }
        if (response.ok && isRestarting(response.result)) {
          logger.info('update installed; stopping this bridge process');
          return;
        }
      }
    } catch (error) {
      if (options.signal?.aborted) break;
      if (error instanceof RelayAuthError) {
        logger.error(`stopping: ${safeErrorMessage(error)}`);
        return;
      }
      failureStreak += 1;
      sleepMs = Math.min(30_000, interval * 2 ** (failureStreak - 1));
      failures.report({
        key: 'relay',
        message: `relay request failed: ${safeErrorMessage(error)}`,
        fields: { retryIn: formatDuration(sleepMs) },
      });
    }

    try {
      await sleep(sleepMs, options.signal);
    } catch {
      break;
    }
  }
}

export type { RelayRequestState };
