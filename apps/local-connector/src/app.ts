import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { ProcessRunner } from '@dcat/salesforce-cli';
import type { ConnectorConfig } from './config.ts';
import type { BridgeLogger } from './bridge-logging.ts';
import { registerSecurity } from './security.ts';
import { createAppState, refreshCliStatus } from './state.ts';
import { registerCompatibilityRoutes } from './routes/compatibility.ts';
import { registerHealthRoutes } from './routes/health.ts';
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

  registerHealthRoutes(app, state);
  registerSessionRoutes(app, state);
  registerCompatibilityRoutes(app, state);
  registerOrgRoutes(app, state);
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

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Unknown API route.' } });
    }
    if (config.serveStatic && existsSync(indexHtml)) {
      return reply.sendFile('index.html');
    }
    return reply
      .code(200)
      .type('text/plain')
      .send('DCAT connector is running. Start `npm run dev:web` for the workbench UI.');
  });

  return app;
}
