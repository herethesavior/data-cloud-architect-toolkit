import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { cliVersionOutput, orgListJson, versionsJson } from '@dcat/test-fixtures';
import type { ProcessRunner, RunOptions } from '@dcat/salesforce-cli';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { capLiveResponse, lookupLiveMetadata } from './live-lookup.ts';
import { createAppState } from './state.ts';

const localHeaders = { host: 'localhost:3847' };
const compatibilityPath = join(tmpdir(), 'dcat-live-lookup-test-compatibility.json');
const base = '/services/data/v65.0/ssot';
const NOT_FOUND = JSON.stringify([{ errorCode: 'NOT_FOUND', message: 'The requested resource does not exist' }]);

beforeEach(() => rmSync(compatibilityPath, { force: true }));
afterEach(() => rmSync(compatibilityPath, { force: true }));

function config(mode: 'demo' | 'live') {
  return { ...loadConfig({ DCAT_API_COMPATIBILITY_PATH: compatibilityPath }, []), mode, sessionToken: 'live-test-token' };
}

type Handler = string | { failWith: string } | (() => Promise<string>);

interface Recorded {
  path: string;
  options: RunOptions | undefined;
}

/** A fake CLI that serves exactly the REST paths a test lists, and records every read. */
function fakeCli(handlers: Record<string, Handler>) {
  const reads: Recorded[] = [];
  const runner: ProcessRunner = {
    run: async (args, options) => {
      if (args[0] === '--version') return { stdout: cliVersionOutput, stderr: '', exitCode: 0 };
      if (args[0] === 'org' && args[1] === 'list') return { stdout: orgListJson, stderr: '', exitCode: 0 };
      if (args[0] === 'api' && args[1] === 'request' && args[2] === 'rest') {
        const path = args[3] ?? '';
        reads.push({ path, options });
        if (path === '/services/data/') return { stdout: versionsJson, stderr: '', exitCode: 0 };
        const handler = handlers[path];
        if (handler === undefined) return { stdout: '', stderr: `Unexpected REST path: ${path}`, exitCode: 1 };
        if (typeof handler === 'object') return { stdout: handler.failWith, stderr: '', exitCode: 1 };
        return { stdout: typeof handler === 'string' ? handler : await handler(), stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: `Unexpected CLI command: ${args.join(' ')}`, exitCode: 1 };
    },
  };
  return { runner, reads, objectReads: () => reads.filter((read) => read.path.startsWith(base)) };
}

const dmoBody = (fieldCount = 2) => JSON.stringify({
  name: 'Individual__dlm',
  label: 'Individual',
  category: 'Profile',
  fields: Array.from({ length: fieldCount }, (_, index) => ({ name: `Field_${index}__c`, label: `Field ${index}`, type: 'Text' })),
  // The hazard: a collection nested inside the object itself.
  relationships: [{ name: 'Other__dlm' }],
});

describe('live metadata lookup route', () => {
  it('rejects an unknown kind, an unsafe name and an unsafe data space before any CLI read', async () => {
    const cli = fakeCli({});
    const app = await buildApp({ config: config('live'), runner: cli.runner });
    for (const url of [
      '/api/orgs/demo-uat/live/transform/Account',
      '/api/orgs/demo-uat/live/dmo/a%20b',
      '/api/orgs/demo-uat/live/dmo/..%2Fsecret',
      '/api/orgs/demo-uat/live/dmo/Individual__dlm?dataspace=a%2Fb',
      '/api/orgs/demo-uat/live/dmo/Individual__dlm?apiVersion=65.0%3Bx',
    ]) {
      const response = await app.inject({ method: 'GET', url, headers: localHeaders });
      expect(response.statusCode, url).toBe(400);
    }
    expect(cli.reads).toHaveLength(0);
    await app.close();
  });

  it('serves a sample DMO, mappings and a miss in demo mode without touching the CLI', async () => {
    const cli = fakeCli({});
    const app = await buildApp({ config: config('demo'), runner: cli.runner });
    const dmo = demoInventory.dmos[0]!;

    const found = await app.inject({ method: 'GET', url: `/api/orgs/demo-uat/live/dmo/${dmo.apiName}`, headers: localHeaders });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ kind: 'dmo', status: 'ok', source: 'live', item: { apiName: dmo.apiName } });

    const mappings = await app.inject({ method: 'GET', url: `/api/orgs/demo-uat/live/mappings-for-dmo/${dmo.apiName}`, headers: localHeaders });
    expect(mappings.json().items.every((row: { targetObject: string }) => row.targetObject === dmo.apiName)).toBe(true);

    const missing = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Not_There__dlm', headers: localHeaders });
    expect(missing.json()).toMatchObject({ status: 'not-found' });
    const unknownOrg = await app.inject({ method: 'GET', url: '/api/orgs/nope/live/dmo/Individual__dlm', headers: localHeaders });
    expect(unknownOrg.statusCode).toBe(404);
    expect(cli.reads).toHaveLength(0);
    await app.close();
  });

  it('reads one DMO live at interactive priority and never mistakes a nested list for the object', async () => {
    const cli = fakeCli({ [`${base}/data-model-objects/Individual__dlm`]: dmoBody() });
    const app = await buildApp({ config: config('live'), runner: cli.runner });

    const response = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Individual__dlm', headers: localHeaders });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ kind: 'dmo', status: 'ok', source: 'live', apiVersion: '65.0', truncated: false });
    expect(body.item.apiName).toBe('Individual__dlm');
    expect(body.item.fields).toHaveLength(2);
    expect(cli.objectReads()).toHaveLength(1);
    expect(cli.objectReads()[0]!.options).toMatchObject({ priority: 'interactive', maxOutputBytes: 1_000_000 });
    await app.close();
  });

  it('does not wait for the inventory: only the version and the one object are read', async () => {
    const cli = fakeCli({ [`${base}/data-lake-objects/Order__dll`]: JSON.stringify({ dataLakeObjects: [{ name: 'Order__dll', fields: [] }] }) });
    const app = await buildApp({ config: config('live'), runner: cli.runner });

    const response = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dlo/Order__dll', headers: localHeaders });
    expect(response.json()).toMatchObject({ status: 'ok', item: { apiName: 'Order__dll' } });
    expect(cli.reads.map((read) => read.path)).toEqual(['/services/data/', `${base}/data-lake-objects/Order__dll`]);
    await app.close();
  });

  it('answers a missing object and a denied one as org answers, not errors', async () => {
    const cli = fakeCli({
      [`${base}/data-model-objects/Gone__dlm`]: { failWith: NOT_FOUND },
      [`${base}/segments/Secret_Segment`]: { failWith: JSON.stringify([{ errorCode: 'FORBIDDEN', message: 'HTTP status code: 403 INSUFFICIENT_ACCESS' }]) },
    });
    const app = await buildApp({ config: config('live'), runner: cli.runner });

    const missing = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Gone__dlm', headers: localHeaders });
    expect(missing.statusCode).toBe(200);
    expect(missing.json()).toMatchObject({ status: 'not-found', source: 'live' });
    // An answer the lookup cannot prove must not read as "does not exist".
    expect(missing.json().message).toMatch(/did not return an object with that name.*may not exist.*data space.*not be visible/i);

    const denied = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/segment/Secret_Segment', headers: localHeaders });
    expect(denied.json()).toMatchObject({ status: 'forbidden' });
    await app.close();
  });

  it('treats a DMO that nothing maps to as an empty result, not a failure', async () => {
    const noMaps = JSON.stringify([{ errorCode: 'NOT_FOUND', message: 'No object source target map found for the given target object' }]);
    const cli = fakeCli({
      [`${base}/data-model-object-mappings?dmoDeveloperName=Lonely__dlm`]: { failWith: noMaps },
      [`${base}/data-model-object-mappings?dmoDeveloperName=Gone__dlm`]: { failWith: NOT_FOUND },
    });
    const app = await buildApp({ config: config('live'), runner: cli.runner });
    const response = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/mappings-for-dmo/Lonely__dlm', headers: localHeaders });
    expect(response.json()).toMatchObject({ status: 'ok', items: [] });
    // A plain NOT_FOUND is not proof of "no mappings": the object itself may not exist.
    const gone = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/mappings-for-dmo/Gone__dlm', headers: localHeaders });
    expect(gone.json()).toMatchObject({ status: 'not-found' });
    expect(gone.json().items).toBeUndefined();
    await app.close();
  });

  it('reuses a recent answer and a recent miss instead of spending another CLI read', async () => {
    const cli = fakeCli({
      [`${base}/data-model-objects/Individual__dlm`]: dmoBody(),
      [`${base}/data-model-objects/Gone__dlm`]: { failWith: NOT_FOUND },
    });
    const app = await buildApp({ config: config('live'), runner: cli.runner });
    for (let index = 0; index < 3; index += 1) {
      await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Individual__dlm', headers: localHeaders });
      await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Gone__dlm', headers: localHeaders });
    }
    expect(cli.objectReads().map((read) => read.path)).toEqual([
      `${base}/data-model-objects/Individual__dlm`,
      `${base}/data-model-objects/Gone__dlm`,
    ]);
    // A different case of the same name is the same object.
    await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/individual__DLM', headers: localHeaders });
    expect(cli.objectReads()).toHaveLength(2);
    await app.close();
  });

  it('reads the API version once, however many lookups ask at the same time', async () => {
    const cli = fakeCli({
      [`${base}/data-model-objects/A__dlm`]: dmoBody(),
      [`${base}/data-model-objects/B__dlm`]: dmoBody(),
    });
    const app = await buildApp({ config: config('live'), runner: cli.runner });
    const [a, b] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/A__dlm', headers: localHeaders }),
      app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/B__dlm', headers: localHeaders }),
    ]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(cli.reads.filter((read) => read.path === '/services/data/')).toHaveLength(1);
    await app.close();
  });

  it('shares one read between identical concurrent lookups', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const cli = fakeCli({ [`${base}/data-model-objects/Individual__dlm`]: async () => { await gate; return dmoBody(); } });
    const app = await buildApp({ config: config('live'), runner: cli.runner });

    const first = app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Individual__dlm', headers: localHeaders });
    const second = app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Individual__dlm', headers: localHeaders });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.json().status).toBe('ok');
    expect(b.json().status).toBe('ok');
    expect(cli.objectReads()).toHaveLength(1);
    await app.close();
  });

  it('asks a third distinct lookup to wait when two are already running for the org', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = async () => { await gate; return dmoBody(); };
    const cli = fakeCli({
      [`${base}/data-model-objects/A__dlm`]: slow,
      [`${base}/data-model-objects/B__dlm`]: slow,
      [`${base}/data-model-objects/C__dlm`]: slow,
      [`${base}/data-model-objects/Prime__dlm`]: dmoBody(),
    });
    const app = await buildApp({ config: config('live'), runner: cli.runner });
    // Prime the version so the three lookups below go straight to the cap check.
    await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/Prime__dlm', headers: localHeaders });

    const a = app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/A__dlm', headers: localHeaders });
    const b = app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/B__dlm', headers: localHeaders });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const c = await app.inject({ method: 'GET', url: '/api/orgs/demo-uat/live/dmo/C__dlm', headers: localHeaders });
    expect(c.statusCode).toBe(429);
    expect(c.json().error.code).toBe('LIVE_BUSY');
    release();
    expect((await a).statusCode).toBe(200);
    expect((await b).statusCode).toBe(200);
    await app.close();
  });
});

