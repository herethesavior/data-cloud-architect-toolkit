import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { CliError } from '@dcat/salesforce-cli';
import type { ProcessRunner, RunOptions } from '@dcat/salesforce-cli';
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
  demoOrgs,
  dlosJson,
  dmosJson,
  identityResolutionsJson,
  mappingsJson,
  orgListJson,
  segmentsJson,
  transformDetailJson,
  transformHistoriesJson,
  transformLiveDetailJson,
  transformRunHistoryJson,
  transformScheduleJson,
  versionsJson,
} from '@dcat/test-fixtures';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { resolveInventory } from './routes/orgs.ts';
import { createAppState } from './state.ts';

const localHeaders = { host: 'localhost:3847' };
const testCompatibilityPath = join(tmpdir(), 'dcat-app-test-compatibility.json');

function testConfig(mode: 'demo' | 'live') {
  return {
    ...loadConfig({ DCAT_API_COMPATIBILITY_PATH: testCompatibilityPath }, []),
    mode,
    sessionToken: 'phase1-test-token',
  };
}

beforeEach(() => rmSync(testCompatibilityPath, { force: true }));
afterEach(() => rmSync(testCompatibilityPath, { force: true }));

async function demoApp() {
  const config = testConfig('demo');
  // Starting in demo must not call it, but switching to live refreshes status.
  return buildApp({ config, runner: liveCliRunner() });
}

/** Fake CLI that answers version, org-list, and every Data 360 REST path. */
function liveCliRunner(transformBodies: { detail?: string; runHistory?: string } = {}): ProcessRunner {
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
      [`${base}/data-transforms/Account_Transform`]: transformBodies.detail ?? transformDetailJson,
      [`${base}/data-transforms/Account_Transform?filterGroup=Big`]: transformBodies.detail ?? transformDetailJson,
      [`${base}/data-transforms/Account_Transform/run-history`]: transformBodies.runHistory ?? transformRunHistoryJson,
      [`${base}/data-transforms/Account_Transform/schedule`]: transformScheduleJson,
    });
  }
  const restBody = (path: string): string | undefined => restBodies[path]
    ?? (/^\/services\/data\/v(?:65|67)\.0\/ssot\/data-model-object-mappings\?/.test(path)
      && path.includes('dmoDeveloperName=')
      ? mappingsJson
      : path.includes('/relationships?')
        ? ''
        : undefined);
  return {
    run: vi.fn(async (args: readonly string[], _options?: RunOptions) => {
      if (args[0] === '--version') {
        return { stdout: cliVersionOutput, stderr: '', exitCode: 0 };
      }
      if (args[0] === 'org' && args[1] === 'list') {
        return { stdout: orgListJson, stderr: '', exitCode: 0 };
      }
      if (args[0] === 'org' && args[1] === 'login' && args[2] === 'web') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'api' && args[1] === 'request' && args[2] === 'rest') {
        const body = restBody(args[3] ?? '');
        if (body === undefined) {
          return { stdout: '', stderr: `Unexpected REST path: ${args[3] ?? ''}`, exitCode: 1 };
        }
        return { stdout: body, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: `Unexpected CLI command: ${args.join(' ')}`, exitCode: 1 };
    }),
  };
}

