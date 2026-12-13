import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliStatus, DiscoveryActivity, DiscoveryProgress, InventorySnapshot, OrgSummary, RelayTask, TransformBundle } from '@dcat/core';
import { RESOURCE_FAMILIES } from '@dcat/core';
import {
  buildActivationPath,
  buildActivationTargetPath,
  buildDataActionPath,
  buildDataActionTargetPath,
  buildDataGraphMetadataPath,
  buildFamilyPath,
  buildIdentityResolutionPath,
  buildSegmentPath,
} from '@dcat/data360-api';
import type { ProcessRunner, RunOptions } from '@dcat/salesforce-cli';
import { CliError } from '@dcat/salesforce-cli';
import {
  activationsJson,
  activationTargetsJson,
  calculatedInsightsJson,
  cliVersionOutput,
  connectorCatalogJson,
  connectorConnectionsJson,
  dataActionsJson,
  dataActionTargetsJson,
  dataGraphsJson,
  dataSpacesJson,
  dataStreamsJson,
  dataTransformsJson,
  demoInventory,
  demoOrgs,
  dlosJson,
  dmosJson,
  identityResolutionsJson,
  mappingsJson,
  orgListJson,
  segmentsJson,
  transformDetailJson,
  transformRunHistoryJson,
  transformScheduleJson,
  versionsJson,
} from '@dcat/test-fixtures';
import {
  createInventoryProgressReporter,
  executeRelayOperation,
  FetchRelayHttp,
  RelayAuthError,
  RelayTerminalError,
  runBridge,
  type RelayHttp,
} from './bridge.ts';
import { loadConfig } from './config.ts';
import { startDiscoverySession, suspendDiscoverySessions } from './discovery-sessions.ts';
import { resolveTransformContext } from './transform-context.ts';
import { loadApiVersionSelection } from './api-compatibility-store.ts';
import { resolveInventory } from './routes/orgs.ts';
import { createAppState, type AppState, type DiscoverySessionRecord } from './state.ts';

const restBodies: Record<string, string> = { '/services/data/': versionsJson };
for (const version of ['65.0', '67.0']) {
  const base = `/services/data/v${version}/ssot`;
  Object.assign(restBodies, {
    [`${base}/data-spaces?limit=100`]: dataSpacesJson,
    [`${base}/data-lake-objects?limit=20`]: dlosJson,
    [`${base}/data-lake-objects?limit=1`]: dlosJson,
    [`${base}/data-model-objects?limit=25&offset=0`]: dmosJson,
    [`${base}/data-model-object-mappings`]: mappingsJson,
    [`${base}/data-streams?limit=10`]: dataStreamsJson,
    [`${base}/connectors`]: connectorCatalogJson,
    [`${base}/connections?connectorType=SalesforceDotCom`]: connectorConnectionsJson,
    [`/${buildFamilyPath('data-transforms', version)}`]: dataTransformsJson,
    [`/${buildFamilyPath('calculated-insights', version)}`]: calculatedInsightsJson,
    [`/${buildSegmentPath(version, 'default')}`]: segmentsJson,
    [`/${buildSegmentPath(version, 'sales_space')}`]: JSON.stringify({ segments: [], totalSize: 0, batchSize: 50, offset: 0 }),
    [`/${buildActivationPath(version, null)}`]: activationsJson,
    [`/${buildActivationPath(version, 'sales_space')}`]: activationsJson,
    [`/${buildActivationTargetPath(version)}`]: activationTargetsJson,
    [`/${buildIdentityResolutionPath(version, null)}`]: identityResolutionsJson,
    [`/${buildIdentityResolutionPath(version, 'sales_space')}`]: identityResolutionsJson,
    [`/${buildDataGraphMetadataPath(version, 'default')}`]: dataGraphsJson,
    [`/${buildDataGraphMetadataPath(version, 'sales_space')}`]: JSON.stringify({ dataGraphMetadata: [] }),
    [`/${buildDataActionPath(version, 'default')}`]: dataActionsJson,
    [`/${buildDataActionPath(version, 'sales_space')}`]: JSON.stringify({ dataActions: [] }),
    [`/${buildDataActionTargetPath(version)}`]: dataActionTargetsJson,
    [`${base}/data-transforms/Account_Transform`]: transformDetailJson,
    [`${base}/data-transforms/Account_Transform?filterGroup=Big`]: transformDetailJson,
    [`${base}/data-transforms/Account_Transform/run-history`]: transformRunHistoryJson,
    [`${base}/data-transforms/Account_Transform/schedule`]: transformScheduleJson,
  });
}

function restBody(path: string): string | undefined {
  return restBodies[path]
    ?? (/^\/services\/data\/v(?:65|67)\.0\/ssot\/data-model-object-mappings\?/.test(path)
      && path.includes('dmoDeveloperName=')
      ? mappingsJson
      : path.includes('/relationships?')
        ? ''
        : undefined);
}

