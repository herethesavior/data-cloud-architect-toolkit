import { Hono, type Context } from 'hono';
import { isValidTransformId } from '@dcat/core';
import { demoInventory, demoOrgs, demoTransformBundles } from '@dcat/test-fixtures';
import { sendError, sendRouteError } from '../errors.ts';
import { bridgeStatusForSession, clearRelayRequest, queueModeChange, relayDoStatus, RELAY_VERSION } from '../relay.ts';
import { randomToken } from '../crypto.ts';
import { hasValidCsrf, reloadSession, resolveBootstrapSession, resolveSession, saveSession } from '../session.ts';
import type { Env, SessionRecord } from '../types.ts';

function validAlias(alias: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/.test(alias) && !alias.includes('..');
}

function demoOrg(session: SessionRecord, alias: string) {
  if (session.mode !== 'demo') return null;
  return demoOrgs.find((org) => org.alias === alias) ?? null;
}

export function apiRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  // A liveness probe must not consume KV reads. Bridge CLI details come from
  // /api/relay/status; this route proves the Worker is answering and reports
  // whether the separately deployed relay DO class matches this Worker.
  app.get('/api/health', async (context) => context.json({
    status: 'ok',
    mode: 'live',
    version: RELAY_VERSION,
    time: new Date().toISOString(),
    cli: { installed: false, version: null, error: null },
    relay: await relayDoStatus(context.env),
  }));

  app.get('/api/cli/status', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      const status = await bridgeStatusForSession(context.env, session, new URL(context.req.url).origin);
      return context.json(status.cli);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/cli/refresh', async (context) => {
    try {
      // No minting here: a tokenless caller must fail CSRF without a KV write.
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      const status = await bridgeStatusForSession(context.env, session, new URL(context.req.url).origin);
      return context.json(status.cli);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.get('/api/session', async (context) => {
    try {
      // Lazy bootstrap: no KV write until a mutating call materializes the
      // cookie+token pair (resolveSession), so anonymous bootstrap loops
      // cannot burn the shared daily write budget.
      const session = await resolveBootstrapSession(context, context.env);
      return context.json({ token: session.csrf, mode: session.mode });
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/mode', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      const body = (await context.req.json().catch(() => ({}))) as { mode?: unknown };
      if (body.mode !== 'live' && body.mode !== 'demo') {
        return sendError(context, 400, 'INVALID_ARGUMENT', 'Unknown mode.');
      }
      // Reload before saving so a pairing that landed concurrently survives
      // the mode change instead of being overwritten by this snapshot.
      const latest = await reloadSession(context.env, session);
      // No state change, no KV write: repeating the current mode (retries,
      // duplicate tabs) must not spend the shared write budget.
      if (latest.mode === body.mode && latest.relay.request === null) {
        return context.json({ mode: latest.mode });
      }
      // Cancel first, then queue: queueing mode.set and then cancelling
      // without a request id cancels the mode.set itself, so the bridge
      // never suspends/resumes discovery on a mode change.
      await clearRelayRequest(context.env, session);
      await queueModeChange(context.env, session, body.mode);
      latest.mode = body.mode;
      latest.relay.request = null;
      await saveSession(context, context.env, latest);
      return context.json({ mode: latest.mode });
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.get('/api/orgs', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      return context.json(session.mode === 'demo' ? demoOrgs : []);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/orgs/refresh', async (context) => {
    try {
      const session = await resolveSession(context, context.env, { mint: false });
      if (!hasValidCsrf(context, session)) {
        return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
      }
      return context.json(session.mode === 'demo' ? demoOrgs : []);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.get('/api/orgs/:alias', async (context) => {
    try {
      const alias = context.req.param('alias');
      if (!validAlias(alias)) {
        return sendError(context, 400, 'INVALID_ARGUMENT', 'The org alias contains unsupported characters.');
      }
      const session = await resolveSession(context, context.env, { mint: false });
      const org = demoOrg(session, alias);
      if (!org) return sendError(context, 404, 'ORG_NOT_FOUND', 'Org alias is not authenticated.');
      return context.json(org);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.get('/api/orgs/:alias/inventory', async (context) => {
    try {
      const alias = context.req.param('alias');
      if (!validAlias(alias)) {
        return sendError(context, 400, 'INVALID_ARGUMENT', 'The org alias contains unsupported characters.');
      }
      const session = await resolveSession(context, context.env, { mint: false });
      const org = demoOrg(session, alias);
      if (!org) return sendError(context, 404, 'ORG_NOT_FOUND', 'Org alias is not authenticated.');
      return context.json(demoInventory);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  // The web client loads inventory only through the progressive session
  // routes (the local connector's contract), in demo mode included. Serving
  // just the legacy GET left a fresh hosted demo visit with a route 404 the
  // client reads as "bridge too old". The demo snapshot is settled, so both
  // the start and the poll answer it directly.
  const demoInventorySession = async (context: Context<{ Bindings: Env }>, alias: string, sessionId: string) => {
    if (!validAlias(alias)) {
      return sendError(context, 400, 'INVALID_ARGUMENT', 'The org alias contains unsupported characters.');
    }
    const session = await resolveSession(context, context.env, { mint: false });
    if (!hasValidCsrf(context, session)) {
      return sendError(context, 401, 'INVALID_SESSION_TOKEN', 'Refresh the page and try again.');
    }
    if (!demoOrg(session, alias)) {
      return sendError(context, 404, 'ORG_NOT_FOUND', 'Org alias is not authenticated.');
    }
    return context.json({ sessionId, snapshot: demoInventory });
  };

  app.post('/api/orgs/:alias/inventory/session', async (context) => {
    try {
      const body = (await context.req.json().catch(() => ({}))) as { sessionId?: unknown };
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : randomToken(16);
      return await demoInventorySession(context, context.req.param('alias'), sessionId);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.post('/api/orgs/:alias/inventory/session/:sessionId', async (context) => {
    try {
      return await demoInventorySession(context, context.req.param('alias'), context.req.param('sessionId'));
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  app.get('/api/orgs/:alias/data-transforms/:id', async (context) => {
    try {
      const alias = context.req.param('alias');
      if (!validAlias(alias)) {
        return sendError(context, 400, 'INVALID_ARGUMENT', 'The org alias contains unsupported characters.');
      }
      const id = context.req.param('id');
      if (!isValidTransformId(id)) {
        return sendError(context, 400, 'INVALID_ARGUMENT', 'The transform id contains unsupported characters.');
      }
      const session = await resolveSession(context, context.env, { mint: false });
      if (!demoOrg(session, alias)) {
        return sendError(context, 404, 'ORG_NOT_FOUND', 'Org alias is not authenticated.');
      }
      const bundle = Object.hasOwn(demoTransformBundles, id) ? demoTransformBundles[id] : undefined;
      if (!bundle) {
        return sendError(context, 404, 'TRANSFORM_NOT_FOUND', 'Demo transform id was not recognized.');
      }
      return context.json(bundle);
    } catch (error) {
      return sendRouteError(context, error);
    }
  });

  return app;
}
