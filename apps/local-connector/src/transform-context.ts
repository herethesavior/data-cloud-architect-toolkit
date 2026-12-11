import type { DataTransform, InventorySnapshot, OrgSummary } from '@dcat/core';
import { API_VERSION_PATTERN } from '@dcat/data360-api';
import { CliError } from '@dcat/salesforce-cli';
import { resolveInventory } from './routes/orgs.ts';
import type { AppState } from './state.ts';

export interface TransformContext {
  apiVersion: string | null;
  seed: DataTransform | null;
}

/** A caller-supplied version is a hint, never a path fragment until it is checked. */
export function validateApiVersionHint(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !API_VERSION_PATTERN.test(value.trim())) {
    throw new CliError('INVALID_ARGUMENT', 'The API version hint contains unsupported characters.');
  }
  return value.trim();
}

function seedFor(inventory: InventorySnapshot | null, id: string): DataTransform | null {
  return inventory?.dataTransforms.find((transform) => transform.apiName === id || transform.id === id) ?? null;
}

/**
 * Transform detail only needs a version and an optional inventory fallback row.
 * Prefer the browser's already-resolved version and the connector's latest cache
 * so a detail request never waits for a full inventory discovery to finish.
 */
export async function resolveTransformContext(
  state: AppState,
  org: OrgSummary,
  id: string,
  apiVersionHint?: string,
  signal?: AbortSignal,
): Promise<TransformContext> {
  const cached = state.inventoryCache?.alias === org.alias ? state.inventoryCache.inventory : null;
  // A running or finished discovery session for this alias already knows the
  // version (and may carry the seed row); peeking at its latest snapshot
  // avoids forcing a full inventory drain just to resolve detail.
  const sessionId = state.discoveryByAlias.get(org.alias);
  const sessionRecord = sessionId ? state.discoverySessions.get(sessionId) : undefined;
  const sessionSnapshot = sessionRecord?.alias === org.alias ? sessionRecord.latest : null;
  // `compatibility.used` is process-wide, not org-scoped. Falling back to it
  // could resolve detail for org B at a version discovered for org A.
  const apiVersion = apiVersionHint ?? cached?.apiVersion ?? sessionSnapshot?.apiVersion ?? null;
  const seed = seedFor(cached, id) ?? seedFor(sessionSnapshot, id);
  if (apiVersion) return { apiVersion, seed };

  const inventory = await resolveInventory(state, org, false, signal);
  return { apiVersion: inventory.apiVersion ?? null, seed: seedFor(inventory, id) ?? seed };
}