function createRunner(loginResult?: { stdout: string; stderr: string; exitCode: number }): ProcessRunner {
  return {
    run: vi.fn(async (args: readonly string[], _options?: RunOptions) => {
      if (args[0] === '--version') return { stdout: cliVersionOutput, stderr: '', exitCode: 0 };
      if (args[0] === 'org' && args[1] === 'list') return { stdout: orgListJson, stderr: '', exitCode: 0 };
      if (args[0] === 'org' && args[1] === 'login' && args[2] === 'web') {
        return loginResult ?? { stdout: '', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'api' && args[1] === 'request' && args[2] === 'rest') {
        const body = restBody(args[3] ?? '');
        return body === undefined
          ? { stdout: '', stderr: `Unexpected REST path: ${args[3] ?? ''}`, exitCode: 1 }
          : { stdout: body, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: `Unexpected CLI command: ${args.join(' ')}`, exitCode: 1 };
    }),
  };
}

const testCompatibilityPath = join(tmpdir(), 'dcat-bridge-test-compatibility.json');

beforeEach(() => rmSync(testCompatibilityPath, { force: true }));
afterEach(() => rmSync(testCompatibilityPath, { force: true }));

function createState(runner = createRunner()): AppState {
  const config = {
    ...loadConfig({ DCAT_API_COMPATIBILITY_PATH: testCompatibilityPath }, []),
    mode: 'live' as const,
    sessionToken: 'bridge-test-token',
  };
  return createAppState(config, runner);
}

async function operation<T>(state: AppState, value: unknown): Promise<T> {
  return (await executeRelayOperation(state, value)) as T;
}

/** Start a progressive session through the relay and poll it settled. */
async function inventoryViaSession(state: AppState, alias: string): Promise<InventorySnapshot> {
  const started = await operation<{ sessionId: string; snapshot: InventorySnapshot }>(state, {
    operation: 'inventory.start',
    alias,
  });
  let snapshot = started.snapshot;
  for (let attempt = 0; attempt < 200 && snapshot.progress?.state === 'running'; attempt += 1) {
    const status = await operation<{ sessionId: string; snapshot: InventorySnapshot }>(state, {
      operation: 'inventory.status',
      alias,
      sessionId: started.sessionId,
    });
    snapshot = status.snapshot;
    if (snapshot.progress?.state === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  return snapshot;
}

function task(operation: RelayTask['operation'], id = 'task-1'): RelayTask {
  return { id, operation, createdAt: '2026-11-18T00:00:00.000Z' };
}

function progressTask(): RelayTask {
  return task({
    operation: 'inventory.status',
    alias: 'demo-uat',
    sessionId: 'missing-session',
  });
}

const VALID_AGENT_TOKEN = 'a'.repeat(43);

class FakeRelayHttp implements RelayHttp {
  readonly calls: Array<{ path: string; body: unknown; signal?: AbortSignal }> = [];

  constructor(
    private readonly tasks: RelayTask[],
    private readonly controller: AbortController,
    private respondFailures = 0,
  ) {}

  async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    this.calls.push({ path, body, signal });
    if (path === '/api/relay/pair') return { agentToken: VALID_AGENT_TOKEN } as T;
    if (path === '/api/relay/cancelled') return { cancelled: false } as T;
    if (path === '/api/relay/poll') return { status: 'ok', tasks: this.tasks.splice(0) } as T;
    if (path === '/api/relay/respond') {
      if (this.respondFailures > 0) {
        this.respondFailures -= 1;
        if (this.respondFailures === 0) this.controller.abort();
        throw new Error('respond failed');
      }
      this.controller.abort();
      return { ok: true } as T;
    }
    throw new Error(`Unexpected relay path: ${path}`);
  }
}

/** Hands out several tasks in order so a full inventory lifecycle can be logged. */
class SequenceRelayHttp implements RelayHttp {
  private index = 0;

  constructor(
    private readonly tasks: RelayTask[],
    private readonly controller: AbortController,
    private readonly taskDelayMs = 0,
  ) {}

  async post<T>(path: string, _body: unknown, _signal?: AbortSignal): Promise<T> {
    if (path === '/api/relay/poll') {
      const next = this.tasks[this.index];
      this.index += 1;
      if (next && this.taskDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.taskDelayMs));
      }
      return { status: 'ok', tasks: next ? [next] : [] } as T;
    }
    if (path === '/api/relay/respond') {
      if (this.index >= this.tasks.length) this.controller.abort();
      return { ok: true } as T;
    }
    if (path === '/api/relay/cancelled') return { cancelled: false } as T;
    throw new Error(`Unexpected relay path: ${path}`);
  }
}

function respondBody(http: FakeRelayHttp) {
  const call = http.calls.find((entry) => entry.path === '/api/relay/respond');
  return call?.body as { agentToken: string; response: { id: string; ok: boolean; result?: unknown; error?: { code: string; message: string } } };
}

describe('executeRelayOperation', () => {
  it('runs each allowlisted operation with fixed CLI arguments', async () => {
    const runner = createRunner();
    const state = createState(runner);

    await expect(operation<CliStatus>(state, { operation: 'cli.status' })).resolves.toMatchObject({
      installed: true,
      version: '2.116.6',
    });
    await expect(operation<OrgSummary[]>(state, { operation: 'org.list' })).resolves.toMatchObject([
      { alias: 'demo-uat', source: 'salesforce-cli' },
    ]);

    const connected = await operation<OrgSummary>(state, {
      operation: 'org.connect',
      alias: 'demo-uat',
      instanceUrl: 'https://demo--uat.sandbox.my.salesforce.com',
    });
    expect(connected.alias).toBe('demo-uat');
    expect(runner.run).toHaveBeenCalledWith(
      ['org', 'login', 'web', '--alias', 'demo-uat', '--set-default', '--instance-url', 'https://demo--uat.sandbox.my.salesforce.com'],
      expect.objectContaining({ timeoutMs: 5 * 60_000 }),
    );
    expect(runner.run).toHaveBeenCalledWith(
      ['org', 'list', '--skip-connection-status', '--json'],
      { timeoutMs: 15_000 },
    );
    expect(connected.connectedStatus).toBe('Connected');

    const inventory = await inventoryViaSession(state, 'demo-uat');
    // The fixture org offers only 65.0/64.0, so the recommended pin falls
    // back to the highest offered version (see versions.ts).
    expect(inventory).toMatchObject({ mode: 'live', apiVersion: '65.0' });
    expect(inventory.warnings).toEqual([]);

    const bundle = await operation<TransformBundle>(state, {
      operation: 'transform.get',
      alias: 'demo-uat',
      id: 'Account_Transform',
      apiVersion: '65.0',
    });
    expect(bundle.sections).toEqual({ detail: 'available', runHistory: 'available', schedule: 'available' });
    expect(bundle.transform?.provenance.apiVersion).toBe('65.0');

    await expect(operation<{ mode: string }>(state, { operation: 'mode.set', mode: 'demo' })).resolves.toEqual({ mode: 'demo' });
    expect(state.mode).toBe('demo');
  });

  it('mode.set suspends live discovery instead of discarding it, and reuse resumes it', async () => {
    const state = createState();
    const started = await startDiscoverySession(state, demoOrgs[0]!, {});
    const sessionId = started.sessionId;
    const record = state.discoverySessions.get(sessionId)!;
    expect(record).toBeDefined();

    await operation(state, { operation: 'mode.set', mode: 'demo' });
    // The session survives the switch, suspended.
    expect(state.discoverySessions.has(sessionId)).toBe(true);
    expect(record.state.suspendedForModeSwitch).toBe(true);

    await operation(state, { operation: 'mode.set', mode: 'live' });
    const resumed = await startDiscoverySession(state, demoOrgs[0]!, { sessionId });
    expect(resumed.sessionId).toBe(sessionId);
    expect(record.state.suspendedForModeSwitch).toBe(false);
  });

  it('mode.set invalidates caches and bumps the epoch like the local route', async () => {
    const state = createState();
    await startDiscoverySession(state, demoOrgs[0]!, {});
    const epoch = state.cacheEpoch;
    expect(state.inventoryCache).not.toBeNull();

    await operation(state, { operation: 'mode.set', mode: 'demo' });

    // Suspending publishes a partial snapshot; the mode switch must erase it
    // (and stop pre-switch completions rewriting the caches) exactly like
    // POST /api/mode does locally.
    expect(state.cacheEpoch).toBe(epoch + 1);
    expect(state.inventoryCache).toBeNull();
    expect(state.orgsCache).toBeNull();
  });

  it('a queued discovery start aborted while waiting does not destroy the live session', async () => {
    const baseRunner = createRunner();
    const slowRunner: ProcessRunner = {
      run: async (args, options) => {
        if (args[3] === '/services/data/') {
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return baseRunner.run(args, options);
      },
    };
    const state = createState(slowRunner);
    const first = startDiscoverySession(state, demoOrgs[0]!, {});
    const secondController = new AbortController();
    const second = startDiscoverySession(state, demoOrgs[0]!, { refresh: true, signal: secondController.signal });
    second.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));
    secondController.abort();

    const started = await first;
    await expect(second).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    expect(state.discoverySessions.has(started.sessionId)).toBe(true);
  });

  it('does not serve a partial progressive snapshot as a complete inventory', async () => {
    const state = createState();
    const partial = {
      ...structuredClone(demoInventory),
      progress: { ...structuredClone(demoInventory.progress!), state: 'running' as const },
    };
    state.inventoryCache = { at: Date.now(), alias: 'demo-uat', inventory: partial, partial: true };

    const inventory = await resolveInventory(state, demoOrgs[0]!);

    expect(inventory).not.toBe(partial);
    expect(inventory.progress?.state).not.toBe('running');
    expect(inventory.apiVersion).toBe('65.0');
  });

  it('resolveInventory drains the progressive session and reuses the settled cache', async () => {
    const runner = createRunner();
    const state = createState(runner);
    const restCalls = () => vi.mocked(runner.run).mock.calls
      .filter(([args]) => args[0] === 'api').length;

    const first = await resolveInventory(state, demoOrgs[0]!);
    expect(first.progress?.state).toBe('complete');
    expect(first.segments).toHaveLength(1);
    expect(first.dataSpaces).toHaveLength(2);
    const callsAfterFirst = restCalls();
    expect(callsAfterFirst).toBeGreaterThan(0);

    const second = await resolveInventory(state, demoOrgs[0]!);
    expect(second).toBe(first);
    expect(restCalls()).toBe(callsAfterFirst);
  });

  it('resolveInventory restarts the drain when its session expires mid-load', async () => {
    const baseRunner = createRunner();
    const delayedRunner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api') await new Promise((resolve) => setTimeout(resolve, 30));
        return baseRunner.run(args, options);
      },
    };
    const state = createState(delayedRunner);
    const pending = resolveInventory(state, demoOrgs[0]!);
    await vi.waitFor(() => expect(state.discoverySessions.size).toBe(1));
    const recordId = [...state.discoverySessions.keys()][0]!;
    state.discoverySessions.delete(recordId);
    if (state.discoveryByAlias.get(demoOrgs[0]!.alias) === recordId) {
      state.discoveryByAlias.delete(demoOrgs[0]!.alias);
    }

    const inventory = await pending;
    expect(inventory.progress?.state).toBe('complete');
    expect(inventory.dataSpaces).toHaveLength(2);
  });

  it('resolveTransformContext peeks at the suspended session instead of draining it', async () => {
    const runner = createRunner();
    const state = createState(runner);
    await startDiscoverySession(state, demoOrgs[0]!, {});
    suspendDiscoverySessions(state);
    const restCalls = () => vi.mocked(runner.run).mock.calls
      .filter(([args]) => args[0] === 'api').length;
    const callsAtSuspend = restCalls();

    const context = await resolveTransformContext(state, demoOrgs[0]!, 'Account_Transform');

    expect(context.apiVersion).toBe('65.0');
    expect(restCalls()).toBe(callsAtSuspend);
  });

  it('does not reuse a process-wide API version for an org without a cache', async () => {
    const state = createState();
    state.compatibility = { ...state.compatibility, used: '68.0' };

    const bundle = await operation<TransformBundle>(state, {
      operation: 'transform.get',
      alias: 'demo-uat',
      id: 'Account_Transform',
    });

    expect(bundle.transform?.provenance.apiVersion).toBe('65.0');
  });

  it('drops org-scoped caches and sessions when an alias is reconnected', async () => {
    const state = createState();
    state.inventoryCache = {
      at: Date.now(),
      alias: 'demo-uat',
      inventory: { mode: 'live' } as InventorySnapshot,
    };
    state.discoverySessions.set('old-session', {
      id: 'old-session',
      alias: 'demo-uat',
      controller: new AbortController(),
    } as unknown as DiscoverySessionRecord);
    state.discoveryByAlias.set('demo-uat', 'old-session');

    await operation(state, { operation: 'org.connect', alias: 'demo-uat' });

    expect(state.orgsCache).toBeNull();
    expect(state.inventoryCache).toBeNull();
    expect(state.discoverySessions.size).toBe(0);
    expect(state.discoveryByAlias.size).toBe(0);
  });

  it('refuses a caller-supplied session id that belongs to another org', async () => {
    const state = createState();
    // Both aliases must authenticate so the refusal comes from the session
    // ownership check, not the org lookup that runs before it.
    const orgSummary = (alias: string) => ({
      alias, username: null, orgId: null, environment: 'sandbox' as const,
      connectedStatus: 'Connected', isDefault: alias === 'demo-uat', isDevHub: false, source: 'salesforce-cli' as const,
    });
    state.orgsCache = { at: Date.now(), orgs: [orgSummary('demo-uat'), orgSummary('demo-alt')] };
    await expect(operation(state, {
      operation: 'inventory.start',
      alias: 'demo-uat',
      sessionId: 'shared',
    })).resolves.toMatchObject({ sessionId: 'shared' });

    await expect(operation(state, {
      operation: 'inventory.start',
      alias: 'demo-alt',
      sessionId: 'shared',
    })).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });

    // The rejected request must not abort the valid session it tried to borrow.
    await expect(operation(state, {
      operation: 'inventory.status',
      alias: 'demo-uat',
      sessionId: 'shared',
    })).resolves.toMatchObject({ sessionId: 'shared' });

    await operation(state, { operation: 'mode.set', mode: 'demo' });
  });

  it('restarts only the requested families inside an existing discovery session', async () => {
    const state = createState();
    const first = await operation<{ sessionId: string }>(state, {
      operation: 'inventory.start',
      alias: 'demo-uat',
    });
    const record = state.discoverySessions.get(first.sessionId)!;
    await vi.waitFor(() => expect(record.state.families['data-spaces'].items.length).toBeGreaterThan(0));
    const spacesCursor = record.state.families['data-spaces'];
    const generationBefore = record.generation;

    const second = await operation<{ sessionId: string; snapshot: InventorySnapshot }>(state, {
      operation: 'inventory.start',
      alias: 'demo-uat',
      refresh: true,
      families: ['dlos', 'mappings', 'data-streams'],
    });

    expect(second.sessionId).toBe(first.sessionId);
    expect(record.generation).not.toBe(generationBefore);
    expect(record.state.families['data-spaces']).toBe(spacesCursor);
    expect(record.state.families.dmos).toBeDefined();
  });

  it('cancels a scoped refresh without stopping the reused session', async () => {
    const state = createState();
    const [org] = await operation<OrgSummary[]>(state, { operation: 'org.list' });
    const first = await operation<{ sessionId: string }>(state, {
      operation: 'inventory.start',
      alias: org!.alias,
    });
    const record = state.discoverySessions.get(first.sessionId)!;
    const spacesCursor = record.state.families['data-spaces'];
    const controller = new AbortController();

    await startDiscoverySession(state, org!, {
      refresh: true,
      families: ['dlos'],
      signal: controller.signal,
    });
    controller.abort();

    expect(state.discoverySessions.has(first.sessionId)).toBe(true);
    expect(record.controller.signal.aborted).toBe(false);
    expect(record.state.families.dlos.done).toBe(true);
    expect(record.state.families['data-spaces']).toBe(spacesCursor);
  });

  it('rebinds caller abort when a session is reused so a stale caller cannot kill it', async () => {
    const state = createState();
    const [org] = await operation<OrgSummary[]>(state, { operation: 'org.list' });
    const firstCaller = new AbortController();
    const secondCaller = new AbortController();

    const first = await startDiscoverySession(state, org!, { signal: firstCaller.signal });
    const second = await startDiscoverySession(state, org!, { signal: secondCaller.signal });
    expect(second.sessionId).toBe(first.sessionId);

    firstCaller.abort();
    expect(state.discoverySessions.has(first.sessionId)).toBe(true);

    secondCaller.abort();
    expect(state.discoverySessions.has(first.sessionId)).toBe(false);
  });

  it('refuses live-only operations and CLI probes while the bridge mirror is in demo mode', async () => {
    const runner = createRunner();
    const state = createState(runner);
    state.mode = 'demo';

    await expect(operation(state, { operation: 'org.connect', alias: 'demo-uat' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: /Switch to live mode before connecting an org/ });
    await expect(operation(state, { operation: 'compatibility.set', selection: { mode: 'latest' } }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: /Switch to live mode before changing the API version/ });
    await expect(operation(state, {
      operation: 'transform.get',
      alias: 'demo-uat',
      id: 'Account_Transform',
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const versionCalls = vi.mocked(runner.run).mock.calls.filter(([args]) => args[0] === '--version').length;
    await expect(operation<CliStatus>(state, { operation: 'cli.status' }))
      .resolves.toEqual({ installed: false, version: null, error: null });
    expect(vi.mocked(runner.run).mock.calls.filter(([args]) => args[0] === '--version')).toHaveLength(versionCalls);
    expect(vi.mocked(runner.run).mock.calls.some(([args]) => args[1] === 'login')).toBe(false);
  });

  it('changes the bridge-local API version through a typed relay operation', async () => {
    const state = createState();
    const saved = await operation(state, {
      operation: 'compatibility.set',
      selection: { mode: 'latest' },
    });
    expect(saved).toMatchObject({ selection: { mode: 'latest' }, recommended: '67.0' });
    expect(loadApiVersionSelection(testCompatibilityPath)).toEqual({ mode: 'latest' });

    const inventory = await inventoryViaSession(state, 'demo-uat');
    expect(inventory.apiVersion).toBe('65.0');
  });

  it('runs a bridge update only through the injected CLI hook', async () => {
    const state = createState();
    const handoff = { result: { updated: true, restarting: true }, complete: vi.fn() };
    const onUpdate = vi.fn(async () => handoff);

    await expect(executeRelayOperation(state, { operation: 'bridge.update' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(executeRelayOperation(state, { operation: 'bridge.update' }, onUpdate)).resolves.toMatchObject({
      restarting: true,
    });
    expect(onUpdate).toHaveBeenCalledOnce();
  });

  it('rejects unsupported operations, aliases, and login endpoints before spawning a command', async () => {
    const runner = createRunner();
    const state = createState(runner);

    await expect(executeRelayOperation(state, { operation: 'shell.exec', command: 'whoami' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'Unsupported bridge operation.' });
    await expect(executeRelayOperation(state, { operation: 'org.connect', alias: 'bad alias' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(executeRelayOperation(state, {
      operation: 'org.connect',
      alias: 'demo-uat',
      instanceUrl: 'https://evil.example',
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe('runBridge', () => {
  it('pairs an outbound agent, executes one task, and posts a redacted-free result', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'cli.status' })], controller);
    const state = createState();
    const onPaired = vi.fn();
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      code: 'PAIR12345678',
      state,
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
      onPaired,
    });

    expect(onPaired).toHaveBeenCalledWith(VALID_AGENT_TOKEN);
    expect(http.calls.map((call) => call.path)).toEqual([
      '/api/relay/pair',
      '/api/relay/poll',
      '/api/relay/cancelled',
      '/api/relay/respond',
    ]);
    expect(respondBody(http)).toMatchObject({
      agentToken: VALID_AGENT_TOKEN,
      response: { id: 'task-1', ok: true, result: { installed: true, version: '2.116.6' } },
    });
    expect(JSON.stringify(http.calls)).not.toMatch(/password|accessToken|refreshToken|sfdxAuthUrl/i);
    expect(http.calls.find((call) => call.path === '/api/relay/poll')?.body).toMatchObject({
      version: state.config.version,
      compatibility: state.compatibility,
      wait: true,
    });
  });

  it('refuses to persist a malformed pairing response', async () => {
    const controller = new AbortController();
    const onPaired = vi.fn();
    const http: RelayHttp = {
      async post<T>(path: string): Promise<T> {
        if (path === '/api/relay/pair') return {} as T;
        throw new Error(`Unexpected relay path: ${path}`);
      },
    };

    await expect(runBridge({
      relayUrl: 'https://dcat.example',
      code: 'PAIR12345678',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger: vi.fn(),
      onPaired,
    })).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    expect(onPaired).not.toHaveBeenCalled();
  });

  it('rejects a null pairing payload instead of crashing on agentToken', async () => {
    // An empty/non-JSON 200 body reaches the pairing path as null (the poll
    // path already guards this). It must surface the same UNEXPECTED_RESPONSE
    // as a malformed object, not a raw TypeError.
    const controller = new AbortController();
    const onPaired = vi.fn();
    const http: RelayHttp = {
      async post<T>(path: string): Promise<T> {
        if (path === '/api/relay/pair') return null as T;
        throw new Error(`Unexpected relay path: ${path}`);
      },
    };

    await expect(runBridge({
      relayUrl: 'https://dcat.example',
      code: 'PAIR12345678',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger: vi.fn(),
      onPaired,
    })).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    expect(onPaired).not.toHaveBeenCalled();
  });

  it('clears discovery sessions when the bridge stops', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'inventory.start', alias: 'demo-uat' })], controller);
    const state = createState();

    await runBridge({
      relayUrl: 'https://dcat.example',
      code: 'PAIR12345678',
      state,
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger: vi.fn(),
      onPaired: vi.fn(),
    });

    expect(state.discoverySessions.size).toBe(0);
  });

  it('re-polls immediately after an empty held poll so new tasks are picked up without backoff', async () => {
    const controller = new AbortController();
    let polls = 0;
    const http: RelayHttp = {
      async post<T>(path: string, _body: unknown): Promise<T> {
        if (path === '/api/relay/pair') return { agentToken: VALID_AGENT_TOKEN } as T;
        if (path === '/api/relay/cancelled') return { cancelled: false } as T;
        if (path === '/api/relay/poll') {
          polls += 1;
          // Emulate the relay holding the poll briefly, as production does.
          await new Promise((resolve) => setTimeout(resolve, 30));
          if (polls >= 2) controller.abort();
          return { status: 'ok', tasks: [] } as T;
        }
        throw new Error(`Unexpected relay path: ${path}`);
      },
    };
    const timer = setTimeout(() => controller.abort(), 5_000);

    await runBridge({
      relayUrl: 'https://dcat.example',
      code: 'PAIR12345678',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1_000,
      logger: vi.fn(),
      onPaired: vi.fn(),
    });
    clearTimeout(timer);

    expect(polls).toBe(2);
  });

  it('answers a malformed poll task with an error instead of looping on it forever', async () => {
    const controller = new AbortController();
    const responds: unknown[] = [];
    let polls = 0;
    const http: RelayHttp = {
      async post<T>(path: string, body: unknown): Promise<T> {
        if (path === '/api/relay/poll') {
          polls += 1;
          if (polls === 1) return { status: 'ok', tasks: [{ id: 'poison-1' }] } as T;
          controller.abort();
          return { status: 'ok', tasks: [] } as T;
        }
        if (path === '/api/relay/respond') {
          responds.push(body);
          return { ok: true } as T;
        }
        if (path === '/api/relay/cancelled') return { cancelled: false } as T;
        return {} as T;
      },
    };

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger: vi.fn(),
    });

    expect(polls).toBeGreaterThanOrEqual(2);
    expect(responds).toEqual([expect.objectContaining({
      response: expect.objectContaining({
        id: 'poison-1',
        ok: false,
        error: expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
      }),
    })]);
  });

  it('backs off exponentially when the relay rejects polls instantly', async () => {
    const controller = new AbortController();
    const pollTimes: number[] = [];
    const http: RelayHttp = {
      async post<T>(path: string): Promise<T> {
        if (path === '/api/relay/poll') {
          pollTimes.push(Date.now());
          throw new Error('relay unavailable');
        }
        return {} as T;
      },
    };
    const timer = setTimeout(() => controller.abort(), 700);

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 50,
      logger: vi.fn(),
    });
    clearTimeout(timer);

    expect(pollTimes.length).toBeGreaterThanOrEqual(3);
    expect(pollTimes.length).toBeLessThanOrEqual(6);
    const firstGap = pollTimes[1]! - pollTimes[0]!;
    const laterGap = pollTimes[3]! - pollTimes[2]!;
    expect(laterGap).toBeGreaterThan(firstGap * 1.5);
  });

  it('logs a rejected result as terminal for this request but recoverable by a new load', async () => {
    const controller = new AbortController();
    const relay = new FakeRelayHttp([task({ operation: 'cli.status' })], controller);
    const http: RelayHttp = {
      async post<T>(path: string, body: unknown): Promise<T> {
        if (path === '/api/relay/respond') {
          controller.abort();
          throw new RelayTerminalError('RESPONSE_TOO_LARGE', 'The result is too large to relay in one response.');
        }
        return relay.post<T>(path, body);
      },
    };
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    expect(logger).toHaveBeenCalledWith(expect.stringContaining(
      'could not deliver cli.status result: The result is too large to relay in one response. '
      + 'The browser can retry in smaller batches.',
    ));
  });

  it('retries a dropped result POST so completed work is not lost', async () => {
    const controller = new AbortController();
    const relay = new FakeRelayHttp([task({ operation: 'cli.status' })], controller);
    let respondCalls = 0;
    const http: RelayHttp = {
      async post<T>(path: string, body: unknown): Promise<T> {
        if (path === '/api/relay/respond') {
          respondCalls += 1;
          if (respondCalls === 1) throw new Error('Connection reset.');
        }
        return relay.post<T>(path, body);
      },
    };

    vi.useFakeTimers();
    try {
      const running = runBridge({
        relayUrl: 'https://dcat.example',
        token: 'agent-token',
        state: createState(),
        http,
        signal: controller.signal,
        pollIntervalMs: 1,
        logger: () => {},
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await running;
    } finally {
      vi.useRealTimers();
    }

    expect(respondCalls).toBe(2);
    expect(respondBody(relay).response).toMatchObject({
      id: 'task-1',
      ok: true,
      result: { installed: true, version: '2.116.6' },
    });
  });

  it('responds to a bridge update and stops the old agent after the restart handoff', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'bridge.update' })], controller);
    const state = createState();
    const logger = vi.fn();
    const complete = vi.fn();
    const onUpdate = vi.fn(async () => ({ result: { updated: true, restarting: true }, complete }));

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state,
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
      onUpdate,
    });

    expect(onUpdate).toHaveBeenCalledOnce();
    expect(respondBody(http).response).toMatchObject({ ok: true, result: { restarting: true } });
    expect(complete).toHaveBeenCalledOnce();
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('update installed; stopping this bridge process'));
    expect(http.calls.filter((call) => call.path === '/api/relay/respond')).toHaveLength(1);
  });

  it('does not start the replacement when the update response cannot be delivered', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'bridge.update' })], controller, 3);
    const complete = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      onUpdate: async () => ({ result: { updated: true, restarting: true }, complete }),
    });

    expect(complete).not.toHaveBeenCalled();
    expect(http.calls.filter((call) => call.path === '/api/relay/respond')).toHaveLength(3);
  });

  it('keeps serving when the replacement cannot start', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'bridge.update' })], controller);
    const logger = vi.fn();
    const complete = vi.fn(async () => {
      throw new Error('spawn failed');
    });

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
      onUpdate: async () => ({ result: { updated: true, restarting: true }, complete }),
    });

    expect(complete).toHaveBeenCalledOnce();
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('could not start the updated bridge'));
    expect(logger).not.toHaveBeenCalledWith(expect.stringContaining('update installed; stopping this bridge process'));
  });

  it('posts a redacted failure when an allowlisted command fails with credential-shaped output', async () => {
    const secret = `Bearer ${'sensitive-value-1234567890'}`;
    const runner = createRunner({ stdout: '', stderr: `Login failed: ${secret}`, exitCode: 1 });
    const state = createState(runner);
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'org.connect', alias: 'demo-uat' })], controller);

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state,
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger: () => {},
    });

    const response = respondBody(http).response;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('COMMAND_FAILED');
    expect(response.error?.message).toContain('[REDACTED]');
    expect(JSON.stringify(http.calls)).not.toContain('sensitive-value-1234567890');
  });

  it('requires a pairing code for a new bridge', async () => {
    const state = createState();
    await expect(runBridge({ relayUrl: 'https://dcat.example', state })).rejects.toBeInstanceOf(CliError);
  });

  it('preserves a relay authentication failure from an HTTP response', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'INVALID_AGENT_TOKEN', message: 'The site reset this bridge pairing.' },
    }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const http = new FetchRelayHttp('https://dcat.example', fetchFn);

    await expect(http.post('/api/relay/poll', { agentToken: 'revoked-token' }))
      .rejects.toBeInstanceOf(RelayAuthError);
  });

  it('treats an oversized relay result as terminal instead of retryable', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'RESPONSE_TOO_LARGE', message: 'The result is too large to relay in one response.' },
    }), { status: 413, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const http = new FetchRelayHttp('https://dcat.example', fetchFn);

    const call = http.post('/api/relay/respond', {
      agentToken: 'agent-token',
      response: { id: 'task-1', ok: true, result: 'x'.repeat(16) },
    });
    await expect(call).rejects.toBeInstanceOf(RelayTerminalError);
    await expect(call).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });

  it('skips a task that the site cancelled before execution and answers it as cancelled', async () => {
    const controller = new AbortController();
    const respond = vi.fn();
    const http: RelayHttp = {
      async post<T>(path: string, body?: unknown): Promise<T> {
        if (path === '/api/relay/poll') return { status: 'ok', tasks: [task({ operation: 'cli.status' })] } as T;
        if (path === '/api/relay/cancelled') {
          return { cancelled: true } as T;
        }
        if (path === '/api/relay/respond') {
          controller.abort();
          return respond(body) as T;
        }
        throw new Error(`Unexpected relay path: ${path}`);
      },
    };
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    // The skipped task is answered terminally so the relay slot frees now
    // instead of holding BRIDGE_BUSY until the request expires.
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({
      response: {
        id: 'task-1',
        ok: false,
        error: { code: 'CANCELLED', message: 'The request was cancelled.' },
      },
    }));
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('cli.status skipped request=task-1 reason=cancelled'));
  });

  it('does not execute a task when the cancelled check reports the pairing is revoked', async () => {
    const onUpdate = vi.fn(async () => ({ result: { updated: true, restarting: true }, complete: vi.fn() }));
    const http: RelayHttp = {
      async post<T>(path: string): Promise<T> {
        if (path === '/api/relay/poll') return { status: 'ok', tasks: [task({ operation: 'bridge.update' })] } as T;
        if (path === '/api/relay/cancelled') {
          throw new RelayAuthError('The site reset this bridge pairing. Run setup again.');
        }
        throw new Error(`Unexpected relay path: ${path}`);
      },
    };
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      pollIntervalMs: 1,
      logger,
      onUpdate,
    });

    // A revoked pairing must not run local side effects (here: npm install
    // via the update handoff) just because the pre-execution check failed.
    expect(onUpdate).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('stopping'));
  });

  it('stops polling when the relay reports an unpaired bridge', async () => {
    const controller = new AbortController();
    let calls = 0;
    const http: RelayHttp = {
      async post<T>() {
        calls += 1;
        if (calls === 2) controller.abort();
        return { status: 'unpaired', tasks: [] } as T;
      },
    };
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'revoked-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    expect(calls).toBe(1);
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('stopping'));
  });

  it('stops polling when the site invalidates the bridge pairing', async () => {
    const controller = new AbortController();
    let calls = 0;
    const http: RelayHttp = {
      async post() {
        calls += 1;
        if (calls === 2) controller.abort();
        throw new RelayAuthError('The site reset this bridge pairing. Run setup again.');
      },
    };
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'revoked-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    expect(calls).toBe(1);
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('stopping'));
    expect(logger).not.toHaveBeenCalledWith(expect.stringContaining('Retrying'));
  });

  it('logs each request with its operation and duration', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'cli.status' })], controller);
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    const messages = logger.mock.calls.map(([message]) => String(message));
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringContaining('ready; press Ctrl+C to stop'),
      expect.stringContaining('cli.status started request=task-1'),
      expect.stringContaining('cli.status finished request=task-1 duration='),
    ]));
    expect(messages.some((message) => message.includes('polling the relay for work'))).toBe(false);
  });

  it('colorizes request lines when the caller opts in', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'cli.status' })], controller);
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
      color: true,
    });

    const messages = logger.mock.calls.map(([message]) => String(message));
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringContaining('\u001b[32mINFO \u001b[0m \u001b[36mbridge   \u001b[0m ready; press Ctrl+C to stop'),
      expect.stringContaining('cli.status finished \u001b[2mrequest\u001b[0m=task-1'),
    ]));
  });

  it('reports org list work as a complete action', async () => {
    const controller = new AbortController();
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http: new FakeRelayHttp([task({ operation: 'org.list' })], controller),
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    expect(logger.mock.calls.map(([message]) => String(message))).toEqual(expect.arrayContaining([
      expect.stringContaining('org list started request=task-1'),
      expect.stringContaining('org list finished request=task-1 count=1 duration='),
    ]));
  });

  it('reports org connect work with its alias', async () => {
    const controller = new AbortController();
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http: new FakeRelayHttp([task({ operation: 'org.connect', alias: 'demo-uat' })], controller),
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    expect(logger.mock.calls.map(([message]) => String(message))).toEqual(expect.arrayContaining([
      expect.stringContaining('org connect started request=task-1 alias=demo-uat'),
      expect.stringContaining('org connect finished request=task-1 alias=demo-uat duration='),
    ]));
  });

  it('reports inventory loading from start through family transitions to completion', async () => {
    const controller = new AbortController();
    const logger = vi.fn();
    const sessionId = 'session-1';

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http: new SequenceRelayHttp([
        task({ operation: 'inventory.start', alias: 'demo-uat', sessionId }, 'task-1'),
        task({ operation: 'inventory.status', alias: 'demo-uat', sessionId }, 'task-2'),
      ], controller, 500),
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    const messages = logger.mock.calls.map(([message]) => String(message));
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringContaining('inventory loading started request=task-1 alias=demo-uat families=all'),
      expect.stringMatching(/inventory loading family=.+ request=task-/),
      expect.stringMatching(/inventory loading finished state=(complete|partial).+ duration=/),
    ]));
    expect(messages.filter((message) => message.includes('inventory loading finished'))).toHaveLength(1);
  });

  it('emits a throttled heartbeat while the same DMO phase is still active', () => {
    const info = vi.fn();
    const logger = { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let now = 1_000;
    const report = createInventoryProgressReporter(logger, () => now, 60_000);
    const progressFor = (state: DiscoveryProgress['state'], completed: number | null): DiscoveryProgress => ({
      sessionId: 'session-1',
      generation: 'generation-1',
      state,
      loaded: 300,
      total: null,
      families: RESOURCE_FAMILIES.map((family) => ({
        family,
        status: family === 'dmos' ? state === 'complete' ? 'complete' : 'partial' : 'complete',
        loaded: family === 'dmos' ? 300 : 0,
        total: null,
        pagesFetched: 1,
        hasMore: family === 'dmos' && state !== 'complete',
        activity: family === 'dmos' && completed === null
          ? null
          : family === 'dmos'
            ? {
              phase: 'relationship-lookups',
              completed: completed!,
              pending: 300 - completed!,
              failed: 0,
              total: 300,
              startedAt: '1970-01-01T00:00:31.000Z',
            } satisfies DiscoveryActivity
            : null,
        error: null,
      })),
      message: state === 'complete' ? 'All discovered metadata is loaded.' : 'Loading metadata in small batches.',
    });
    const result = (progress: DiscoveryProgress) => ({ snapshot: { progress } });

    report('task-1', result(progressFor('running', 120)), 1_000);
    now = 30_000;
    report('task-2', result(progressFor('running', 150)), 1_000);
    now = 62_000;
    report('task-3', result(progressFor('running', 180)), 1_000);

    const heartbeats = info.mock.calls.filter(([message]) => String(message).includes('still working'));
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0]![1]).toMatchObject({
      family: 'DMOs',
      phase: 'relationship-lookups',
      completed: 180,
      pending: 120,
      failed: 0,
      total: 300,
      loaded: 300,
      phaseElapsed: '31s',
      elapsed: '61s',
    });

    const complete = result(progressFor('complete', null));
    report('task-4', complete, 1_000);
    now = 200_000;
    report('task-5', complete, 1_000);
    const finishedCalls = info.mock.calls.filter(([message]) => String(message).includes('inventory loading finished'));
    expect(finishedCalls).toHaveLength(1);
    expect(finishedCalls[0]![1]).toMatchObject({
      lastPhase: 'relationship-lookups',
      phaseDuration: '31s',
    });
    expect(info.mock.calls.filter(([message]) => String(message).includes('still working'))).toHaveLength(1);

    // A scoped refresh reuses the session id but starts a new generation.
    now = 300_000;
    report('task-6', { snapshot: { progress: { ...progressFor('running', 10), generation: 'generation-2' } } }, now);
    now = 360_000;
    report('task-7', { snapshot: { progress: { ...progressFor('complete', null), generation: 'generation-2' } } }, now);
    expect(info.mock.calls.filter(([message]) => String(message).includes('inventory loading finished'))).toHaveLength(2);
  });

  it('bounds abandoned generations without changing later terminal logs', () => {
    const info = vi.fn();
    const logger = { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const report = createInventoryProgressReporter(logger, () => 1_000);
    const progressFor = (generation: string, state: DiscoveryProgress['state']): DiscoveryProgress => ({
      sessionId: 'session-1',
      generation,
      state,
      loaded: 2,
      total: null,
      families: RESOURCE_FAMILIES.map((family) => ({
        family,
        status: family === 'dmos' ? state === 'complete' ? 'complete' : 'partial' : 'complete',
        loaded: family === 'dmos' ? 2 : 0,
        total: null,
        pagesFetched: 1,
        hasMore: family === 'dmos' && state === 'running',
        activity: family === 'dmos' && state === 'running'
          ? {
            phase: 'relationship-lookups',
            completed: 1,
            pending: 1,
            failed: 0,
            total: 2,
            startedAt: '1970-01-01T00:00:31.000Z',
          } satisfies DiscoveryActivity
          : null,
        error: null,
      })),
      message: '',
    });
    const result = (progress: DiscoveryProgress) => ({ snapshot: { progress } });

    for (let generation = 0; generation < 65; generation += 1) {
      report(`task-${generation}`, result(progressFor(`gen-${generation}`, 'running')), 1_000);
    }
    report('task-terminal', result(progressFor('gen-0', 'complete')), 1_000);

    const finished = info.mock.calls.filter(([message]) => String(message).includes('inventory loading finished'));
    expect(finished).toHaveLength(1);
    expect(finished[0]![1]).not.toHaveProperty('lastPhase');
  });

  it('keeps frequent progress polls out of default logs but shows them in verbose mode', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([progressTask()], controller);
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });
    expect(logger.mock.calls.map(([message]) => String(message)).join('\n'))
      .not.toContain('inventory progress check started');

    const verboseController = new AbortController();
    const verboseLogger = vi.fn();
    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http: new FakeRelayHttp([progressTask()], verboseController),
      signal: verboseController.signal,
      pollIntervalMs: 1,
      logger: verboseLogger,
      logLevel: 'debug',
    });
    const verboseMessages = verboseLogger.mock.calls.map(([message]) => String(message));
    expect(verboseMessages).toEqual(expect.arrayContaining([
      expect.stringContaining('polling the relay for work'),
      expect.stringContaining('inventory progress check started request=task-1'),
    ]));
  });

  it('passes an abort signal to every relay request', async () => {
    const controller = new AbortController();
    const http = new FakeRelayHttp([task({ operation: 'cli.status' })], controller);

    await runBridge({
      relayUrl: 'https://dcat.example',
      code: 'PAIR12345678',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
    });

    expect(http.calls.length).toBeGreaterThan(0);
    expect(http.calls.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it('times out a stalled relay poll instead of hanging forever', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let polls = 0;
      const http: RelayHttp = {
        async post<T>(_path: string, _body: unknown, signal?: AbortSignal): Promise<T> {
          polls += 1;
          if (polls > 1) {
            controller.abort();
            throw new Error('Bridge stopped.');
          }
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('Request aborted')));
          });
          return undefined as T;
        },
      };
      const logger = vi.fn();
      const running = runBridge({
        relayUrl: 'https://dcat.example',
        token: 'agent-token',
        state: createState(),
        http,
        signal: controller.signal,
        pollIntervalMs: 1,
        logger,
      });

      await vi.advanceTimersByTimeAsync(45_001);
      await running;
      expect(logger).toHaveBeenCalledWith(expect.stringContaining('The relay did not respond in time'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('throttles repeated relay failures and reports recovery', async () => {
    const controller = new AbortController();
    let calls = 0;
    const http: RelayHttp = {
      async post<T>(): Promise<T> {
        calls += 1;
        if (calls === 3) {
          controller.abort();
          throw new Error('Bridge stopped.');
        }
        throw new Error('Network down.');
      },
    };
    const logger = vi.fn();

    await runBridge({
      relayUrl: 'https://dcat.example',
      token: 'agent-token',
      state: createState(),
      http,
      signal: controller.signal,
      pollIntervalMs: 1,
      logger,
    });

    expect(calls).toBe(3);
    expect(logger.mock.calls.filter(([message]) => String(message).includes('Network down'))).toHaveLength(1);
  });
});