describe('local connector API', () => {
  it('recovers CLI status after a transient startup probe failure', async () => {
    // A cold first `sf --version` can time out and freeze installed:false at
    // startup, locking inventory in the UI. Status reads must re-probe in
    // the background and pick the CLI up once it answers.
    const config = testConfig('live');
    const inner = liveCliRunner();
    let versionProbes = 0;
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === '--version') {
          versionProbes += 1;
          if (versionProbes === 1) throw new CliError('TIMEOUT', 'sf --version timed out');
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });

    const first = await app.inject({ method: 'GET', url: '/api/health', headers: localHeaders });
    expect(first.json()).toMatchObject({ cli: { installed: false } });

    await new Promise((resolve) => setTimeout(resolve, 5_200));
    await vi.waitFor(async () => {
      const again = await app.inject({ method: 'GET', url: '/api/health', headers: localHeaders });
      expect(again.json()).toMatchObject({ cli: { installed: true } });
    }, { timeout: 10_000, interval: 500 });
    await app.close();
  }, 20_000);

  it('lets only scripts from the app itself run, and nothing frame or reshape the page', async () => {
    const app = await demoApp();
    for (const url of ['/api/health', '/', '/index.html']) {
      const response = await app.inject({ method: 'GET', url, headers: localHeaders });
      const policy = String(response.headers['content-security-policy']);
      expect(policy).toContain("script-src 'self'");
      expect(policy).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("base-uri 'none'");
      expect(policy).toContain("frame-ancestors 'none'");
      // The provider is the person's choice, so the page cannot name it in advance.
      expect(policy).not.toContain('connect-src');
    }
    await app.close();
  });

  it('reports health in demo mode without touching the CLI', async () => {
    const app = await demoApp();
    const response = await app.inject({ method: 'GET', url: '/api/health', headers: localHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', mode: 'demo' });
    await app.close();
  });

  it('exposes the bridge-local API compatibility setting', async () => {
    const app = await demoApp();
    const response = await app.inject({ method: 'GET', url: '/api/compatibility', headers: localHeaders });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      selection: { mode: 'recommended' },
      recommended: '67.0',
      supported: ['65.0', '66.0', '67.0', '68.0'],
    });
    await app.close();
  });

  it('rejects an arbitrary API version without saving it', async () => {
    const app = await demoApp();
    const denied = await app.inject({
      method: 'POST',
      url: '/api/compatibility',
      payload: { mode: 'specific', version: '99.0' },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(denied.statusCode).toBe(400);
    const status = await app.inject({ method: 'GET', url: '/api/compatibility', headers: localHeaders });
    expect(status.json().selection).toEqual({ mode: 'recommended' });
    await app.close();
  });

  it('refuses to change the API version in demo mode', async () => {
    const app = await demoApp();
    const refused = await app.inject({
      method: 'POST',
      url: '/api/compatibility',
      payload: { mode: 'specific', version: '68.0' },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await app.close();
  });

  it('saves a curated API version behind the session token', async () => {
    const app = await buildApp({ config: testConfig('live'), runner: liveCliRunner() });
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/api/compatibility',
      payload: { mode: 'specific', version: '68.0' },
      headers: localHeaders,
    });
    expect(unauthenticated.statusCode).toBe(401);

    const saved = await app.inject({
      method: 'POST',
      url: '/api/compatibility',
      payload: { mode: 'specific', version: '68.0' },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().selection).toEqual({ mode: 'specific', version: '68.0' });

    const status = await app.inject({ method: 'GET', url: '/api/compatibility', headers: localHeaders });
    expect(status.json().selection).toEqual({ mode: 'specific', version: '68.0' });
    const health = await app.inject({ method: 'GET', url: '/api/health', headers: localHeaders });
    expect(health.json().compatibility.selection).toEqual({ mode: 'specific', version: '68.0' });
    await app.close();
  });

  it('does not probe the CLI when starting in demo mode', async () => {
    const config = testConfig('demo');
    const run = vi.fn(async () => ({ stdout: cliVersionOutput, stderr: '', exitCode: 0 }));
    const app = await buildApp({ config, runner: { run } });

    const response = await app.inject({ method: 'GET', url: '/api/health', headers: localHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ mode: 'demo' });
    expect(run).not.toHaveBeenCalled();
    await app.close();
  });

  it('requires the per-run token for state-changing requests', async () => {
    const app = await demoApp();
    const denied = await app.inject({ method: 'POST', url: '/api/mode', payload: { mode: 'live' }, headers: localHeaders });
    expect(denied.statusCode).toBe(401);
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/mode',
      payload: { mode: 'live' },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ mode: 'live' });
    const session = await app.inject({ method: 'GET', url: '/api/session', headers: localHeaders });
    expect(session.json().mode).toBe('live');
    await app.close();
  });

  it('requires the per-run token to connect an org and runs only the fixed web login command', async () => {
    const config = testConfig('live');
    const runner = liveCliRunner();
    const app = await buildApp({ config, runner });

    const denied = await app.inject({
      method: 'POST',
      url: '/api/orgs/connect',
      payload: { alias: 'demo-uat' },
      headers: localHeaders,
    });
    expect(denied.statusCode).toBe(401);

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/orgs/connect',
      payload: { alias: 'demo-uat', instanceUrl: 'https://demo--uat.sandbox.my.salesforce.com' },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ alias: 'demo-uat', source: 'salesforce-cli' });
    expect(runner.run).toHaveBeenCalledWith(
      ['org', 'login', 'web', '--alias', 'demo-uat', '--set-default', '--instance-url', 'https://demo--uat.sandbox.my.salesforce.com'],
      expect.objectContaining({ timeoutMs: 5 * 60_000 }),
    );
    await app.close();
  });

  it('rejects live org connection in demo mode and validates the instance URL', async () => {
    const demo = await demoApp();
    const deniedDemo = await demo.inject({
      method: 'POST',
      url: '/api/orgs/connect',
      payload: { alias: 'demo-uat' },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(deniedDemo.statusCode).toBe(400);
    expect(deniedDemo.json().error.code).toBe('INVALID_ARGUMENT');
    await demo.close();

    const config = testConfig('live');
    const runner = liveCliRunner();
    const live = await buildApp({ config, runner });
    const badUrl = await live.inject({
      method: 'POST',
      url: '/api/orgs/connect',
      payload: { alias: 'demo-uat', instanceUrl: 'https://evil.example' },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(badUrl.statusCode).toBe(400);
    expect(badUrl.json().error.code).toBe('INVALID_ARGUMENT');
    expect(runner.run).not.toHaveBeenCalledWith(
      expect.arrayContaining(['login']),
      expect.anything(),
    );
    await live.close();
  });

  it('does not expose an all-at-once inventory GET route', async () => {
    const app = await demoApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/inventory?refresh=1',
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it('serves demo orgs and a clearly labelled demo inventory', async () => {
    const app = await demoApp();
    const orgs = await app.inject({ method: 'GET', url: '/api/orgs', headers: localHeaders });
    expect(orgs.statusCode).toBe(200);
    expect(orgs.json()[0]).toMatchObject({ alias: 'demo-uat', source: 'demo-fixture' });

    const inventory = await app.inject({
      method: 'POST',
      url: '/api/orgs/demo-uat/inventory/session',
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
      payload: {},
    });
    expect(inventory.statusCode).toBe(200);
    expect(inventory.json().snapshot.mode).toBe('demo');
    expect(inventory.json().snapshot.dlos.length).toBeGreaterThan(0);
    expect(inventory.json().snapshot.dmos.length).toBeGreaterThan(0);
    await app.close();
  });

  it('rejects non-loopback hosts and origins', async () => {
    const app = await demoApp();
    const badHost = await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'evil.example' } });
    expect(badHost.statusCode).toBe(403);
    const badOrigin = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { ...localHeaders, origin: 'https://evil.example' },
    });
    expect(badOrigin.statusCode).toBe(403);
    await app.close();
  });

  it('discovers live inventory through the CLI and labels it live', async () => {
    const config = testConfig('live');
    const app = await buildApp({ config, runner: liveCliRunner() });

    const health = await app.inject({ method: 'GET', url: '/api/health', headers: localHeaders });
    expect(health.json().mode).toBe('live');

    const headers = { ...localHeaders, 'x-dcat-token': 'phase1-test-token' };
    const started = await app.inject({
      method: 'POST',
      url: '/api/orgs/demo-uat/inventory/session',
      headers,
      payload: {},
    });
    expect(started.statusCode).toBe(200);
    const sessionId = started.json().sessionId as string;
    let body = started.json().snapshot;
    for (let attempt = 0; attempt < 200 && body.progress?.state === 'running'; attempt += 1) {
      const status = await app.inject({
        method: 'POST',
        url: `/api/orgs/demo-uat/inventory/session/${sessionId}`,
        headers,
        payload: {},
      });
      expect(status.statusCode).toBe(200);
      body = status.json().snapshot;
      if (body.progress?.state === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    expect(body.progress?.state).toBe('complete');
    expect(body.mode).toBe('live');
    // Fixture org offers only 65.0/64.0; the recommended pin falls back.
    expect(body.apiVersion).toBe('65.0');
    expect(body.dlos.length).toBeGreaterThan(0);
    expect(body.dmos.length).toBeGreaterThan(0);
    expect(body.dataSpaces.length).toBeGreaterThan(0);
    expect(body.capabilities.length).toBeGreaterThanOrEqual(7);
    expect(body.capabilities.every((capability: { status: string }) => capability.status === 'available')).toBe(true);
    expect(body.warnings).toHaveLength(0);
    expect(JSON.stringify(body)).not.toContain('DISCOVERY_PENDING');
    expect(body.dlos[0].provenance).toMatchObject({ apiVersion: '65.0', confidence: 'source' });
    await app.close();
  });

  it('validates scoped discovery families on the local session route', async () => {
    const config = testConfig('live');
    const app = await buildApp({ config, runner: liveCliRunner() });
    const headers = { ...localHeaders, 'x-dcat-token': 'phase1-test-token' };

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/orgs/demo-uat/inventory/session',
      payload: { refresh: true, families: ['dlos', 'not-a-family'] },
      headers,
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_ARGUMENT');

    const valid = await app.inject({
      method: 'POST',
      url: '/api/orgs/demo-uat/inventory/session',
      payload: { refresh: true, families: ['mappings'] },
      headers,
    });
    expect(valid.statusCode).toBe(200);
    await app.close();
  });

  it('suspends live discovery on a mode switch and resumes the same session on return', async () => {
    const config = testConfig('live');
    const app = await buildApp({ config, runner: liveCliRunner() });
    const headers = { ...localHeaders, 'x-dcat-token': 'phase1-test-token' };

    const started = await app.inject({
      method: 'POST',
      url: '/api/orgs/demo-uat/inventory/session',
      payload: {},
      headers,
    });
    expect(started.statusCode).toBe(200);
    const sessionId = started.json().sessionId as string;
    expect(sessionId).toBeTruthy();

    const switched = await app.inject({
      method: 'POST',
      url: '/api/mode',
      payload: { mode: 'demo' },
      headers,
    });
    expect(switched.json()).toMatchObject({ mode: 'demo' });

    const switchedBack = await app.inject({
      method: 'POST',
      url: '/api/mode',
      payload: { mode: 'live' },
      headers,
    });
    expect(switchedBack.json()).toMatchObject({ mode: 'live' });

    const status = await app.inject({
      method: 'POST',
      url: `/api/orgs/demo-uat/inventory/session/${encodeURIComponent(sessionId)}`,
      payload: {},
      headers,
    });
    // The session survived the round trip: same id, resumed progress.
    expect(status.statusCode).toBe(200);
    expect(status.json().sessionId).toBe(sessionId);
    await app.close();
  });

  it('serves a labelled demo transform bundle on a plain GET', async () => {
    const app = await demoApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Normalize_Contacts',
      headers: localHeaders,
    });

    expect(response.statusCode).toBe(200);
    const bundle = response.json();
    expect(bundle.transform).toMatchObject({ apiName: 'Normalize_Contacts', type: 'Batch', status: 'Active' });
    expect(bundle.transform.status).not.toBe(bundle.transform.lastRunStatus);
    expect(bundle.runs).toHaveLength(2);
    expect(bundle.schedule).toMatchObject({ cadence: 'Daily at 02:00 UTC', enabled: true });
    expect(bundle.sections).toEqual({ detail: 'available', runHistory: 'available', schedule: 'available' });
    expect(JSON.stringify(bundle.messages)).toContain('Demo fixture');
    await app.close();
  });

  it('returns TRANSFORM_NOT_FOUND for an unknown demo transform id', async () => {
    const app = await demoApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Not_A_Transform',
      headers: localHeaders,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('TRANSFORM_NOT_FOUND');
    await app.close();
  });

  it('returns TRANSFORM_NOT_FOUND for prototype-member demo transform ids', async () => {
    const app = await demoApp();
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/orgs/demo-uat/data-transforms/${id}`,
        headers: localHeaders,
      });
      expect(response.statusCode, id).toBe(404);
      expect(response.json().error.code, id).toBe('TRANSFORM_NOT_FOUND');
    }
    await app.close();
  });

  it('fetches a live transform bundle through the allowlisted GET paths without a token', async () => {
    const config = testConfig('live');
    const runner = liveCliRunner();
    const app = await buildApp({ config, runner });

    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Account_Transform',
      headers: localHeaders,
    });
    expect(response.statusCode).toBe(200);
    const bundle = response.json();
    expect(bundle.transform).toMatchObject({ apiName: 'Account_Transform', type: 'Batch' });
    expect(bundle.runs).toHaveLength(2);
    expect(bundle.schedule).toMatchObject({ cadence: 'Daily', enabled: true });
    expect(bundle.transform.provenance).toMatchObject({ apiVersion: '65.0', confidence: 'source' });
    expect(bundle.sections).toEqual({ detail: 'available', runHistory: 'available', schedule: 'available' });

    const restPaths = vi.mocked(runner.run).mock.calls
      .map(([args]) => args[3])
      .filter((path) => path?.includes('/data-transforms/'));
    expect(restPaths).toEqual(expect.arrayContaining([
      '/services/data/v65.0/ssot/data-transforms/Account_Transform?filterGroup=Big',
      '/services/data/v65.0/ssot/data-transforms/Account_Transform/run-history',
      '/services/data/v65.0/ssot/data-transforms/Account_Transform/schedule',
    ]));
    await app.close();
  });

  it('reads only the definition, at interactive priority, when asked for an explanation', async () => {
    const config = testConfig('live');
    const runner = liveCliRunner();
    const app = await buildApp({ config, runner });

    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Account_Transform?scope=explanation&priority=interactive',
      headers: localHeaders,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().sections).toEqual({ detail: 'available', runHistory: 'not-started', schedule: 'not-started' });

    const transformReads = vi.mocked(runner.run).mock.calls
      .filter(([args]) => args[3]?.includes('/data-transforms/'));
    expect(transformReads.map(([args]) => args[3])).toEqual([
      '/services/data/v65.0/ssot/data-transforms/Account_Transform?filterGroup=Big',
    ]);
    expect(transformReads[0]![1]).toMatchObject({ priority: 'interactive' });

    // Anything other than the two allowlisted hints is ignored, not trusted.
    const ignored = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Account_Transform?scope=everything&priority=urgent',
      headers: localHeaders,
    });
    expect(ignored.json().sections.runHistory).toBe('available');
    await app.close();
  });

  it('normalizes live Big transform detail and documented histories through the connector', async () => {
    const config = testConfig('live');
    const runner = liveCliRunner({
      detail: transformLiveDetailJson,
      runHistory: transformHistoriesJson,
    });
    const app = await buildApp({ config, runner });

    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Account_Transform',
      headers: localHeaders,
    });
    expect(response.statusCode).toBe(200);
    const bundle = response.json();
    expect(bundle.transform).toMatchObject({
      apiName: 'AccountTransform',
      inputs: ['Account_Home__dll'],
      outputs: ['Account_Cleaned__dll'],
    });
    expect(bundle.transform.definition).toContain('AccountTransformDefinition');
    expect(bundle.transform.visualDefinition.nodes).toHaveLength(2);
    expect(bundle.runs).toMatchObject([{ id: 'req-1dtg7000001XCY5AAO', status: 'Success' }]);
    expect(bundle.sections).toEqual({ detail: 'available', runHistory: 'available', schedule: 'available' });
    await app.close();
  });

  it('uses a browser-resolved API version without resolving a full inventory first', async () => {
    const config = testConfig('live');
    const runner = liveCliRunner();
    const app = await buildApp({ config, runner });

    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Account_Transform?apiVersion=65.0',
      headers: localHeaders,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().transform.provenance).toMatchObject({ apiVersion: '65.0' });

    const restPaths = vi.mocked(runner.run).mock.calls
      .map(([args]) => args[3])
      .filter((path): path is string => Boolean(path?.startsWith('/services/data/')));
    expect(restPaths.every((path) => path.includes('/data-transforms/'))).toBe(true);
    expect(restPaths.some((path) => path.includes('/data-spaces'))).toBe(false);
    await app.close();
  });

  it('rejects an invalid transform API version hint before making CLI requests', async () => {
    const config = testConfig('live');
    const runner = liveCliRunner();
    const app = await buildApp({ config, runner });

    const response = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/Account_Transform?apiVersion=not-a-version',
      headers: localHeaders,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_ARGUMENT');
    expect(vi.mocked(runner.run).mock.calls.some(([args]) => args[0] === 'api')).toBe(false);
    await app.close();
  });

  it('validates alias and transform id before doing any work', async () => {
    const app = await demoApp();
    const badAlias = await app.inject({
      method: 'GET',
      url: '/api/orgs/bad%20alias/data-transforms/Normalize_Contacts',
      headers: localHeaders,
    });
    expect(badAlias.statusCode).toBe(400);
    expect(badAlias.json().error.code).toBe('INVALID_ARGUMENT');

    const badId = await app.inject({
      method: 'GET',
      url: '/api/orgs/demo-uat/data-transforms/bad%21id',
      headers: localHeaders,
    });
    expect(badId.statusCode).toBe(400);
    expect(badId.json().error.code).toBe('INVALID_ARGUMENT');
    await app.close();
  });

  it('previews local org and inventory calls in the connector log', async () => {
    const config = testConfig('live');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const app = await buildApp({ config, runner: liveCliRunner(), logger });

    const orgs = await app.inject({ method: 'GET', url: '/api/orgs', headers: localHeaders });
    expect(orgs.statusCode).toBe(200);
    const started = await app.inject({
      method: 'POST',
      url: '/api/orgs/demo-uat/inventory/session',
      payload: { refresh: true, families: ['mappings'] },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(started.statusCode).toBe(200);

    const messages = logger.info.mock.calls.map(([message]) => String(message));
    expect(messages).toEqual(expect.arrayContaining([
      'org list started',
      'org list finished',
      'inventory loading started',
    ]));
    expect(messages.some((message) => message.startsWith('inventory loading family='))).toBe(true);
    await app.close();
  });

  it('shares one in-flight org list across concurrent cold-cache requests', async () => {
    const config = testConfig('live');
    const inner = liveCliRunner();
    let orgListCalls = 0;
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'org' && args[1] === 'list') {
          orgListCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });

    const responses = await Promise.all([
      app.inject({ method: 'GET', url: '/api/orgs', headers: localHeaders }),
      app.inject({ method: 'GET', url: '/api/orgs', headers: localHeaders }),
      app.inject({ method: 'GET', url: '/api/orgs', headers: localHeaders }),
    ]);
    expect(responses.every((response) => response.statusCode === 200)).toBe(true);
    expect(orgListCalls).toBe(1);
    await app.close();
  });

  it('stops background discovery when the app closes', async () => {
    const config = testConfig('live');
    const inner = liveCliRunner();
    let restCalls = 0;
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api') {
          restCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });
    const started = await app.inject({
      method: 'POST',
      url: '/api/orgs/demo-uat/inventory/session',
      payload: { refresh: true },
      headers: { ...localHeaders, 'x-dcat-token': 'phase1-test-token' },
    });
    expect(started.statusCode).toBe(200);
    await vi.waitFor(() => expect(restCalls).toBeGreaterThanOrEqual(2));

    await app.close();
    // Allow the one in-flight call to settle, then the count must freeze:
    // a closed app must not keep spawning CLI discovery in the background.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterClose = restCalls;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(restCalls).toBe(afterClose);
  });

  it('aborts a discovery start when the browser disconnects during the version probe', async () => {
    const config = testConfig('live');
    const inner = liveCliRunner();
    const restPaths: string[] = [];
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api') {
          restPaths.push(String(args[3] ?? ''));
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });
    const address = await app.listen({ port: 0 });
    const controller = new AbortController();
    const pending = fetch(`${address}/api/orgs/demo-uat/inventory/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dcat-token': 'phase1-test-token' },
      body: JSON.stringify({ refresh: true }),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 1200));

    expect(restPaths.some((path) => path.includes('/ssot/data-spaces'))).toBe(false);
    await app.close();
  });

  it('does not let a probe finished after a compatibility change overwrite the saved selection', async () => {
    // The start captures the selection at probe time; saving a new specific
    // version mid-probe invalidates that probe. The completion must not
    // silently revert the in-memory selection to the probe's, and the start
    // must not register a load at the superseded version.
    const config = testConfig('live');
    const inner = liveCliRunner();
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api') await new Promise((resolve) => setTimeout(resolve, 600));
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });
    const address = await app.listen({ port: 0 });
    const pending = fetch(`${address}/api/orgs/demo-uat/inventory/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dcat-token': 'phase1-test-token' },
      body: JSON.stringify({ refresh: true }),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const saved = await fetch(`${address}/api/compatibility`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dcat-token': 'phase1-test-token' },
      body: JSON.stringify({ mode: 'specific', version: '68.0' }),
    });
    expect(saved.status).toBe(200);

    const started = await pending;
    expect(started.status).not.toBe(200);
    // SESSION_EXPIRED (not a hard cancellation) so the web client's
    // fresh-session recovery restarts the load under the saved selection.
    expect(await started.json()).toMatchObject({ error: { code: 'SESSION_EXPIRED' } });
    const compatibility = await (await fetch(`${address}/api/compatibility`, { headers: localHeaders })).json() as { selection: unknown };
    expect(compatibility.selection).toEqual({ mode: 'specific', version: '68.0' });
    await app.close();
  });

  it('does not register a discovery session whose probe finished after a switch to demo', async () => {
    // Demo mode must never invoke the CLI. A switch landing while the version
    // probe is in flight supersedes that start: no session registers and no
    // family REST calls fire after the switch.
    const config = testConfig('live');
    const inner = liveCliRunner();
    const restPaths: string[] = [];
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api') {
          restPaths.push(String(args[3] ?? ''));
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });
    const address = await app.listen({ port: 0 });
    const pending = fetch(`${address}/api/orgs/demo-uat/inventory/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dcat-token': 'phase1-test-token' },
      body: JSON.stringify({ refresh: true }),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const switched = await fetch(`${address}/api/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dcat-token': 'phase1-test-token' },
      body: JSON.stringify({ mode: 'demo' }),
    });
    expect(switched.status).toBe(200);

    const started = await pending;
    expect(started.status).not.toBe(200);
    expect(await started.json()).toMatchObject({ error: { code: 'SESSION_EXPIRED' } });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(restPaths.some((path) => path.includes('/ssot/'))).toBe(false);
    await app.close();
  });

  it('aborts transform detail CLI work when the browser disconnects', async () => {
    const config = testConfig('live');
    const inner = liveCliRunner();
    let detailSignal: AbortSignal | undefined;
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api' && String(args[3] ?? '').includes('/data-transforms/Account_Transform')) {
          detailSignal = options?.signal;
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });
    const address = await app.listen({ port: 0 });
    const controller = new AbortController();
    const pending = fetch(`${address}/api/orgs/demo-uat/data-transforms/Account_Transform?apiVersion=65.0`, {
      headers: localHeaders,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(detailSignal).toBeDefined();
    expect(detailSignal?.aborted).toBe(true);
    await app.close();
  });

  it('does not fail a joined inventory drain when the first caller disconnects', async () => {
    // Two cold-cache callers share one discovery drain. The first caller's
    // disconnect ends only its own wait; the second caller is still waiting
    // on the same load and must receive its result, not the cancellation.
    const config = testConfig('live');
    const inner = liveCliRunner();
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api' && String(args[3] ?? '').includes('/ssot/data-spaces')) {
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        return inner.run(args, options);
      },
    };
    const state = createAppState(config, runner);
    const org = demoOrgs[0]!;
    const first = new AbortController();
    const firstPending = resolveInventory(state, org, false, first.signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const secondPending = resolveInventory(state, org, false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    first.abort();

    await expect(firstPending).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    const second = await secondPending;
    expect(second.org.alias).toBe(org.alias);
    expect(second.dataSpaces.length).toBeGreaterThan(0);
  });

  it('aborts org display CLI work when the browser disconnects', async () => {
    const config = testConfig('live');
    const inner = liveCliRunner();
    let displaySignal: AbortSignal | undefined;
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'org' && args[1] === 'display') {
          displaySignal = options?.signal;
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });
    const address = await app.listen({ port: 0 });
    const controller = new AbortController();
    const pending = fetch(`${address}/api/orgs/demo-uat`, {
      headers: localHeaders,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(displaySignal).toBeDefined();
    expect(displaySignal?.aborted).toBe(true);
    await app.close();
  });

  it('aborts an org login when the browser disconnects', async () => {
    const config = testConfig('live');
    const inner = liveCliRunner();
    let loginSignal: AbortSignal | undefined;
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'org' && args[1] === 'login') {
          loginSignal = options?.signal;
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
        return inner.run(args, options);
      },
    };
    const app = await buildApp({ config, runner });
    const address = await app.listen({ port: 0 });
    const controller = new AbortController();
    const pending = fetch(`${address}/api/orgs/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dcat-token': 'phase1-test-token', ...localHeaders },
      body: JSON.stringify({ alias: 'demo-uat' }),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(loginSignal).toBeDefined();
    expect(loginSignal?.aborted).toBe(true);
    await app.close();
  });

  it('answers API-shaped unknown paths with JSON 404 and keeps one error envelope', async () => {
    const app = await demoApp();
    for (const url of ['/api', '/%61pi/unknown', '//api/health']) {
      const response = await app.inject({ method: 'GET', url, headers: localHeaders });
      expect(response.statusCode, url).toBe(404);
      expect(response.json().error.code, url).toBe('NOT_FOUND');
      expect(response.headers['cache-control'], url).toContain('no-store');
    }
    const postElsewhere = await app.inject({
      method: 'POST',
      url: '/unknown-thing',
      headers: localHeaders,
      payload: {},
    });
    expect(postElsewhere.statusCode).toBe(404);
    expect(postElsewhere.json().error.code).toBe('NOT_FOUND');

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/mode',
      headers: { ...localHeaders, 'content-type': 'application/json', 'x-dcat-token': 'phase1-test-token' },
      payload: '{not json',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('INVALID_ARGUMENT');
    await app.close();
  });

  it('packaged launcher refuses to start without a web bundle', () => {
    const emptyDist = mkdtempSync(join(tmpdir(), 'dcat-empty-web-'));
    try {
      const result = spawnSync(process.execPath, [join(process.cwd(), 'packages/dcat/bin/dcat.mjs')], {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, DCAT_WEB_DIST: emptyDist },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('web bundle is missing');
    } finally {
      rmSync(emptyDist, { recursive: true, force: true });
    }
  });

  it('keeps serving when the connector log sink throws', async () => {
    const config = testConfig('live');
    const throwing = () => { throw new Error('stdout closed'); };
    const logger = { debug: throwing, info: throwing, warn: throwing, error: throwing };
    const app = await buildApp({ config, runner: liveCliRunner(), logger });

    const orgs = await app.inject({ method: 'GET', url: '/api/orgs', headers: localHeaders });
    expect(orgs.statusCode).toBe(200);
    await app.close();
  });
});
