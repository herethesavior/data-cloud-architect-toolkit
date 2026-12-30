import type { FastifyInstance } from 'fastify';
import { isLiveKind } from '@dcat/core';
import { isValidDataspace, validateDmoDeveloperName } from '@dcat/data360-api';
import { validateAlias } from '@dcat/salesforce-cli';
import { LiveBusyError, lookupDemoMetadata, lookupLiveMetadata } from '../live-lookup.ts';
import type { AppState } from '../state.ts';
import { validateApiVersionHint } from '../transform-context.ts';
import { resolveOrgs } from './orgs.ts';
import { clientAbortSignal, sendRouteError } from './shared.ts';

/**
 * One named Data 360 metadata object, read from the org right now. This is
 * how a question asked while the inventory is still loading can still get an
 * exact answer. It is a GET of metadata only (never records), the kinds and the
 * name are validated before any path is built, and the result goes through the
 * same allowlist projection and masking as the inventory.
 */
export function registerLiveRoutes(app: FastifyInstance, state: AppState): void {
  app.get('/api/orgs/:alias/live/:kind/:name', async (request, reply) => {
    try {
      const params = request.params as { alias: string; kind: string; name: string };
      const alias = validateAlias(params.alias);
      if (!isLiveKind(params.kind)) {
        return reply.code(400).send({ error: { code: 'INVALID_ARGUMENT', message: 'That kind of live lookup is not supported.' } });
      }
      const name = validateDmoDeveloperName(params.name);
      const query = request.query as { apiVersion?: unknown; dataspace?: unknown };
      const apiVersionHint = validateApiVersionHint(query.apiVersion);
      const dataspace = typeof query.dataspace === 'string' && query.dataspace.trim() ? query.dataspace.trim() : null;
      if (!isValidDataspace(dataspace)) {
        return reply.code(400).send({ error: { code: 'INVALID_ARGUMENT', message: 'The data space contains unsupported characters.' } });
      }

      const orgs = await resolveOrgs(state);
      const org = orgs.find((entry) => entry.alias === alias);
      if (!org) {
        return reply.code(404).send({ error: { code: 'ORG_NOT_FOUND', message: 'Org alias is not authenticated.' } });
      }

      const lookup = { kind: params.kind, name, dataspace, apiVersionHint };
      if (state.mode === 'demo') return lookupDemoMetadata(lookup);

      const { response } = await lookupLiveMetadata(state, org, lookup, clientAbortSignal(request, reply));
      return response;
    } catch (error) {
      if (error instanceof LiveBusyError) {
        return reply.code(429).send({ error: { code: 'LIVE_BUSY', message: error.message } });
      }
      return sendRouteError(reply, error);
    }
  });
}
