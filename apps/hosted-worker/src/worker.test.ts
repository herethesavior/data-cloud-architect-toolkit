import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_PROBE_MAX_TIMEOUT_MS, RELAY_OPERATION_TIMEOUT_MS, createApiVersionStatus } from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';
import app from './index.ts';
import { getBridgeUpdateStatus, resetNpmVersionCache, resetRelayDoStatusCache } from './relay.ts';
import { RELAY_DO_PROTOCOL_VERSION, RelayDurableObjectCore, boundCompatibility } from './relay-do.ts';
import { createSession } from './session.ts';
import { FakeKV, FakeRelayDO, FakeSqlStorage, makeTestEnv } from './test-support.ts';
import type { Env } from './types.ts';

function makeEnv(kv: FakeKV = new FakeKV()): Env {
  return makeTestEnv(kv);
}

/** KV wrapper that flips the stored session token during unpair's pairing-key delete. */
class TokenFlipOnPairingDeleteKV extends FakeKV {
  flippedToken: string | null = null;
  private flipped = false;

  override async delete(key: string): Promise<void> {
    if (!this.flipped && key.startsWith('pairing:') && this.flippedToken) {
      this.flipped = true;
      // Simulate a pairing that completed (and saved its token) while the
      // unpair was between its reload check and its reset save.
      for (const [storeKey, raw] of this.store) {
        if (!storeKey.startsWith('session:')) continue;
        const record = JSON.parse(raw) as { relay: { agentToken: string | null } };
        record.relay.agentToken = this.flippedToken;
        this.store.set(storeKey, JSON.stringify(record));
      }
    }
    return super.delete(key);
  }
}

interface StartedSession {
  token: string;
  cookie: string;
  headers: Record<string, string>;
}

async function startSession(env: Env): Promise<StartedSession> {
  const response = await app.request('/api/session', {}, env);
  const body = (await response.json()) as { token: string; mode: string };
  const cookie = (response.headers.get('set-cookie') || '').split(';')[0]!;
  return { token: body.token, cookie, headers: { cookie, 'x-dcat-token': body.token } };
}

async function postJson<T>(path: string, body: unknown, headers: Record<string, string>, env: Env): Promise<T> {
  const response = await app.request(path, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, env);
  return (await response.json()) as T;
}

const cli = { installed: true, version: '2.116.6', error: null };
const npmLatestUrl = 'https://registry.npmjs.org/@dcat-toolkit/bridge/latest';

function stubRelayDo(responder: (request: Request) => Promise<Response>): Env['RELAY_DO'] {
  return {
    idFromString: (id) => ({ toString: () => id }),
    idFromName: (name) => ({ toString: () => name }),
    get: () => ({ fetch: (request: Request) => Promise.resolve(responder(request)) }),
  };
}

function relayError(code: string, message: string, status: number): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubNpmVersion(version: string, status = 200) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    expect(String(input)).toBe(npmLatestUrl);
    return new Response(JSON.stringify({ version }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function pairedSession(version: string) {
  const session = createSession('live');
  session.relay.agentToken = 'agent-token-1234567890';
  session.relay.agentVersion = version;
  session.relay.lastSeenAt = Date.now();
  return session;
}

beforeEach(() => {
  resetNpmVersionCache();
  resetRelayDoStatusCache();
  stubNpmVersion('0.1.3');
});

afterEach(() => {
  resetNpmVersionCache();
  resetRelayDoStatusCache();
  vi.unstubAllGlobals();
});

describe('hosted session contract', () => {
  it('issues a CSRF token and switches mode only with the token', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    expect(session.token).toMatch(/\S/);
    expect(session.cookie).toContain('dcat_session=');

    const denied = await app.request('/api/mode', {
      method: 'POST',
      headers: { cookie: session.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'demo' }),
    }, env);
    expect(denied.status).toBe(401);

    const allowedResponse = await app.request('/api/mode', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'demo' }),
    }, env);
    expect(await allowedResponse.json()).toEqual({ mode: 'demo' });
    expect(allowedResponse.headers.get('set-cookie')).toMatch(/Max-Age=2592000/);
  });

  it('does not spend KV writes minting sessions for anonymous bootstraps', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await app.request('/api/session', {}, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('set-cookie')).toContain('dcat_session=');
    }
    // No session was persisted: an attacker discarding the cookie cannot
    // burn the shared 1,000-write daily KV budget one bootstrap at a time.
    expect(kv.writes).toBe(0);

    // The bootstrapped cookie+token still materialize a session on the
    // first mutating call.
    const session = await startSession(env);
    const writesAfterBootstrap = kv.writes;
    const mode = await app.request('/api/mode', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'demo' }),
    }, env);
    expect(mode.status).toBe(200);
    expect(kv.writes).toBeGreaterThan(writesAfterBootstrap);
  });

  it('does not rewrite the session when the mode is unchanged', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    const session = await startSession(env);
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    const writes = kv.writes;
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    expect(kv.writes).toBe(writes);
  });

  it('does not rewrite the session when unpairing an unpaired session', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    const session = await startSession(env);
    // Materialize the lazy bootstrap session first (first mutation).
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    const writes = kv.writes;
    const unpair = await postJson('/api/relay/unpair', {}, session.headers, env);
    expect(unpair).toEqual({ paired: false });
    expect(kv.writes).toBe(writes);
  });

  it('serves labelled demo fixtures without a bridge', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);

    const orgs = await app.request('/api/orgs', { headers: session.headers }, env);
    expect((await orgs.json() as Array<{ source: string }>)[0]?.source).toBe('demo-fixture');

    const inventory = await app.request('/api/orgs/demo-uat/inventory', { headers: session.headers }, env);
    expect((await inventory.json() as { mode: string }).mode).toBe('demo');
  });

  it('serves demo inventory through the progressive session routes the web client calls', async () => {
    // The web client loads inventory exclusively through
    // POST .../inventory/session (then polls .../session/:id while running).
    // The Worker must expose the same contract as the local connector, or a
    // fresh hosted demo visit fails with a route 404 the client reads as a
    // too-old bridge.
    const env = makeEnv();
    const session = await startSession(env);
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);

    const started = await app.request('/api/orgs/demo-uat/inventory/session', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'client-session-1' }),
    }, env);
    expect(started.status).toBe(200);
    const startedBody = await started.json() as { sessionId: string; snapshot: { mode: string } };
    expect(startedBody.sessionId).toBe('client-session-1');
    expect(startedBody.snapshot.mode).toBe('demo');

    const poll = await app.request('/api/orgs/demo-uat/inventory/session/client-session-1', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(poll.status).toBe(200);
    const pollBody = await poll.json() as { sessionId: string; snapshot: { mode: string } };
    expect(pollBody.sessionId).toBe('client-session-1');
    expect(pollBody.snapshot.mode).toBe('demo');

    // Session routes are mutations: they require the session token, like the
    // local connector's requireSessionToken guard.
    const denied = await app.request('/api/orgs/demo-uat/inventory/session', {
      method: 'POST',
      headers: { cookie: session.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(denied.status).toBe(401);
  });

  it('no longer exposes OAuth routes', async () => {
    const env = makeEnv();
    for (const path of ['/api/auth/login', '/api/auth/callback', '/api/auth/status', '/api/auth/logout']) {
      const response = await app.request(path, {}, env);
      expect(response.status).toBe(404);
    }
  });
});

