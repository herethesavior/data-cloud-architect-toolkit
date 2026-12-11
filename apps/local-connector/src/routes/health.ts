import type { FastifyInstance } from 'fastify';
import { safeErrorMessage } from '@dcat/salesforce-cli';
import { formatDuration } from '../bridge-logging.ts';
import type { AppState } from '../state.ts';
import { maybeReprobeCliStatus, refreshCliStatus } from '../state.ts';
import { requireSessionToken } from '../security.ts';
import { sendRouteError } from './shared.ts';

export function registerHealthRoutes(app: FastifyInstance, state: AppState): void {
  app.get('/api/health', async () => {
    maybeReprobeCliStatus(state);
    return {
      status: 'ok' as const,
      mode: state.mode,
      version: state.config.version,
      time: new Date().toISOString(),
      cli: state.cliStatus,
      compatibility: state.compatibility,
    };
  });

  app.get('/api/cli/status', async () => {
    maybeReprobeCliStatus(state);
    return state.cliStatus;
  });

  app.post('/api/cli/refresh', { preHandler: requireSessionToken(state.config) }, async (_request, reply) => {
    // Demo mode never invokes the CLI; a refresh there reports the cached
    // startup status instead of spawning `sf --version`.
    if (state.mode === 'demo') return state.cliStatus;
    const startedAt = Date.now();
    state.logger?.info('cli.status started');
    try {
      await refreshCliStatus(state);
      state.logger?.info('cli.status finished', {
        version: state.cliStatus.version ?? 'unknown',
        installed: state.cliStatus.installed,
        duration: formatDuration(Date.now() - startedAt),
      });
      return state.cliStatus;
    } catch (error) {
      state.logger?.warn('cli.status failed', {
        duration: formatDuration(Date.now() - startedAt),
        error: safeErrorMessage(error),
      });
      return sendRouteError(reply, error);
    }
  });
}
