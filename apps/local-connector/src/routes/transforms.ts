import type { FastifyInstance } from 'fastify';
import type { TransformBundle } from '@dcat/core';
import { createUnsupportedTransformBundle, fetchTransformBundle, validateTransformId } from '@dcat/data360-api';
import { safeErrorMessage, validateAlias } from '@dcat/salesforce-cli';
import { demoTransformBundles } from '@dcat/test-fixtures';
import { formatDuration } from '../bridge-logging.ts';
import type { AppState } from '../state.ts';
import { validateApiVersionHint, resolveTransformContext } from '../transform-context.ts';
import { resolveOrgs } from './orgs.ts';
import { clientAbortSignal, sendRouteError } from './shared.ts';

export function registerTransformRoutes(app: FastifyInstance, state: AppState): void {
  app.get('/api/orgs/:alias/data-transforms/:id', async (request, reply) => {
    let startedAt: number | null = null;
    let startedAlias: string | null = null;
    let startedId: string | null = null;
    try {
      const alias = validateAlias((request.params as { alias: string }).alias);
      const id = validateTransformId((request.params as { id: string }).id);

      if (state.mode === 'demo') {
        // Mirror the hosted demo route: an unknown alias is an org error
        // even when the transform id exists in the fixtures.
        const demoOrgs = await resolveOrgs(state);
        if (!demoOrgs.some((entry) => entry.alias === alias)) {
          return reply.code(404).send({ error: { code: 'ORG_NOT_FOUND', message: 'Org alias is not authenticated.' } });
        }
        const bundle: TransformBundle | undefined = Object.hasOwn(demoTransformBundles, id)
          ? demoTransformBundles[id]
          : undefined;
        if (!bundle) {
          return reply.code(404).send({
            error: { code: 'TRANSFORM_NOT_FOUND', message: 'Demo transform id was not recognized.' },
          });
        }
        // Plain GET needs no write token; this is a labelled, read-only fixture.
        return bundle;
      }

      const orgs = await resolveOrgs(state);
      const org = orgs.find((entry) => entry.alias === alias);
      if (!org) {
        return reply.code(404).send({ error: { code: 'ORG_NOT_FOUND', message: 'Org alias is not authenticated.' } });
      }

      const query = request.query as { apiVersion?: unknown; priority?: unknown; scope?: unknown };
      const apiVersion = validateApiVersionHint(query.apiVersion);
      // Allowlisted hints only. `interactive` puts the read ahead of queued
      // background discovery; `explanation` skips run history and schedule.
      const priority = query.priority === 'interactive' ? 'interactive' : undefined;
      const explanationOnly = query.scope === 'explanation';
      startedAt = Date.now();
      startedAlias = alias;
      startedId = id;
      state.logger?.info('transform.get started', { alias, id });
      const signal = clientAbortSignal(request, reply);
      const context = await resolveTransformContext(state, org, id, apiVersion, signal);
      if (!context.apiVersion) {
        const bundle = createUnsupportedTransformBundle(
          context.seed,
          'No API version is available for this org, so transform detail endpoints were not requested.',
        );
        state.logger?.info('transform.get finished', {
          alias,
          id,
          duration: formatDuration(Date.now() - startedAt),
        });
        return bundle;
      }

      const bundle = await fetchTransformBundle({
        client: state.cli,
        alias,
        apiVersion: context.apiVersion,
        id,
        seed: context.seed,
        signal,
        ...(priority ? { priority } : {}),
        ...(explanationOnly ? { explanationOnly } : {}),
      });
      state.logger?.info('transform.get finished', {
        alias,
        id,
        duration: formatDuration(Date.now() - startedAt),
      });
      return bundle;
    } catch (error) {
      if (startedAt !== null) {
        state.logger?.warn('transform.get failed', {
          alias: startedAlias ?? undefined,
          id: startedId ?? undefined,
          duration: formatDuration(Date.now() - startedAt),
          error: safeErrorMessage(error),
        });
      }
      return sendRouteError(reply, error);
    }
  });
}