describe('hosted bridge relay', () => {
  it('derives the relay object id from a name inside the namespace', async () => {
    const env = makeEnv();
    const base = new FakeRelayDO();
    const idFromName = vi.fn((name: string) => base.idFromName(name));
    const idFromString = vi.fn((id: string) => base.idFromString(id));
    env.RELAY_DO = { idFromName, idFromString, get: (id) => base.get(id) };

    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    expect(paired.agentToken).toMatch(/\S/);
    expect(idFromString).not.toHaveBeenCalled();
    expect(idFromName).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/));
  });

  it('pairs an outbound agent, runs one typed operation, and returns a redacted result', async () => {
    const env = makeEnv();
    const session = await startSession(env);

    const denied = await app.request('/api/relay/requests', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'org.list' }),
    }, env);
    expect(denied.status).toBe(409);

    const pairing = await postJson<{ code: string; installCommand: string }>('/api/relay/pairing', {}, session.headers, env);
    expect(pairing.code).toMatch(/^[A-Za-z0-9_-]{12,}$/);
    expect(pairing.installCommand).toContain(pairing.code);
    expect(pairing.installCommand).toContain('--relay');

    const compatibility = createApiVersionStatus();
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      version: '0.1.0',
      cli,
      compatibility,
    }, {}, env);
    expect(paired.agentToken).toMatch(/\S/);

    const replay = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, cli }),
    }, env);
    expect(replay.status).toBe(400);

    const waiting = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect(await waiting.json()).toMatchObject({ paired: true, relay: 'waiting', cli, compatibility });

    const firstPoll = await postJson<{ tasks: unknown[] }>('/api/relay/poll', {
      agentToken: paired.agentToken,
      cli,
      compatibility,
    }, {}, env);
    expect(firstPoll.tasks).toEqual([]);

    const connected = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect((await connected.json() as { relay: string }).relay).toBe('connected');

    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'org.list',
    }, session.headers, env);
    expect(created.id).toMatch(/\S/);

    const busy = await app.request('/api/relay/requests', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'cli.status' }),
    }, env);
    expect(busy.status).toBe(409);

    const taskPoll = await postJson<{ tasks: Array<{ id: string; operation: { operation: string } }> }>('/api/relay/poll', {
      agentToken: paired.agentToken,
      cli,
    }, {}, env);
    expect(taskPoll.tasks).toHaveLength(1);
    expect(taskPoll.tasks[0]).toMatchObject({ id: created.id, operation: { operation: 'org.list' } });

    const running = await app.request(`/api/relay/requests/${created.id}`, { headers: session.headers }, env);
    expect((await running.json() as { status: string }).status).toBe('running');

    const result = [{ alias: 'prod-org', source: 'salesforce-cli' }];
    await postJson('/api/relay/respond', {
      agentToken: paired.agentToken,
      response: { id: created.id, ok: true, result },
    }, {}, env);

    const completed = await app.request(`/api/relay/requests/${created.id}`, { headers: session.headers }, env);
    expect(await completed.json()).toMatchObject({ id: created.id, status: 'completed', result });

    const unpair = await postJson('/api/relay/unpair', {}, session.headers, env);
    expect(unpair).toEqual({ paired: false });

    const staleAgent = await app.request('/api/relay/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentToken: paired.agentToken, cli }),
    }, env);
    expect(staleAgent.status).toBe(401);
  });

  it('redacts and bounds bridge-supplied CLI and error text at ingestion', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli: { installed: true, version: '2.0.0', error: 'Bearer abcdefghijklmnopqrstuvwx fake failure' },
    }, {}, env);

    const status = await (await app.request('/api/relay/status', { headers: session.headers }, env)).json() as {
      cli: { error: string | null };
    };
    expect(status.cli.error).not.toContain('abcdefghijklmnopqrstuvwx');
    expect((status.cli.error ?? '').length).toBeLessThanOrEqual(500);

    const created = await postJson<{ id: string }>('/api/relay/requests', { operation: 'org.list' }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    await postJson('/api/relay/respond', {
      agentToken: paired.agentToken,
      response: {
        id: created.id,
        ok: false,
        error: { code: 'COMMAND_FAILED', message: `Authorization: Bearer abcdefghijklmnopqrstuvwx ${'x'.repeat(600)}` },
      },
    }, {}, env);
    const state = await (await app.request(`/api/relay/requests/${created.id}`, { headers: session.headers }, env)).json() as {
      error: { code: string; message: string } | null;
    };
    expect(state.error?.message).not.toContain('abcdefghijklmnopqrstuvwx');
    expect((state.error?.message ?? '').length).toBeLessThanOrEqual(500);
  });

  it('redeems a pairing code only once under concurrent requests', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const attempt = () => app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, cli }),
    }, env);

    const responses = await Promise.all([attempt(), attempt(), attempt()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409, 409]);

    const tokens: string[] = [];
    for (const response of responses) {
      const body = await response.clone().json().catch(() => null) as { agentToken?: string } | null;
      if (body?.agentToken) tokens.push(body.agentToken);
    }
    expect(tokens).toHaveLength(1);
    const poll = await app.request('/api/relay/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentToken: tokens[0], cli }),
    }, env);
    expect(poll.status).toBe(200);
  });

  it('retries token revocation when the relay answers a transient failure', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson('/api/relay/pair', { code: pairing.code, cli }, {}, env);

    let unpairCalls = 0;
    env.RELAY_DO = stubRelayDo(async (request) => {
      if (new URL(request.url).pathname === '/unpair') {
        unpairCalls += 1;
        if (unpairCalls === 1) return relayError('BRIDGE_RELAY_UNAVAILABLE', 'try again', 503);
        return new Response(JSON.stringify({ paired: false }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return relayError('NOT_FOUND', 'unexpected', 404);
    });

    const unpair = await postJson<{ paired: boolean }>('/api/relay/unpair', {}, session.headers, env);
    expect(unpair.paired).toBe(false);
    expect(unpairCalls).toBe(2);
  });

  it('does not mint or persist a session for unauthenticated mutating posts', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);

    const mode = await app.request('/api/mode', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'demo' }),
    }, env);
    expect(mode.status).toBe(401);
    expect(kv.writes).toBe(0);
    expect(mode.headers.get('set-cookie')).toBeNull();

    const pairing = await app.request('/api/relay/pairing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }, env);
    expect(pairing.status).toBe(401);
    expect(kv.writes).toBe(0);

    // Garbage session cookies and malformed pairing codes are rejected before
    // any KV lookup is spent on them.
    const readsBefore = kv.reads;
    await app.request('/api/session', { headers: { cookie: 'dcat_session=not-a-real-session-id' } }, env);
    expect(kv.reads).toBe(readsBefore);
    const badPair = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'short', cli }),
    }, env);
    expect(badPair.status).toBe(400);
    expect(kv.reads).toBe(readsBefore);
  });

  it('pairs through the recovery branch when the stored token is stale', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    const session = await startSession(env);
    // Materialize the lazy bootstrap session so the record can be poked.
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    const sessionId = session.cookie.split('=')[1]!;
    const code = 'Ab3_xY9kLmN0';
    const record = JSON.parse(kv.store.get(`session:${sessionId}`)!) as {
      relay: Record<string, unknown>;
    };
    record.relay.agentToken = 'A'.repeat(43);
    record.relay.pairingCode = code;
    record.relay.pairingExpiresAt = Date.now() + 60_000;
    kv.store.set(`session:${sessionId}`, JSON.stringify(record));
    kv.store.set(`pairing:${code}`, sessionId);

    const paired = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, cli }),
    }, env);

    expect(paired.status).toBe(200);
    const body = await paired.json() as { agentToken: string };
    expect(body.agentToken).toMatch(/\S/);
    expect(kv.store.has(`pairing:${code}`)).toBe(false);
  });

  it('never hands out a pairing code whose KV key is gone', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    const session = await startSession(env);
    const first = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    kv.store.delete(`pairing:${first.code}`);

    const second = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);

    expect(kv.store.get(`pairing:${second.code}`)).toBe(session.cookie.split('=')[1]);
    const paired = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: second.code, cli }),
    }, env);
    expect(paired.status).toBe(200);
  });

  it('wakes a held bridge poll when the browser unpairs', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    let pollSettled = false;
    const heldPoll = postJson<{ error?: { code?: string }; tasks?: unknown[] }>('/api/relay/poll', {
      agentToken: paired.agentToken,
      cli,
      wait: true,
    }, {}, env).then((result) => {
      pollSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pollSettled).toBe(false);

    const unpair = await postJson('/api/relay/unpair', {}, session.headers, env);
    expect(unpair).toEqual({ paired: false });
    expect(await heldPoll).toMatchObject({ error: { code: 'INVALID_AGENT_TOKEN' } });
  });

  it('keeps agent heartbeats and responses from overwriting browser session state', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      version: '0.1.4',
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const sessionWritesAfterPair = kv.puts.filter((key) => key.startsWith('session:')).length;
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    await postJson('/api/relay/respond', {
      agentToken: paired.agentToken,
      response: { id: created.id, ok: true, result: cli },
    }, {}, env);
    const status = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect((await status.json() as { mode: string }).mode).toBe('live');

    expect(kv.puts.filter((key) => key.startsWith('session:'))).toHaveLength(sessionWritesAfterPair);
    expect(kv.puts.some((key) => key.startsWith('relay:'))).toBe(false);
    expect(kv.puts.some((key) => key.startsWith('agent:'))).toBe(false);
    expect(kv.deletes.some((key) => key.startsWith('relay:'))).toBe(false);
  });

  it('refreshes bridge liveness when a long task posts its result', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const nowSpy = vi.spyOn(Date, 'now');
    const now = Date.now();
    nowSpy.mockReturnValue(now + 61_000);
    try {
      await postJson('/api/relay/respond', {
        agentToken: paired.agentToken,
        response: { id: created.id, ok: true, result: cli },
      }, {}, env);

      // The bridge could not poll while it was busy, but its result is proof of
      // life. The next request must not be rejected as an offline bridge.
      const next = await postJson<{ id: string }>('/api/relay/requests', {
        operation: 'org.list',
      }, session.headers, env);
      expect(next.id).not.toBe(created.id);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('performs zero KV operations while an agent polls', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    for (let index = 0; index < 50; index += 1) {
      await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    }
    await postJson<{ id: string }>('/api/relay/requests', { operation: 'cli.status' }, session.headers, env);

    // Browser routes still read the session once; only agent polls are KV-free.
    const reads = kv.reads;
    const writes = kv.writes;
    const removals = kv.removals;
    for (let index = 0; index < 10; index += 1) {
      await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    }

    expect(kv.reads).toBe(reads);
    expect(kv.writes).toBe(writes);
    expect(kv.removals).toBe(removals);
  });

  it('wakes an idle long poll as soon as the browser queues work', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    const poll = postJson<{ tasks: Array<{ id: string }> }>('/api/relay/poll', {
      agentToken: paired.agentToken,
      cli,
      wait: true,
    }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'org.list',
    }, session.headers, env);

    expect((await poll).tasks).toMatchObject([{ id: created.id, operation: { operation: 'org.list' } }]);
  });

  it('serves current agent CLI state and cancels relayed requests when the mode changes', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    const updatedCli = { installed: true, version: '2.159.7', error: null };
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli: updatedCli }, {}, env);

    const cliStatus = await app.request('/api/cli/status', { headers: session.headers }, env);
    expect(await cliStatus.json()).toEqual(updatedCli);

    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    const cancelled = await app.request(`/api/relay/requests/${created.id}`, {
      headers: session.headers,
    }, env);
    expect(await cancelled.json()).toMatchObject({
      id: created.id,
      status: 'failed',
      error: { code: 'CANCELLED' },
    });
  });

  it('delivers the queued mode.set operation to an idle paired bridge on mode change', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);

    const poll = await postJson<{ tasks: Array<{ operation: { operation: string; mode?: string } }> }>(
      '/api/relay/poll',
      { agentToken: paired.agentToken, cli },
      {},
      env,
    );
    expect(poll.tasks).toMatchObject([{ operation: { operation: 'mode.set', mode: 'demo' } }]);
  });

  it('does not mint or persist a session for unauthenticated read-only GETs', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    for (let index = 0; index < 5; index += 1) {
      const response = await app.request('/api/orgs', {}, env);
      expect(response.status).toBe(200);
    }
    expect(kv.writes).toBe(0);
  });

  it('keeps the KV expirationTtl at or above the 60 second floor near session expiry', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);
    const session = await startSession(env);
    // Materialize the lazy bootstrap session so the record can be poked.
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    const record = [...kv.store.values()].map((raw) => JSON.parse(raw) as { expiresAt?: number; mode?: string })[0]!;
    record.expiresAt = Date.now() + 30_000;
    record.mode = 'live';
    kv.store.set(`session:${JSON.parse([...kv.store.values()][0]!).id}`, JSON.stringify(record));

    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);

    const ttls = kv.putOptions.map((options) => options?.expirationTtl).filter((ttl) => ttl !== undefined);
    expect(ttls.length).toBeGreaterThan(0);
    expect(Math.min(...ttls)).toBeGreaterThanOrEqual(60);
  });

  it('returns TRANSFORM_NOT_FOUND for prototype-member demo transform ids', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const response = await app.request(`/api/orgs/demo-uat/data-transforms/${id}`, {
        headers: session.headers,
      }, env);
      expect(response.status, id).toBe(404);
      expect(await response.clone().json(), id).toMatchObject({ error: { code: 'TRANSFORM_NOT_FOUND' } });
    }
  });

  it('reports BRIDGE_BUSY when queueing new work over a claimed-but-cancelled task', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', { operation: 'cli.status' }, session.headers, env);
    // Bridge claims the task, then the browser cancels it mid-execution.
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    await postJson<{ cancelled: boolean }>('/api/relay/cancel', { requestId: created.id }, session.headers, env);

    const response = await app.request('/api/relay/requests', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'org.list' }),
    }, env);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'BRIDGE_BUSY' } });
  });

  it('bounds bridge-supplied CLI and compatibility data before storing the pairing', async () => {
    const kv = new FakeKV();
    const env = makeTestEnv(kv);
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const supported = Array.from({ length: 500 }, (_, index) => `v${index}.0`);
    await postJson('/api/relay/pair', {
      code: pairing.code,
      cli: {
        installed: true,
        version: 'x'.repeat(500),
        error: `access_token=supersecretvalue ${'y'.repeat(5_000)}`,
      },
      compatibility: {
        selection: { mode: 'latest' },
        used: '67.0',
        latest: '67.0',
        recommended: '67.0',
        supported,
        verifiedAt: null,
        probeStatus: 'available',
      },
    }, {}, env);

    const stored = [...kv.store.values()]
      .map((raw) => JSON.parse(raw) as { relay?: { cli?: { version?: string; error?: string }; compatibility?: { supported?: string[] } } })
      .find((record) => record.relay?.compatibility);
    expect(stored?.relay?.cli?.version?.length).toBeLessThanOrEqual(64);
    expect(stored?.relay?.cli?.error?.length).toBeLessThanOrEqual(600);
    expect(stored?.relay?.cli?.error).not.toContain('supersecretvalue');
    expect(stored?.relay?.compatibility?.supported).toHaveLength(128);
  });

  it('revokes a token paired concurrently while an unpair is in flight', async () => {
    const kv = new FakeKV();
    const revoked = new Set<string>();
    const tokenA = 'a'.repeat(43);
    const tokenB = 'b'.repeat(43);
    const env = makeTestEnv(kv, stubRelayDo(async (request) => {
      const path = new URL(request.url).pathname;
      const body = await request.clone().json() as { agentToken?: string };
      if (path === '/unpair') {
        revoked.add(body.agentToken ?? '');
        // A second tab completes pairing with token B while A's revocation
        // is still in flight: the KV session now points at B.
        for (const [key, raw] of kv.store) {
          if (!key.startsWith('session:')) continue;
          const record = JSON.parse(raw) as { relay: { agentToken: string } };
          record.relay.agentToken = tokenB;
          kv.store.set(key, JSON.stringify(record));
        }
        return new Response(JSON.stringify({ paired: false }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/poll') {
        if (revoked.has(body.agentToken ?? '')) return relayError('INVALID_AGENT_TOKEN', 'revoked', 401);
        return new Response(JSON.stringify({ status: 'ok', tasks: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const session = await startSession(env);
    // Materialize the lazy bootstrap session so the record can be poked.
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);
    const cookieSessionId = session.cookie.split('=')[1]!;
    const record = JSON.parse(kv.store.get(`session:${cookieSessionId}`)!) as { relay: { agentToken: string | null } };
    record.relay.agentToken = tokenA;
    kv.store.set(`session:${cookieSessionId}`, JSON.stringify(record));

    await postJson('/api/relay/unpair', {}, session.headers, env);

    const poll = await app.request('/api/relay/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentToken: tokenB, cli }),
    }, env);
    expect(poll.status).toBe(401);
    expect(revoked.has(tokenB)).toBe(true);
  });

  it('keeps a hung relay probe from hanging health checks', async () => {
    let protocolCalls = 0;
    const env = makeTestEnv(new FakeKV(), stubRelayDo(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/protocol') {
        protocolCalls += 1;
        return new Promise<Response>((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return relayError('NOT_FOUND', 'unknown', 404);
    }));

    const health = await Promise.race([
      (async () => (await (await app.request('/api/health', {}, env)).json()) as { relay?: { state?: string } })(),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('health hung')), 4_000)),
    ]);
    expect(health.relay?.state).toBe('unavailable');
    expect(protocolCalls).toBe(1);
  });

  it('rejects malformed agent tokens before materializing a Durable Object', async () => {
    const relayDo = new FakeRelayDO();
    const env = makeTestEnv(new FakeKV(), relayDo);
    for (let index = 0; index < 5; index += 1) {
      const response = await postJson('/api/relay/poll', {
        agentToken: `bogus-token-${index}-0123456789`,
        cli,
      }, {}, env).catch((error) => error) as unknown;
      expect(response).toBeDefined();
    }
    const raw = await app.request('/api/relay/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentToken: 'bogus-token-0123456789abcdef', cli }),
    }, env);
    expect(raw.status).toBe(401);
    expect(relayDo.instances.size).toBe(0);
  });

  it('requires the CSRF token for the side-effecting bridge status check', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const denied = await app.request('/api/relay/status/check', { headers: { cookie: session.cookie } }, env);
    expect(denied.status).toBe(401);

    const allowed = await app.request('/api/relay/status/check', { headers: session.headers }, env);
    expect(allowed.status).toBe(200);
  });

  it('retries bridge revocation so a transient DO failure cannot leave a zombie bridge', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson<{ agentToken: string }>('/api/relay/pair', { code: pairing.code, cli }, {}, env);

    let unpairAttempts = 0;
    env.RELAY_DO = stubRelayDo(async (request) => {
      if (new URL(request.url).pathname === '/unpair') {
        unpairAttempts += 1;
        if (unpairAttempts === 1) throw new Error('DO temporarily unavailable');
        return new Response(JSON.stringify({ paired: false }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const result = await postJson<{ paired: boolean }>('/api/relay/unpair', {}, session.headers, env);
    expect(result).toEqual({ paired: false });
    expect(unpairAttempts).toBe(2);
  });

  it('keeps a concurrent mode change when a browser queues a request', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const [created, mode] = await Promise.all([
      postJson<{ id: string }>('/api/relay/requests', { operation: 'cli.status' }, session.headers, env),
      postJson<{ mode: string }>('/api/mode', { mode: 'demo' }, session.headers, env),
    ]);

    expect(created.id).toMatch(/\S/);
    expect(mode).toEqual({ mode: 'demo' });
    const status = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect((await status.json() as { mode: string }).mode).toBe('demo');
  });

  it('rejects unsupported operations and mismatched responses without queueing work', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    const invalid = await app.request('/api/relay/requests', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'shell.exec', command: 'whoami' }),
    }, env);
    expect(invalid.status).toBe(400);

    const mismatch = await postJson<{ ok?: boolean }>('/api/relay/respond', {
      agentToken: paired.agentToken,
      response: { id: 'not-a-request', ok: true, result: null },
    }, {}, env);
    expect(mismatch.ok).toBeUndefined();

    const status = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect((await status.json() as { paired: boolean }).paired).toBe(true);
  });

  it('accepts the deferred-family operations and the optional opt-out field', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'inventory.start',
      alias: 'prod-org',
      families: ['segments', 'activations', 'activation-targets', 'identity-resolutions', 'data-graphs', 'data-actions', 'data-action-targets'],
      includeOptionalFamilies: false,
    }, session.headers, env);
    expect(created.id).toBeTruthy();

    const polled = await postJson<{ tasks: Array<{ operation: Record<string, unknown> }> }>('/api/relay/poll', {
      agentToken: paired.agentToken,
      cli,
    }, {}, env);
    expect(polled.tasks[0]?.operation).toMatchObject({
      operation: 'inventory.start',
      includeOptionalFamilies: false,
    });
  });

  it('rejects an oversized bridge result before it is retained', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const response = await app.request('/api/relay/respond', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agentToken: paired.agentToken,
        response: { id: created.id, ok: true, result: 'x'.repeat(5 * 1024 * 1024) },
      }),
    }, env);
    expect(response.status).toBe(413);
    expect((await response.json() as { error: { code: string } }).error.code).toBe('RESPONSE_TOO_LARGE');

    const failed = await app.request(`/api/relay/requests/${created.id}`, { headers: session.headers }, env);
    expect(await failed.json()).toMatchObject({
      id: created.id,
      status: 'failed',
      error: { code: 'RESPONSE_TOO_LARGE', message: 'The result is too large to relay in one response.' },
    });
  });

  it('delivers an oversized inventory in consecutive chunks instead of failing', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const provenance = {
      orgId: '00D',
      orgAlias: 'test',
      sourceEndpoint: '/ssot/dlos',
      apiVersion: '67.0',
      retrievedAt: '2026-01-01T00:00:00.000Z',
      confidence: 'source',
    };
    const result = {
      sessionId: 'session-1',
      snapshot: {
        org: {
          alias: 'test',
          username: null,
          orgId: '00D',
          instanceUrl: null,
          loginUrl: null,
          environment: 'unknown',
          connectedStatus: null,
          isDefault: true,
          isDevHub: false,
          source: 'salesforce-cli',
        },
        apiVersion: '67.0',
        generatedAt: '2026-01-01T00:00:00.000Z',
        mode: 'live',
        capabilities: [],
        dataSpaces: [],
        dlos: Array.from({ length: 60 }, (_, index) => ({
          apiName: `DLO_${index}__dll`,
          label: 'x'.repeat(120_000),
          fields: [],
          provenance,
        })),
        dmos: [],
        mappings: [],
        dataStreams: [],
        dataTransforms: [],
        relationships: [],
        warnings: [],
        progress: {
          sessionId: 'session-1',
          generation: 'generation-1',
          state: 'complete',
          loaded: 60,
          total: 60,
          families: [{
            family: 'dlos',
            status: 'complete',
            loaded: 60,
            total: 60,
            pagesFetched: 6,
            hasMore: false,
            error: null,
            errorStatus: null,
          }],
          message: 'All discovered metadata is loaded.',
        },
      },
    };
    const responded = await app.request('/api/relay/respond', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentToken: paired.agentToken, response: { id: created.id, ok: true, result } }),
    }, env);
    expect(responded.status).toBe(200);

    // A bridge status read must not consume the browser's queued chunks.
    await app.request('/api/relay/status', { headers: session.headers }, env);

    type RelayRead = {
      status: string;
      chunked?: boolean;
      hasMore?: boolean;
      chunkIndex?: number;
      result?: { snapshot?: { dlos: unknown[] } };
    };
    const readChunk = async (ack?: number) => {
      const query = ack === undefined ? '' : `?ack=${ack}`;
      const response = await app.request(`/api/relay/requests/${created.id}${query}`, { headers: session.headers }, env);
      return response.json() as Promise<RelayRead>;
    };
    const first = await readChunk();
    const redelivered = await readChunk();
    // An unacknowledged poll re-delivers the same chunk instead of skipping it.
    expect(redelivered.result?.snapshot?.dlos).toEqual(first.result?.snapshot?.dlos);

    let last: RelayRead | undefined = first;
    let delivered = first.result?.snapshot?.dlos.length ?? 0;
    let ack = first.chunkIndex;
    // Five rows per chunk means this 60-row snapshot needs twelve deliveries.
    for (let poll = 0; poll < 24; poll += 1) {
      last = await readChunk(ack);
      if (last.chunkIndex !== undefined) ack = last.chunkIndex;
      // The ack response repeats the final chunk; it was already counted when
      // that chunk was delivered as a running poll.
      if (last.status === 'completed') break;
      delivered += last.result?.snapshot?.dlos.length ?? 0;
    }
    expect(last).toMatchObject({ status: 'completed', chunked: true, hasMore: false });
    expect(delivered).toBe(60);
  });

  it('delivers a single oversized row instead of terminalizing the request', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const provenance = {
      orgId: '00D',
      orgAlias: 'test',
      sourceEndpoint: '/ssot/dmos',
      apiVersion: '67.0',
      retrievedAt: '2026-01-01T00:00:00.000Z',
      confidence: 'source',
    };
    const result = {
      sessionId: 'session-1',
      snapshot: {
        org: {
          alias: 'test',
          username: null,
          orgId: '00D',
          instanceUrl: null,
          loginUrl: null,
          environment: 'unknown',
          connectedStatus: null,
          isDefault: true,
          isDevHub: false,
          source: 'salesforce-cli',
        },
        apiVersion: '67.0',
        generatedAt: '2026-01-01T00:00:00.000Z',
        mode: 'live',
        capabilities: [],
        dataSpaces: [],
        dlos: [],
        dmos: [{
          apiName: 'Huge_DMO__dlm',
          label: 'x'.repeat(6 * 1024 * 1024),
          fields: [],
          provenance,
        }],
        mappings: [],
        dataStreams: [],
        dataTransforms: [],
        relationships: [],
        warnings: [],
        progress: {
          sessionId: 'session-1',
          generation: 'generation-1',
          state: 'complete',
          loaded: 1,
          total: 1,
          families: [],
          message: 'All discovered metadata is loaded.',
        },
      },
    };
    const responded = await app.request('/api/relay/respond', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentToken: paired.agentToken, response: { id: created.id, ok: true, result } }),
    }, env);
    expect(responded.status).toBe(200);

    const first = await app.request(`/api/relay/requests/${created.id}`, { headers: session.headers }, env);
    expect(await first.json()).toMatchObject({
      status: 'running',
      result: { snapshot: { dmos: [{ apiName: 'Huge_DMO__dlm' }] } },
    });
    const acked = await app.request(`/api/relay/requests/${created.id}?ack=0`, { headers: session.headers }, env);
    expect(await acked.json()).toMatchObject({
      status: 'completed',
      result: { snapshot: { dmos: [{ apiName: 'Huge_DMO__dlm' }] } },
    });
  });

  it('reports cancellation instead of delivering later chunks', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    const provenance = {
      orgId: '00D',
      orgAlias: 'test',
      sourceEndpoint: '/ssot/dlos',
      apiVersion: '67.0',
      retrievedAt: '2026-01-01T00:00:00.000Z',
      confidence: 'source',
    };
    const result = {
      snapshot: {
        capabilities: [],
        dataSpaces: [],
        dlos: Array.from({ length: 60 }, (_, index) => ({
          apiName: `DLO_${index}__dll`,
          label: 'x'.repeat(120_000),
          fields: [],
          provenance,
        })),
        dmos: [],
        mappings: [],
        dataStreams: [],
        dataTransforms: [],
        relationships: [],
        warnings: [],
        progress: {
          sessionId: 'session-1',
          generation: 'generation-1',
          state: 'complete',
          loaded: 60,
          total: 60,
          families: [{
            family: 'dlos',
            status: 'complete',
            loaded: 60,
            total: 60,
            pagesFetched: 6,
            hasMore: false,
            error: null,
            errorStatus: null,
          }],
          message: 'All discovered metadata is loaded.',
        },
      },
    };
    const responded = await app.request('/api/relay/respond', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentToken: paired.agentToken, response: { id: created.id, ok: true, result } }),
    }, env);
    expect(responded.status).toBe(200);

    type RelayRead = { status: string; chunkIndex?: number };
    const read = async (ack?: number) => {
      const query = ack === undefined ? '' : `?ack=${ack}`;
      const response = await app.request(`/api/relay/requests/${created.id}${query}`, { headers: session.headers }, env);
      return response.json() as Promise<RelayRead>;
    };
    const first = await read();
    expect(first.chunkIndex).toBe(0);
    await postJson('/api/mode', { mode: 'demo' }, session.headers, env);

    expect(await read(first.chunkIndex)).toMatchObject({
      id: created.id,
      status: 'failed',
      error: { code: 'CANCELLED' },
    });
  });

  it('invalidates an unused pairing code when the browser unpairs', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const firstPairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson('/api/relay/unpair', {}, session.headers, env);

    const stalePair = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: firstPairing.code, version: '0.1.6', cli }),
    }, env);
    expect(stalePair.status).toBe(400);
    expect((await stalePair.json() as { error: { code: string } }).error.code).toBe('INVALID_PAIRING_CODE');

    const secondPairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: secondPairing.code,
      version: '0.1.6',
      cli,
    }, {}, env);
    expect(paired.agentToken).toMatch(/\S/);
  });

  it('recovers a session whose bridge pairing predates the Durable Object', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const firstPairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: firstPairing.code,
      cli,
    }, {}, env);

    // Simulate deploying the DO-backed relay over an older paired session.
    env.RELAY_DO = new FakeRelayDO();

    const freshPairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    expect(freshPairing.code).toMatch(/\S/);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: freshPairing.code,
      cli,
    }, {}, env);
    expect(paired.agentToken).toMatch(/\S/);
  });

  it('gives a status poll enough time for a slow CLI org refresh', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    let queued: { createdAt: number; expiresAt: number } | null = null;
    env.RELAY_DO = stubRelayDo(async (request) => {
      queued = await request.json() as { createdAt: number; expiresAt: number };
      return new Response(JSON.stringify({ id: 'req-status', status: 'pending' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await postJson('/api/relay/requests', {
      operation: 'inventory.status',
      alias: 'prod-org',
      sessionId: 'session-1',
    }, session.headers, env);

    expect(queued).not.toBeNull();
    expect(queued!.expiresAt - queued!.createdAt).toBe(RELAY_OPERATION_TIMEOUT_MS['inventory.status']);
    expect(RELAY_OPERATION_TIMEOUT_MS['inventory.status']).toBeGreaterThanOrEqual(120_000);
  });

  it('uses the shared transform-id validator for relayed requests', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const invalid = await app.request('/api/relay/requests', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'transform.get', alias: 'demo-uat', id: 'a..b' }),
    }, env);
    expect(invalid.status).toBe(400);

    const badVersion = await app.request('/api/relay/requests', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'transform.get', alias: 'demo-uat', id: 'Team~Transform', apiVersion: '../68.0' }),
    }, env);
    expect(badVersion.status).toBe(400);

    const valid = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'transform.get',
      alias: 'demo-uat',
      id: 'Team~Transform',
      apiVersion: '68.0',
    }, session.headers, env);
    expect(valid.id).toMatch(/\S/);
  });

  it('offers pairing repair when a bridge never checks in', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now + 121_000);
    try {
      const status = await app.request('/api/relay/status', { headers: session.headers }, env);
      expect(await status.json()).toMatchObject({ paired: true, relay: 'stale', canRepairPairing: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits since the last check-in before offering repair for a stale bridge', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now + 61_000);
      const stale = await app.request('/api/relay/status', { headers: session.headers }, env);
      expect(await stale.json()).toMatchObject({ paired: true, relay: 'stale', canRepairPairing: false });

      vi.setSystemTime(now + 121_000);
      const repairable = await app.request('/api/relay/status', { headers: session.headers }, env);
      expect(await repairable.json()).toMatchObject({ paired: true, relay: 'stale', canRepairPairing: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows working instead of stale while a claimed task runs', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'org.connect',
      alias: 'prod-org',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now + 61_000);
    try {
      const status = await app.request('/api/relay/status', { headers: session.headers }, env);
      expect(await status.json()).toMatchObject({ paired: true, relay: 'working', working: true });

      // The same operation can still be re-queued: busy state wins over stale.
      const again = await postJson<{ id: string }>('/api/relay/requests', {
        operation: 'org.connect',
        alias: 'prod-org',
      }, session.headers, env);
      expect(again.id).toBe(created.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports working on an explicit check while a task runs', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'org.connect',
      alias: 'prod-org',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli, version: '0.2.0' }, {}, env);

    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now + 61_000);
    try {
      const check = await app.request('/api/relay/status/check', { headers: session.headers }, env);
      expect(await check.json()).toMatchObject({
        paired: true,
        relay: 'working',
        working: true,
        agentVersion: '0.2.0',
        cli,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes a held bridge poll during an explicit check', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    const relayDo = env.RELAY_DO;
    let pollReceived = false;
    env.RELAY_DO = {
      idFromString: (id) => relayDo.idFromString(id),
      idFromName: (name) => relayDo.idFromName(name),
      get: (id) => {
        const stub = relayDo.get(id);
        return {
          fetch: (request) => {
            if (new URL(request.url).pathname === '/poll') pollReceived = true;
            return stub.fetch(request);
          },
        };
      },
    };

    let pollSettled = false;
    const heldPoll = postJson('/api/relay/poll', { agentToken: paired.agentToken, cli, wait: true }, {}, env)
      .then((result) => {
        pollSettled = true;
        return result;
      });
    await vi.waitFor(() => expect(pollReceived).toBe(true), { timeout: 5_000 });

    const checkPromise = app.request('/api/relay/status/check', { headers: session.headers }, env);
    await vi.waitFor(() => expect(pollSettled).toBe(true), { timeout: 5_000 });

    // The woken bridge re-polls immediately; that fresh traffic is the proof.
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli, version: '0.2.2' }, {}, env);
    const check = await checkPromise;
    expect(await check.json()).toMatchObject({
      paired: true,
      relay: 'connected',
      agentVersion: '0.2.2',
    });
    await heldPoll;
  });

  it('reports a recently seen bridge as offline when it misses an explicit check', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli, version: '0.2.2' }, {}, env);

    const check = await app.request('/api/relay/status/check', { headers: session.headers }, env);
    expect(await check.json()).toMatchObject({
      paired: true,
      relay: 'stale',
      working: false,
      agentVersion: '0.2.2',
      canRepairPairing: false,
    });

    // The passive snapshot still has a recent heartbeat; only a real check
    // proves the bridge is gone, so re-pairing is not pushed prematurely.
    const passive = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect(await passive.json()).toMatchObject({ paired: true, relay: 'connected' });
  });

  it('passes a longer explicit probe timeout to the relay', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson('/api/relay/pair', { code: pairing.code, cli }, {}, env);

    const bodies: Array<Record<string, unknown>> = [];
    env.RELAY_DO = stubRelayDo(async (request) => {
      const body = await request.json() as Record<string, unknown>;
      bodies.push(body);
      return new Response(JSON.stringify({
        paired: true,
        lastSeenAt: new Date(Date.now() - 3 * 60_000).toISOString(),
        agentVersion: '0.2.2',
        cli,
        working: false,
        alive: false,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const check = await app.request(
      `/api/relay/status/check?timeoutMs=${BRIDGE_PROBE_MAX_TIMEOUT_MS}`,
      { headers: session.headers },
      env,
    );

    expect(check.status).toBe(200);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ timeoutMs: BRIDGE_PROBE_MAX_TIMEOUT_MS });
  });

  it('stops an orphaned bridge when the shared session deadline passes', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);

    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now + 31 * 24 * 60 * 60 * 1000);
    try {
      const poll = await app.request('/api/relay/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentToken: paired.agentToken, cli }),
      }, env);
      expect(poll.status).toBe(401);
      expect((await poll.json() as { error: { code: string } }).error.code).toBe('INVALID_AGENT_TOKEN');

      const status = await app.request('/api/relay/status', { headers: session.headers }, env);
      expect(await status.json()).toMatchObject({ paired: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a passive relay error retryable instead of offering a pairing reset', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson('/api/relay/pair', { code: pairing.code, cli }, {}, env);

    const workingRelay = env.RELAY_DO;
    env.RELAY_DO = stubRelayDo(async () => relayError('RELAY_UNAVAILABLE', 'Relay restarting.', 503));

    const status = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect(await status.json()).toMatchObject({
      paired: true,
      relay: 'unavailable',
      working: false,
      canRepairPairing: false,
    });

    // While the relay is unreachable the pairing endpoint must refuse
    // (retryable) instead of resetting a live pairing the DO may still
    // honor once it recovers.
    const refused = await app.request('/api/relay/pairing', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(refused.status).toBe(502);

    // Once the relay is reachable again the pairing is intact: a fresh
    // code is refused as already paired, and unpair+re-pair still works.
    env.RELAY_DO = workingRelay;
    const stillPaired = await app.request('/api/relay/pairing', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(stillPaired.status).toBe(409);
    await postJson('/api/relay/unpair', {}, session.headers, env);
    const fresh = await postJson<{ code: string; installCommand: string }>(
      '/api/relay/pairing', {}, session.headers, env,
    );
    expect(fresh.code).toMatch(/\S/);
    const repaired = await postJson<{ agentToken: string }>('/api/relay/pair', { code: fresh.code, cli }, {}, env);
    expect(repaired.agentToken).toMatch(/\S/);
  });

  it('reports an explicit relay reset without letting a status read rewrite the session', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson('/api/relay/pair', { code: pairing.code, cli }, {}, env);
    const sessionId = session.cookie.replace('dcat_session=', '');
    const storedBefore = await env.DCAT_SESSIONS.get(`session:${sessionId}`, 'text');

    env.RELAY_DO = stubRelayDo(async () => new Response(JSON.stringify({ paired: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const status = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect(await status.json()).toMatchObject({ paired: false, relay: 'waiting' });
    expect(await env.DCAT_SESSIONS.get(`session:${sessionId}`, 'text')).toBe(storedBefore);

    const again = await app.request('/api/relay/status/check', { headers: session.headers }, env);
    expect(await again.json()).toMatchObject({ paired: false, relay: 'waiting' });
  });

  it('reports a reset pairing distinctly instead of telling the user to set up a bridge', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson('/api/relay/pair', { code: pairing.code, cli }, {}, env);

    env.RELAY_DO = stubRelayDo(async () => relayError(
      'INVALID_AGENT_TOKEN',
      'The bridge pairing is no longer active.',
      401,
    ));

    const queued = await app.request('/api/relay/requests', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'org.list' }),
    }, env);
    expect(queued.status).toBe(409);
    expect((await queued.json() as { error: { code: string } }).error.code).toBe('BRIDGE_PAIRING_RESET');

    const polled = await app.request('/api/relay/requests/request-1234', { headers: session.headers }, env);
    expect(polled.status).toBe(409);
    expect((await polled.json() as { error: { code: string } }).error.code).toBe('BRIDGE_PAIRING_RESET');
  });

  it('reports a wiped relay DO as a pairing reset when polling a request', async () => {
    // Against the real DO core (not a stubbed 401): after the DO store is
    // wiped, /request authorization fails. Polling must surface the same
    // BRIDGE_PAIRING_RESET recovery as the sibling operations, not a
    // forwarded generic 404.
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    await postJson('/api/relay/pair', { code: pairing.code, cli }, {}, env);

    env.RELAY_DO = new FakeRelayDO();
    const polled = await app.request('/api/relay/requests/request-1234', { headers: session.headers }, env);
    expect(polled.status).toBe(409);
    expect((await polled.json() as { error: { code: string } }).error.code).toBe('BRIDGE_PAIRING_RESET');
  });

  it('invalidates the pairing code when relay initialization fails', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const base = new FakeRelayDO();
    env.RELAY_DO = {
      idFromString: (id) => base.idFromString(id),
      idFromName: (name) => base.idFromName(name),
      get: (id) => {
        const stub = base.get(id);
        return {
          fetch: async (request: Request) => new URL(request.url).pathname === '/init'
            ? relayError('RELAY_UNAVAILABLE', 'Relay unreachable.', 500)
            : stub.fetch(request),
        };
      },
    };

    const failed = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, cli }),
    }, env);
    expect(failed.status).toBe(502);
    expect((await failed.json() as { error: { code: string } }).error.code).toBe('BRIDGE_RELAY_UNAVAILABLE');

    const replay = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, cli }),
    }, env);
    expect(replay.status).toBe(400);
    const status = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect(await status.json()).toMatchObject({ paired: false });
  });

  it('cancels a queued request and exposes the flag to the bridge', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const cancelled = await postJson<{ cancelled: boolean }>('/api/relay/cancel', {
      requestId: created.id,
    }, session.headers, env);
    expect(cancelled.cancelled).toBe(true);

    const state = await app.request(`/api/relay/requests/${created.id}`, { headers: session.headers }, env);
    expect(await state.json()).toMatchObject({ status: 'failed', error: { code: 'CANCELLED' } });
    const bridgeCheck = await postJson<{ cancelled: boolean }>('/api/relay/cancelled', {
      agentToken: paired.agentToken,
      requestId: created.id,
    }, {}, env);
    expect(bridgeCheck.cancelled).toBe(true);
  });

  it('frees a cancelled request that the bridge has not claimed yet', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);

    const cancelled = await postJson<{ cancelled: boolean }>('/api/relay/cancel', {
      requestId: created.id,
    }, session.headers, env);
    expect(cancelled.cancelled).toBe(true);

    const next = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'org.list',
    }, session.headers, env);
    expect(next.id).not.toBe(created.id);

    const poll = await postJson<{ tasks: Array<{ id: string }> }>('/api/relay/poll', {
      agentToken: paired.agentToken,
      cli,
    }, {}, env);
    expect(poll.tasks.map((task) => task.id)).toEqual([next.id]);
  });

  it('holds a browser status poll until the bridge responds', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    const created = await postJson<{ id: string }>('/api/relay/requests', {
      operation: 'cli.status',
    }, session.headers, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const pending = app.request(`/api/relay/requests/${created.id}?wait=1`, { headers: session.headers }, env);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await postJson('/api/relay/respond', {
      agentToken: paired.agentToken,
      response: { id: created.id, ok: true, result: cli },
    }, {}, env);

    expect(await (await pending).json()).toMatchObject({ id: created.id, status: 'completed', result: cli });
  });

  it('answers the liveness probe without KV reads and reports the relay DO protocol', async () => {
    const kv = new FakeKV();
    const env = makeEnv(kv);

    const before = Date.now();
    const response = await app.request('/api/health', {}, env);
    const after = Date.now();
    const body = await response.json() as {
      status: string;
      time: string;
      relay: { state: string; protocol: number; requiredProtocol: number };
    };

    expect(body.status).toBe('ok');
    expect(Date.parse(body.time)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(body.time)).toBeLessThanOrEqual(after);
    expect(body.relay).toEqual({
      state: 'ok',
      protocol: RELAY_DO_PROTOCOL_VERSION,
      requiredProtocol: RELAY_DO_PROTOCOL_VERSION,
    });
    expect(kv.reads).toBe(0);
    expect(kv.writes).toBe(0);
  });

  it('reports an outdated relay DO in health when the DO predates the protocol probe', async () => {
    const env = makeEnv();
    const base = new FakeRelayDO();
    env.RELAY_DO = {
      idFromString: (id) => base.idFromString(id),
      idFromName: (name) => base.idFromName(name),
      get: (id) => {
        const stub = base.get(id);
        return {
          fetch: async (request: Request) => new URL(request.url).pathname === '/protocol'
            ? relayError('NOT_FOUND', 'Unknown relay operation.', 404)
            : stub.fetch(request),
        };
      },
    };

    const response = await app.request('/api/health', {}, env);
    const body = await response.json() as { relay: { state: string } };
    expect(body.relay.state).toBe('outdated');
  });

  it('reports a relay DO that answers the probe without a protocol number as outdated', async () => {
    // A drifted deployment can answer 200 to /protocol without speaking the
    // probe contract. "ok" with a null protocol would hide that drift until
    // pairing fails generically.
    const env = makeEnv();
    env.RELAY_DO = stubRelayDo(async (request) => new URL(request.url).pathname === '/protocol'
      ? new Response(JSON.stringify({}), { headers: { 'content-type': 'application/json' } })
      : new Response('{}', { headers: { 'content-type': 'application/json' } }));

    const response = await app.request('/api/health', {}, env);
    const body = await response.json() as { relay: { state: string; protocol: number | null } };
    expect(body.relay.state).toBe('outdated');
    expect(body.relay.protocol).toBeNull();
  });

  it('fails pairing with BRIDGE_RELAY_OUTDATED (and keeps the code) when the DO predates the pairing claim', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    // A DO deployment from before the pairing claim existed answers 404 to
    // /claim, exactly as production did when the two deployments drifted.
    const outdated = new FakeRelayDO();
    env.RELAY_DO = {
      idFromString: (id) => outdated.idFromString(id),
      idFromName: (name) => outdated.idFromName(name),
      get: (id) => {
        const stub = outdated.get(id);
        return {
          fetch: async (request: Request) => new URL(request.url).pathname === '/claim'
            ? relayError('NOT_FOUND', 'Unknown relay operation.', 404)
            : stub.fetch(request),
        };
      },
    };

    const failed = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, cli }),
    }, env);
    expect(failed.status).toBe(502);
    const failedBody = await failed.json() as { error: { code: string; message: string } };
    expect(failedBody.error.code).toBe('BRIDGE_RELAY_OUTDATED');
    expect(failedBody.error.message).toMatch(/redeployed by the site maintainer/);

    // The code was not consumed: once the relay Worker is redeployed (here,
    // the current DO class), the same setup command pairs successfully.
    env.RELAY_DO = new FakeRelayDO();
    const paired = await app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, cli }),
    }, env);
    expect(paired.status).toBe(200);
    expect(((await paired.json()) as { agentToken: string }).agentToken).toMatch(/\S/);
  });

  it('mints exactly one agent token when a second redemption is delayed past the first', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const base = new FakeRelayDO();
    let claimCalls = 0;
    env.RELAY_DO = {
      idFromString: (id) => base.idFromString(id),
      idFromName: (name) => base.idFromName(name),
      get: (id) => {
        const stub = base.get(id);
        return {
          fetch: async (request: Request) => {
            if (new URL(request.url).pathname === '/claim') {
              claimCalls += 1;
              if (claimCalls === 2) await new Promise((resolve) => { setTimeout(resolve, 900); });
            }
            return stub.fetch(request);
          },
        };
      },
    };
    const attempt = () => app.request('/api/relay/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, cli }),
    }, env);
    const [first, second] = await Promise.all([attempt(), attempt()]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 400]);
  });

  it('reports relay unavailable instead of resetting a live pairing on a transient DO failure', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const base = env.RELAY_DO!;
    env.RELAY_DO = {
      idFromString: (id) => base.idFromString(id),
      idFromName: (name) => base.idFromName(name),
      get: (id) => {
        const stub = base.get(id);
        return {
          fetch: async (request: Request) => {
            if (new URL(request.url).pathname === '/state') throw new Error('DO temporarily unreachable');
            return stub.fetch(request);
          },
        };
      },
    };
    const refused = await app.request('/api/relay/pairing', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(refused.status).toBe(502);

    // The pairing survived the blip: the same token still polls fine.
    env.RELAY_DO = base;
    const poll = await postJson<{ status: string }>('/api/relay/poll', {
      agentToken: paired.agentToken,
      cli,
    }, {}, env);
    expect(poll.status).toBe('ok');
    const status = await (await app.request('/api/relay/status', { headers: session.headers }, env)).json() as { paired: boolean };
    expect(status.paired).toBe(true);
  });

  it('revokes a pairing that lands while unpair is in flight', async () => {
    const kv = new TokenFlipOnPairingDeleteKV();
    const agentToken = 'c'.repeat(43);
    kv.flippedToken = agentToken;
    const env = makeTestEnv(kv, stubRelayDo(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/unpair') return new Response(JSON.stringify({ paired: false }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const session = await startSession(env);
    await postJson('/api/relay/pairing', {}, session.headers, env);

    // During unpair's pairing-key delete, a concurrent pairing lands and
    // saves agentToken. Unpair must revoke it instead of overwriting the
    // session record and orphaning the token.
    const revoked: string[] = [];
    const baseEnv = env.RELAY_DO!;
    env.RELAY_DO = {
      idFromString: (id) => baseEnv.idFromString(id),
      idFromName: (name) => baseEnv.idFromName(name),
      get: (id) => {
        const stub = baseEnv.get(id);
        return {
          fetch: async (request: Request) => {
            if (new URL(request.url).pathname === '/unpair') {
              const body = await request.clone().json() as { agentToken?: string };
              revoked.push(body.agentToken ?? '');
            }
            return stub.fetch(request);
          },
        };
      },
    };
    const unpairResponse = await app.request('/api/relay/unpair', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(unpairResponse.status).toBe(200);
    expect(revoked).toContain(agentToken);
  });

  it('bounds every compatibility string at ingestion', async () => {
    const bounded = boundCompatibility({
      selection: { mode: 'specific', version: '65.0' },
      used: `bearer ${'x'.repeat(5000)}`,
      latest: 'y'.repeat(5000),
      recommended: '67.0',
      supported: Array.from({ length: 500 }, () => 'z'.repeat(200)),
      verifiedAt: `access_token=${'s'.repeat(200)}`,
      probeStatus: 'available',
    });
    expect(bounded.used!.length).toBeLessThanOrEqual(64);
    expect(bounded.latest!.length).toBeLessThanOrEqual(64);
    expect(bounded.verifiedAt!.length).toBeLessThanOrEqual(64);
    expect(bounded.verifiedAt).not.toContain('ssss');
    expect(bounded.supported).toHaveLength(128);
    expect(bounded.supported.every((version) => version.length <= 64)).toBe(true);
  });

  it('surfaces npm update availability on relay status', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      version: '0.1.4',
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);
    stubNpmVersion('0.2.0');

    const response = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect(await response.json()).toMatchObject({
      paired: true,
      agentVersion: '0.1.4',
      latestVersion: '0.2.0',
      updateAvailable: true,
      selfUpdateSupported: true,
    });
  });

  it('reports a stopped bridge on an explicit check after the heartbeat expires', async () => {
    const env = makeEnv();
    const session = await startSession(env);
    const pairing = await postJson<{ code: string }>('/api/relay/pairing', {}, session.headers, env);
    const paired = await postJson<{ agentToken: string }>('/api/relay/pair', {
      code: pairing.code,
      cli,
    }, {}, env);
    await postJson('/api/relay/poll', { agentToken: paired.agentToken, cli }, {}, env);

    const before = await app.request('/api/relay/status', { headers: session.headers }, env);
    expect((await before.json() as { relay: string }).relay).toBe('connected');

    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now + 61_000);
    try {
      const checked = await app.request('/api/relay/status/check', { headers: session.headers }, env);
      expect(await checked.json()).toMatchObject({
        paired: true,
        relay: 'stale',
        updateAvailable: false,
      });

      // A failed check must not rewrite the heartbeat; ordinary status stays
      // consistent with what the explicit check reported.
      const after = await app.request('/api/relay/status', { headers: session.headers }, env);
      expect((await after.json() as { relay: string }).relay).toBe('stale');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('bridge npm update status', () => {
  it('does not advertise an update for an offline bridge', async () => {
    const fetchMock = stubNpmVersion('0.2.0');
    const session = pairedSession('0.1.4');
    session.relay.lastSeenAt = Date.now() - 61_000;

    const status = await getBridgeUpdateStatus(session, 'https://dcat.example');

    expect(status.relay).toBe('stale');
    expect(status).toMatchObject({
      latestVersion: null,
      updateAvailable: false,
      selfUpdateSupported: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports no update when the paired agent matches npm latest', async () => {
    const fetchMock = stubNpmVersion('0.1.4');

    const status = await getBridgeUpdateStatus(pairedSession('0.1.4'), 'https://dcat.example');

    expect(status).toMatchObject({
      paired: true,
      agentVersion: '0.1.4',
      latestVersion: '0.1.4',
      updateAvailable: false,
      selfUpdateSupported: true,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe(npmLatestUrl);
  });

  it('reports a newer npm release and reuses the one-hour cache', async () => {
    const fetchMock = stubNpmVersion('0.2.0');
    const session = pairedSession('0.1.4');

    const first = await getBridgeUpdateStatus(session, 'https://dcat.example');
    const second = await getBridgeUpdateStatus(session, 'https://dcat.example');

    expect(first).toMatchObject({
      latestVersion: '0.2.0',
      updateAvailable: true,
      selfUpdateSupported: true,
    });
    expect(second.updateAvailable).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('caches a failed registry check instead of refetching on every status', async () => {
    const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const session = pairedSession('0.1.4');

    const first = await getBridgeUpdateStatus(session, 'https://dcat.example');
    const second = await getBridgeUpdateStatus(session, 'https://dcat.example');

    expect(first.latestVersion).toBeNull();
    expect(second.latestVersion).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('bounds a hung registry check with a timeout instead of wedging the isolate', async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    vi.stubGlobal('fetch', fetchMock);
    const session = pairedSession('0.1.4');

    const status = await getBridgeUpdateStatus(session, 'https://dcat.example');

    expect(status.latestVersion).toBeNull();
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  }, 15_000);

  it('shares one in-flight registry check across concurrent status requests', async () => {
    let releaseFetch!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      releaseFetch = resolve;
    }));
    vi.stubGlobal('fetch', fetchMock);
    const session = pairedSession('0.1.4');

    const first = getBridgeUpdateStatus(session, 'https://dcat.example');
    const second = getBridgeUpdateStatus(session, 'https://dcat.example');

    expect(fetchMock).toHaveBeenCalledOnce();
    releaseFetch(new Response(JSON.stringify({ version: '0.2.0' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ latestVersion: '0.2.0', updateAvailable: true }),
      expect.objectContaining({ latestVersion: '0.2.0', updateAvailable: true }),
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('compares numeric version components instead of strings', async () => {
    stubNpmVersion('0.1.10');

    await expect(getBridgeUpdateStatus(pairedSession('0.1.4'), 'https://dcat.example'))
      .resolves.toMatchObject({ updateAvailable: true });
  });

  it('marks published bridges below the self-update minimum as manual-only', async () => {
    stubNpmVersion('0.2.0');

    await expect(getBridgeUpdateStatus(pairedSession('0.1.3'), 'https://dcat.example'))
      .resolves.toMatchObject({
        agentVersion: '0.1.3',
        updateAvailable: true,
        selfUpdateSupported: false,
      });
  });

  it('does not check npm until a bridge reports its version', async () => {
    const fetchMock = stubNpmVersion('0.2.0');

    await expect(getBridgeUpdateStatus(createSession('live'), 'https://dcat.example'))
      .resolves.toMatchObject({
        paired: false,
        agentVersion: null,
        latestVersion: null,
        updateAvailable: false,
        selfUpdateSupported: false,
      });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('offers an update when the bridge runs a prerelease of the latest release', async () => {
    stubNpmVersion('0.5.0');

    await expect(getBridgeUpdateStatus(pairedSession('0.5.0-beta.1'), 'https://dcat.example'))
      .resolves.toMatchObject({ updateAvailable: true });
    await expect(getBridgeUpdateStatus(pairedSession('0.5.0'), 'https://dcat.example'))
      .resolves.toMatchObject({ updateAvailable: false });
  });

  it('parses v-prefixed bridge versions', async () => {
    stubNpmVersion('0.5.0');

    await expect(getBridgeUpdateStatus(pairedSession('v0.4.9'), 'https://dcat.example'))
      .resolves.toMatchObject({ updateAvailable: true, selfUpdateSupported: true });
  });

  it('keeps the update unavailable when the registry check fails', async () => {
    stubNpmVersion('0.2.0', 503);

    await expect(getBridgeUpdateStatus(pairedSession('0.1.4'), 'https://dcat.example'))
      .resolves.toMatchObject({
        latestVersion: null,
        updateAvailable: false,
        selfUpdateSupported: true,
      });
  });
});

describe('relay probe with a claimed request', () => {
  function postToRelay(core: RelayDurableObjectCore, path: string, body: unknown): Promise<Response> {
    return core.fetch(new Request(`https://relay${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
  }

  it('reports a request claimed during the probe as alive and working', async () => {
    const sql = new FakeSqlStorage();
    const core = new RelayDurableObjectCore(sql);
    const agentToken = 'agent-token-1234567890';
    const sessionId = 'session-1';
    const now = Date.now();
    await postToRelay(core, '/init', { agentToken, sessionId, pairedAt: now, cli, agentVersion: '0.2.2' });
    await postToRelay(core, '/queue', {
      agentToken,
      sessionId,
      operation: { operation: 'org.list' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 60_000,
    });

    const probePromise = postToRelay(core, '/probe', { agentToken, sessionId, timeoutMs: 400 });
    // A held long poll claims the queued request after it wakes, without a
    // second poll, so the probe sees no new activity sequence.
    await new Promise((resolve) => setTimeout(resolve, 150));
    sql.exec('UPDATE current_request SET claimed_at = ? WHERE slot = 1', now);

    expect(await (await probePromise).json()).toMatchObject({ alive: true, working: true });
  });
});

describe('relay chunked delivery retries', () => {
  function postToRelay(core: RelayDurableObjectCore, path: string, body: unknown): Promise<Response> {
    return core.fetch(new Request(`https://relay${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
  }

  it('does not reset chunk delivery when the bridge retries its respond', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const agentToken = 'agent-token-1234567890';
    const sessionId = 'session-1';
    const now = Date.now();
    await postToRelay(core, '/init', { agentToken, sessionId, pairedAt: now, cli });
    await postToRelay(core, '/queue', {
      agentToken,
      sessionId,
      operation: { operation: 'org.list' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    const polled = await (await postToRelay(core, '/poll', { agentToken, cli, wait: false })).json() as {
      tasks: Array<{ id: string }>;
    };
    expect(polled.tasks).toHaveLength(1);

    const row = demoInventory.dlos[0]!;
    const snapshot = {
      ...structuredClone(demoInventory),
      dlos: Array.from({ length: 9_000 }, (_, index) => ({ ...structuredClone(row), apiName: `Bulk_${index}__dll` })),
    };
    const responseBody = { agentToken, response: { id: 'request-1', ok: true, result: { snapshot } } };
    const respondResponse = await postToRelay(core, '/respond', responseBody);
    expect(respondResponse.status).toBe(200);

    const readState = async (ack?: number) => (await (await postToRelay(core, '/request', {
      agentToken, sessionId, id: 'request-1', wait: false, ...(ack === undefined ? {} : { ack }),
    })).json()) as { status: string; chunked?: boolean; chunkIndex?: number; hasMore?: boolean };
    const first = await readState();
    expect(first).toMatchObject({ status: 'running', chunked: true, chunkIndex: 0 });
    const second = await readState(0);
    expect(second.chunkIndex).toBe(1);

    // The bridge retries respond delivery; the retry must not restart the
    // chunk stream the browser is already acknowledging through.
    await postToRelay(core, '/respond', responseBody);
    const continued = await readState(1);
    expect(continued.chunkIndex).toBeGreaterThan(1);

    let state = continued;
    for (let step = 0; step < 300 && state.status !== 'completed'; step += 1) {
      state = await readState(state.chunkIndex);
    }
    expect(state).toMatchObject({ status: 'completed', chunked: true, hasMore: false });

    // A re-read after completion still reports the chunked completion instead
    // of presenting the last chunk as a plain complete result.
    const reread = await readState();
    expect(reread).toMatchObject({ status: 'completed', chunked: true });
    // Builds and walks a 9,000-object snapshot in chunks: about 2 s alone, far more on a busy machine running the whole suite.
  }, 90_000);

  it('wipes relay state when its alarm finds the session expired', async () => {
    const sql = new FakeSqlStorage();
    const core = new RelayDurableObjectCore(sql);
    const agentToken = 'agent-token-1234567890';
    await postToRelay(core, '/init', {
      agentToken,
      sessionId: 'session-1',
      cli,
      expiresAt: Date.now() - 1_000,
    });
    const sessionMeta = () => sql.exec('SELECT value FROM relay_meta WHERE key = ?', 'session_id').toArray();
    expect(sessionMeta()).toHaveLength(1);

    const nextAlarm = core.alarm();

    expect(nextAlarm).toBeNull();
    expect(sessionMeta()).toEqual([]);
  });
});

describe('relay slot lifecycle', () => {
  const agentToken = 'agent-token-1234567890';
  const sessionId = 'session-1';

  function postToRelay(core: RelayDurableObjectCore, path: string, body: unknown): Promise<Response> {
    return core.fetch(new Request(`https://relay${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
  }

  async function initCore(core: RelayDurableObjectCore): Promise<void> {
    await postToRelay(core, '/init', { agentToken, sessionId, pairedAt: Date.now(), cli });
  }

  async function queue(core: RelayDurableObjectCore, body: Record<string, unknown>): Promise<Response> {
    return postToRelay(core, '/queue', { agentToken, sessionId, cli, ...body });
  }

  it('frees the slot after a claimed-but-cancelled task responds', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'cli.status' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    await postToRelay(core, '/cancel', { agentToken, sessionId, requestId: 'request-1' });
    await postToRelay(core, '/respond', {
      agentToken,
      response: { id: 'request-1', ok: true, result: { installed: true, version: '2.0.0', error: null } },
    });

    const next = await queue(core, {
      operation: { operation: 'org.list' },
      requestId: 'request-2',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ id: 'request-2', status: 'pending' });
  });

  it('frees the slot after a claimed-but-cancelled task expires unanswered', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'cli.status' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 1_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    await postToRelay(core, '/cancel', { agentToken, sessionId, requestId: 'request-1' });

    const next = await queue(core, {
      operation: { operation: 'org.list' },
      requestId: 'request-2',
      now: now + 5_000,
      createdAt: now + 5_000,
      expiresAt: now + 65_000,
    });
    expect(next.status).toBe(200);
  });

  it('accepts mode.set while a long claimed task is still running', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'inventory.start', alias: 'demo-uat' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 300_000,
    });
    // The bridge claims the task and then works for over a minute without
    // polling, so its last-seen time is stale when the mode change arrives.
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    await postToRelay(core, '/cancel', { agentToken, sessionId, requestId: 'request-1' });

    const modeSet = await queue(core, {
      operation: { operation: 'mode.set', mode: 'demo' },
      requestId: 'mode-1',
      now: now + 70_000,
      createdAt: now + 70_000,
      expiresAt: now + 70_000 + 600_000,
    });
    expect(modeSet.status).toBe(200);

    const claimed = await (await postToRelay(core, '/poll', { agentToken, cli, wait: false })).json() as {
      tasks: Array<{ operation: { operation: string } }>;
    };
    expect(claimed.tasks[0]?.operation).toEqual({ operation: 'mode.set', mode: 'demo' });
  });

  it('delivers stored chunks after the original request deadline within a grace window', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'inventory.start', alias: 'demo-uat' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 30_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    const row = demoInventory.dlos[0]!;
    const snapshot = {
      ...structuredClone(demoInventory),
      dlos: Array.from({ length: 9_000 }, (_, index) => ({ ...structuredClone(row), apiName: `Bulk_${index}__dll` })),
    };
    await postToRelay(core, '/respond', {
      agentToken,
      response: { id: 'request-1', ok: true, result: { snapshot } },
    });

    // The browser acknowledges after the original queue deadline; the data
    // is already stored, so delivery should continue briefly instead of
    // expiring mid-stream.
    const state = await (await postToRelay(core, '/request', {
      agentToken,
      sessionId,
      id: 'request-1',
      wait: false,
      now: now + 45_000,
    })).json() as { status: string; chunked?: boolean };
    expect(state).toMatchObject({ status: 'running', chunked: true });
  });

  it('reports a waited-on request as cancelled when a newer request overwrites it', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'cli.status' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    const waiting = postToRelay(core, '/request', {
      agentToken, sessionId, id: 'request-1', wait: true,
    });
    // Let the waiter register, then cancel request-1 and queue over it.
    await new Promise((resolve) => setTimeout(resolve, 25));
    await postToRelay(core, '/cancel', { agentToken, sessionId, requestId: 'request-1' });
    await queue(core, {
      operation: { operation: 'org.list' },
      requestId: 'request-2',
      createdAt: now,
      expiresAt: now + 60_000,
    });

    const waited = await (await waiting).json() as { status: string; error?: { code?: string } };
    expect(waited).toMatchObject({ status: 'failed', error: { code: 'CANCELLED' } });
  });

  it('redelivers a claimed read-only task whose claim response was lost', async () => {
    const sql = new FakeSqlStorage();
    const core = new RelayDurableObjectCore(sql);
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'org.list' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 300_000,
    });
    const first = await (await postToRelay(core, '/poll', { agentToken, cli, wait: false })).json() as {
      tasks: Array<{ id: string }>;
    };
    expect(first.tasks[0]?.id).toBe('request-1');
    // The first poll response never reached the bridge; it polls again once
    // the stale-claim window has passed. Redeliver instead of wedging the
    // slot until expiry while reporting working:true.
    sql.exec('UPDATE current_request SET claimed_at = ? WHERE slot = 1', Date.now() - 31_000);
    const second = await (await postToRelay(core, '/poll', { agentToken, cli, wait: false })).json() as {
      tasks: Array<{ id: string }>;
    };
    expect(second.tasks[0]?.id).toBe('request-1');
  });

  it('never redelivers a claimed side-effecting task', async () => {
    const sql = new FakeSqlStorage();
    const core = new RelayDurableObjectCore(sql);
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'bridge.update' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 300_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    sql.exec('UPDATE current_request SET claimed_at = ? WHERE slot = 1', Date.now() - 31_000);
    const second = await (await postToRelay(core, '/poll', { agentToken, cli, wait: false })).json() as {
      tasks: Array<{ id: string }>;
    };
    // Re-executing an update/login whose response was merely lost would
    // duplicate local side effects; these expire instead of redelivering.
    expect(second.tasks).toEqual([]);
  });

  it('never redelivers a claimed inventory.start', async () => {
    const sql = new FakeSqlStorage();
    const core = new RelayDurableObjectCore(sql);
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'inventory.start', alias: 'demo-uat' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 300_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    sql.exec('UPDATE current_request SET claimed_at = ? WHERE slot = 1', Date.now() - 31_000);
    const second = await (await postToRelay(core, '/poll', { agentToken, cli, wait: false })).json() as {
      tasks: Array<{ id: string }>;
    };
    // Re-executing a start whose respond was lost would stop/restart the
    // discovery session the first execution began; starts expire instead.
    expect(second.tasks).toEqual([]);
  });

  it('does not skip chunk 0 when an ack-carrying poll is held across the respond', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'inventory.start', alias: 'demo-uat' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 300_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    const held = postToRelay(core, '/request', {
      agentToken, sessionId, id: 'request-1', wait: true, ack: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const row = demoInventory.dlos[0]!;
    const snapshot = {
      ...structuredClone(demoInventory),
      dlos: Array.from({ length: 9_000 }, (_, index) => ({ ...structuredClone(row), apiName: `Bulk_${index}__dll` })),
    };
    await postToRelay(core, '/respond', {
      agentToken,
      response: { id: 'request-1', ok: true, result: { snapshot } },
    });
    const first = await (await held).json() as { status: string; chunkIndex?: number };
    expect(first.chunkIndex).toBe(0);
  });

  it('returns the completed result for an identical re-queue instead of re-executing', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'org.connect', alias: 'demo-uat' },
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    await postToRelay(core, '/respond', {
      agentToken,
      response: { id: 'request-1', ok: true, result: { alias: 'demo-uat', connected: true } },
    });
    // The client's create-response was lost and it queues the identical
    // operation again. Getting the completed id back avoids a second
    // execution (and orphaning the first result).
    const retry = await queue(core, {
      operation: { operation: 'org.connect', alias: 'demo-uat' },
      requestId: 'request-2',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    expect(await retry.json()).toMatchObject({ id: 'request-1', status: 'completed' });
  });

  it('never dedupes polled operations like inventory.status', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    const statusOp = { operation: 'inventory.status', alias: 'demo-uat', sessionId: 'session-1' };
    await queue(core, {
      operation: statusOp,
      requestId: 'request-1',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    await postToRelay(core, '/respond', {
      agentToken,
      response: { id: 'request-1', ok: true, result: { state: 'running' } },
    });
    // The browser polls inventory.status every 750ms with an identical
    // operation. Deduping completions here would freeze progress for the
    // whole dedupe window; each poll must execute fresh.
    const next = await queue(core, {
      operation: statusOp,
      requestId: 'request-2',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    expect(await next.json()).toMatchObject({ id: 'request-2', status: 'pending' });
  });

  it('rejects a respond that arrives long after the request deadline', async () => {
    const core = new RelayDurableObjectCore(new FakeSqlStorage());
    const now = Date.now();
    await initCore(core);
    await queue(core, {
      operation: { operation: 'org.list' },
      requestId: 'request-1',
      createdAt: now - 400_000,
      expiresAt: now - 300_000,
    });
    await postToRelay(core, '/poll', { agentToken, cli, wait: false });
    const late = await postToRelay(core, '/respond', {
      agentToken,
      response: { id: 'request-1', ok: true, result: [] },
    });
    expect(late.status).toBe(410);
    const state = await (await postToRelay(core, '/request', {
      agentToken, sessionId, id: 'request-1', wait: false,
    })).json() as { status: string };
    expect(state.status).toBe('expired');
  });
});