describe('a read that is being cancelled', () => {
  it('is not handed to a question asked straight afterwards, which starts its own read', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const cli = fakeCli({
      [`${base}/data-model-objects/Individual__dlm`]: async () => {
        reads += 1;
        // Only the first read is held up; the cancelled one is still "running" when the next question arrives.
        if (reads === 1) await gate;
        return dmoBody();
      },
    });
    const state = createAppState(config('live'), cli.runner);
    const org = demoOrgs[0]!;
    const request = { kind: 'dmo' as const, name: 'Individual__dlm' };

    const stopped = new AbortController();
    const first = lookupLiveMetadata(state, org, request, stopped.signal).then(() => 'finished', (error: Error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 50));
    stopped.abort();
    expect(await first).toMatch(/cancelled/);

    // The person asks again at once. It must not fail with the other question's cancellation.
    const second = await lookupLiveMetadata(state, org, request, new AbortController().signal);
    expect(second.response.status).toBe('ok');
    expect(cli.objectReads()).toHaveLength(2);
    release();
  });
});

describe('when the org does not report an API version', () => {
  it('fails the lookup so it can be tried again, instead of answering "unsupported" and remembering it', async () => {
    let healthy = false;
    const inner = fakeCli({ [`${base}/data-model-objects/Individual__dlm`]: dmoBody() });
    const runner: ProcessRunner = {
      run: async (args, options) => {
        if (args[0] === 'api' && args[3] === '/services/data/' && !healthy) return { stdout: '', stderr: 'timed out', exitCode: 1 };
        return inner.runner.run(args, options);
      },
    };
    // "Latest" mode has no recommended version to fall back on, so a failed versions read leaves the version unknown.
    const state = createAppState(config('live'), runner);
    state.compatibility.selection = { mode: 'latest' };
    const org = demoOrgs[0]!;
    const request = { kind: 'dmo' as const, name: 'Individual__dlm' };

    await expect(lookupLiveMetadata(state, org, request, new AbortController().signal)).rejects.toThrow(/Try again in a moment/);

    // The CLI recovers: the very next lookup works, with no stale "unsupported" answer in the way.
    healthy = true;
    const up = await lookupLiveMetadata(state, org, request, new AbortController().signal);
    expect(up.response.status).toBe('ok');
  });
});

describe('capLiveResponse', () => {
  const dmo = (fields: number) => JSON.parse(dmoBody(fields)) as { fields: unknown[] };

  it('trims a very wide object and says so', () => {
    const response = capLiveResponse({
      kind: 'dmo', name: 'Wide__dlm', source: 'live', status: 'ok', apiVersion: '65.0',
      retrievedAt: '2026-12-30T00:00:00.000Z', truncated: false,
      item: { apiName: 'Wide__dlm', fields: dmo(500).fields.map((_, index) => ({ apiName: `F${index}` })) } as never,
    });
    expect((response.item as { fields: unknown[] }).fields).toHaveLength(300);
    expect(response.truncated).toBe(true);
  });

  it('leaves a small result alone', () => {
    const response = capLiveResponse({
      kind: 'relationships', name: 'X__dlm', source: 'live', status: 'ok', apiVersion: '65.0',
      retrievedAt: '2026-12-30T00:00:00.000Z', truncated: false, items: [],
    });
    expect(response.truncated).toBe(false);
  });
});
