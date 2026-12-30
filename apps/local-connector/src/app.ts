import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { ProcessRunner } from '@dcat/salesforce-cli';
import type { ConnectorConfig } from './config.ts';
import type { BridgeLogger } from './bridge-logging.ts';
import { isApiRequestPath, registerSecurity } from './security.ts';
import { clearDiscoverySessions } from './discovery-sessions.ts';
import { createAppState, refreshCliStatus } from './state.ts';
import { registerCompatibilityRoutes } from './routes/compatibility.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerLiveRoutes } from './routes/live.ts';
import { registerOrgRoutes } from './routes/orgs.ts';
import { registerSessionRoutes } from './routes/session.ts';
import { registerTransformRoutes } from './routes/transforms.ts';

export interface BuildAppOptions {
  config: ConnectorConfig;
  runner?: ProcessRunner;
  logger?: BridgeLogger;
}

export async function buildApp({ config, runner, logger }: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 16 * 1024 });
  registerSecurity(app, config);

  const state = createAppState(config, runner, logger);
  // Demo mode never invokes the CLI. Probing it here can block startup for the
  // full 15s version-check timeout, so only live mode pays that cost.
  if (config.mode === 'live') await refreshCliStatus(state);

  // Closing the HTTP server must also stop background discovery: session
  // controllers abort, which propagates to in-flight CLI children.
  app.addHook('onClose', () => {
    clearDiscoverySessions(state);
  });

  registerHealthRoutes(app, state);
  registerSessionRoutes(app, state);
  registerCompatibilityRoutes(app, state);
  registerOrgRoutes(app, state);
  registerLiveRoutes(app, state);
  registerTransformRoutes(app, state);

  const indexHtml = join(config.webDist, 'index.html');
  if (config.serveStatic && existsSync(indexHtml)) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      prefix: '/',
      wildcard: false,
      // Hashed assets never change under their URL; the shell must always
      // revalidate so a rebuilt local app is picked up on the next load.
      setHeaders: (reply, filePath) => {
        if (filePath.endsWith('index.html')) reply.header('cache-control', 'no-cache');
        else if (filePath.includes('assets')) reply.header('cache-control', 'public, max-age=31536000, immutable');
      },
    });
  }

  // One error envelope for framework-level failures too (malformed JSON,
  // oversized bodies), matching every route's { error: { code, message } }.
  app.setErrorHandler((error, _request, reply) => {
    const code = (error as { code?: unknown }).code;
    if (code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      return reply.code(400).send({ error: { code: 'INVALID_ARGUMENT', message: 'Request body is not valid JSON.' } });
    }
    if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' } });
    }
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: 'REQUEST_FAILED', message: 'The request failed.' } });
    }
    state.logger?.warn('connector request failed', { error: error instanceof Error ? error.message : undefined });
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected connector error.' } });
  });

  app.setNotFoundHandler((request, reply) => {
    if (isApiRequestPath(request.url)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Unknown API route.' } });
    }
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    if (isRead && config.serveStatic && existsSync(indexHtml)) {
      try {
        return reply.sendFile('index.html');
      } catch { /* Static plugin was not registered (no bundle at startup): fall through. */ }
    }
    if (!isRead) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Unknown route.' } });
    }
    return reply
      .code(200)
      .type('text/plain')
      .send('DCAT connector is running. Start `npm run dev:web` for the workbench UI.');
  });

  return app;
}
