/**
 * Hosted-mode smoke check: proves a deployment can pair a bridge end to end.
 *
 * The Pages site and the Durable Object class are separate deployments, and
 * pairing broke in production when they drifted (the site required a DO
 * pairing-claim endpoint the older DO Worker did not have). This script
 * exercises the same session → pairing code → pair → poll → status → unpair
 * path the browser and bridge use, and fails loudly on any step, so release
 * verification catches drift instead of users discovering it.
 *
 * Usage: node scripts/check-hosted.mjs [origin]
 *        DCAT_HOSTED_URL=https://example.workers.dev npm run check:hosted
 */
const origin = (process.argv[2] ?? process.env.DCAT_HOSTED_URL ?? 'https://sfdcat.pages.dev').replace(/\/$/, '');

let cookie = '';

async function call(path, { method = 'GET', token, body, attempts = 3 } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (token) headers['x-dcat-token'] = token;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-JSON error bodies fail below */ }
      return { status: response.status, json, text };
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
    }
  }
  throw lastError;
}

function fail(step, result) {
  const detail = result?.json?.error?.code ?? result?.status ?? 'no response';
  const message = result?.json?.error?.message ?? result?.text?.slice(0, 200) ?? '';
  console.error(`FAIL ${step}: ${detail}${message ? ` — ${message}` : ''}`);
  process.exit(1);
}

const health = await call('/api/health');
if (health.status !== 200 || health.json?.status !== 'ok') fail('health', health);
const relay = health.json.relay;
if (relay?.state === 'outdated') {
  console.error(`FAIL health: relay DO protocol ${relay.protocol ?? 'unknown'} < required ${relay.requiredProtocol}. Redeploy the relay Worker (npm run worker:deploy) so it matches the site.`);
  process.exit(1);
}
if (relay?.state !== 'ok') {
  console.error('FAIL health: relay DO state is not ok (missing deployment, missing binding, or a site build without the relay probe).');
  process.exit(1);
}
console.log(`ok health (relay protocol ${relay.protocol}, required ${relay.requiredProtocol})`);

const session = await call('/api/session');
if (session.status !== 200 || !session.json?.token) fail('session', session);
const csrf = session.json.token;

const pairing = await call('/api/relay/pairing', { method: 'POST', token: csrf, body: {} });
if (pairing.status !== 200 || !pairing.json?.code) fail('pairing code', pairing);
console.log('ok pairing code issued');

const cli = { installed: false, version: null, error: null };
const pair = await call('/api/relay/pair', {
  method: 'POST',
  body: { code: pairing.json.code, version: '0.0.0-check-hosted', cli },
});
if (pair.status !== 200 || !pair.json?.agentToken) fail('pair (relay claim + init)', pair);
const agentToken = pair.json.agentToken;
console.log('ok bridge paired (claim + init)');

const poll = await call('/api/relay/poll', {
  method: 'POST',
  body: { agentToken, version: '0.0.0-check-hosted', cli, wait: false },
});
if (poll.status !== 200 || !Array.isArray(poll.json?.tasks)) fail('poll', poll);
console.log('ok bridge poll');

// Round-trip one real operation ("org.list") through the relay: queue it as
// the browser would, claim it as the bridge would, answer it, and read the
// completed state back. A deployment whose pairing works but whose task
// queue/claim/respond path drifted must fail here, not in front of a user.
const queued = await call('/api/relay/requests', {
  method: 'POST',
  token: csrf,
  body: { operation: 'org.list' },
});
if (queued.status !== 200 || !queued.json?.id) fail('queue org.list', queued);

const claimed = await call('/api/relay/poll', {
  method: 'POST',
  body: { agentToken, version: '0.0.0-check-hosted', cli, wait: false },
});
const task = claimed.json?.tasks?.find((candidate) => candidate.id === queued.json.id);
if (claimed.status !== 200 || !task || task.operation?.operation !== 'org.list') {
  fail('claim org.list', claimed);
}
console.log('ok bridge claimed queued operation');

const responded = await call('/api/relay/respond', {
  method: 'POST',
  body: { agentToken, response: { id: task.id, ok: true, result: [] } },
});
if (responded.status !== 200) fail('respond org.list', responded);

const completed = await call(`/api/relay/requests/${encodeURIComponent(task.id)}`, { token: csrf });
if (completed.status !== 200 || completed.json?.status !== 'completed' || !Array.isArray(completed.json?.result)) {
  fail('read org.list result', completed);
}
console.log('ok relay operation round-trip');

const status = await call('/api/relay/status');
if (status.status !== 200 || status.json?.paired !== true) fail('relay status', status);
console.log('ok relay status reports paired');

const unpair = await call('/api/relay/unpair', { method: 'POST', token: csrf, body: {} });
if (unpair.status !== 200) fail('unpair cleanup', unpair);
console.log('ok test pairing revoked');

console.log(`Hosted check passed for ${origin}`);
