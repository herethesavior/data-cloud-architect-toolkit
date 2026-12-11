import {
  OPTIONAL_FAMILIES,
  RESOURCE_FAMILIES,
  isOptionalFamily,
  type ApiCapability,
  type InventorySnapshot,
  type ResourceFamily,
  type RetrievalStatus,
  type RetrievalWarning,
} from '@dcat/core';
import { sanitizeDetail } from './userError.ts';

export type ResourceStageState = 'complete' | 'loading' | 'partial' | 'blocked' | 'pending';

export interface ResourceStage {
  id: string;
  label: string;
  state: ResourceStageState;
  detail: string;
}

const RESOURCE_FAMILY_NAMES: ReadonlySet<string> = new Set<string>(RESOURCE_FAMILIES);

function isResourceFamily(family: string): boolean {
  return RESOURCE_FAMILY_NAMES.has(family);
}

const STAGE_FAMILIES: { id: string; label: string; families: ResourceFamily[] }[] = [
  { id: 'identity', label: 'Verifying org access', families: [] },
  { id: 'spaces', label: 'Discovering Data Spaces and objects', families: ['data-spaces', 'dlos', 'dmos'] },
  {
    id: 'pipelines',
    label: 'Loading streams, mappings, and transforms',
    families: ['data-streams', 'mappings', 'data-transforms'],
  },
  {
    id: 'optional',
    label: 'Loading audiences, profiles, actions and insights',
    // Path order (OPTIONAL_FAMILIES), matching loading priority: the stage
    // detail names families in the order they load.
    families: [...OPTIONAL_FAMILIES],
  },
  { id: 'relationships', label: 'Building relationships and summaries', families: [] },
];

export function humanizeResource(value: string): string {
  const acronyms: Record<string, string> = { dlos: 'DLOs', dmos: 'DMOs' };
  if (acronyms[value]) return acronyms[value];
  return value.replace(/-/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

export function statusLabel(status: RetrievalStatus | ResourceStageState): string {
  return humanizeResource(status);
}

const disabledText = /\bFUNCTIONALITY_NOT_ENABLED\b|\bnot\s+(?:currently\s+)?enabled\s+for\s+this\s+(?:user\s+type\s+or\s+org|org)\b/i;

export function isUnsupportedWarning(warning: RetrievalWarning): boolean {
  return warning.code === 'UNSUPPORTED' || disabledText.test(warning.message);
}

/** Unsupported and informational findings are context, not something a retry can fix. */
export function actionableWarnings(inventory: InventorySnapshot): RetrievalWarning[] {
  return inventory.warnings.filter((warning) =>
    warning.severity !== 'info' && !isUnsupportedWarning(warning));
}

export interface AttentionItem {
  family: string;
  code: string;
  message: string;
  severity: 'warning' | 'error';
}

/**
 * Health and Needs attention must agree. Capability failures are therefore
 * included even when a discovery path did not also emit a warning for them.
 */
export function attentionItems(inventory: InventorySnapshot): AttentionItem[] {
  const items: AttentionItem[] = actionableWarnings(inventory)
    .filter((warning) => isResourceFamily(warning.family))
    // Optional families only appear here in error/partial; unsupported and
    // forbidden are quiet org facts, not attention items.
    .filter((warning) => !isOptionalFamily(warning.family) || warning.severity === 'error')
    .map((warning) => ({
      family: warning.family,
      code: warning.code,
      message: sanitizeDetail(warning.message, 'Discovery reported an issue. Retry the inventory.'),
      severity: warning.severity === 'error' ? 'error' : 'warning',
    }));
  for (const capability of inventory.capabilities) {
    if (!isResourceFamily(capability.family)) continue;
    // Optional families: only error/partial need attention; forbidden is quiet.
    if (isOptionalFamily(capability.family)) {
      if (capability.status !== 'error' && capability.status !== 'partial') continue;
    } else if (capability.status !== 'error' && capability.status !== 'forbidden' && capability.status !== 'partial') continue;
    if (items.some((item) => item.family === capability.family)) continue;
    items.push({
      family: capability.family,
      code: capability.status.toUpperCase(),
      message: resourceStatusMessage(capability),
      severity: capability.status === 'partial' ? 'warning' : 'error',
    });
  }
  return items;
}

export function data360NotEnabled(inventory: InventorySnapshot): boolean {
  // Optional families never decide "not enabled": only core families count.
  const families = inventory.capabilities.filter((capability) =>
    isResourceFamily(capability.family) && !isOptionalFamily(capability.family));
  const version = inventory.capabilities.find((capability) => capability.family === 'api-versions');
  const versionUnavailable = version?.status === 'unsupported' || version?.status === 'forbidden';
  if (versionUnavailable && families.length === 0) return true;
  // All-unsupported alone is not proof of disablement (a pinned API version
  // can 404 everything): require actual not-enabled evidence in a core
  // capability, the version probe, or a warning before applying the label.
  const evidence = [...families, ...(version ? [version] : [])]
    .some((capability) => disabledText.test(capability.message ?? ''))
    || inventory.warnings.some((warning) => disabledText.test(warning.message));
  return families.length > 0 && evidence
    && (versionUnavailable || families.every((capability) => capability.status === 'unsupported'));
}

/** Optional families an org/bridge cannot provide, for one quiet status line. */
export function unavailableOptionalFamilies(inventory: InventorySnapshot): string[] {
  return inventory.capabilities
    .filter((capability) => isOptionalFamily(capability.family)
      && (capability.status === 'unsupported' || capability.status === 'forbidden'))
    .map((capability) => humanizeResource(capability.family));
}

/** Explains the actual retrieval outcome; an empty list is never treated as failure. */
export function resourceStatusMessage(capability: ApiCapability): string {
  if (capability.status === 'forbidden') {
    return 'Access denied. Check Data 360 permissions or API access for this user.';
  }
  if (capability.status === 'unsupported') {
    if (disabledText.test(capability.message ?? '')) {
      return 'Data 360 is not enabled for this user or org.';
    }
    return sanitizeDetail(capability.message, 'This endpoint is unavailable for this org or API version.');
  }
  if (capability.status === 'error') {
    return sanitizeDetail(capability.message, 'Discovery failed for this family. Retry the inventory.');
  }
  if (capability.status === 'partial') {
    const count = capability.itemCount ?? 0;
    const detail = sanitizeDetail(capability.message, 'Check Discovery health on the Dashboard for details.');
    // Discovery may already explain a degraded family with its own count and
    // reason. Prefixing another generic sentence produced "…some results may
    // be missing. 18 item(s) loaded; some results may be missing."
    if (/^\d+ item\(s\)? loaded\b/i.test(detail) || /some results may be missing/i.test(detail)) {
      return detail;
    }
    return `${count} ${count === 1 ? 'item' : 'items'} loaded; some results may be missing. ${detail}`.trim();
  }
  if (capability.status === 'not-started') return sanitizeDetail(capability.message, 'Not started.');
  return sanitizeDetail(capability.message, 'Loaded successfully.');
}

export function findCapability(
  inventory: InventorySnapshot | null | undefined,
  family: ResourceFamily,
): ApiCapability | null {
  return inventory?.capabilities?.find((capability) => capability.family === family) ?? null;
}

function aggregateState(capabilities: ApiCapability[], loading: boolean): ResourceStageState {
  // Optional families: unsupported/forbidden are quiet and never block;
  // error and partial keep their normal meaning.
  const relevant = capabilities.filter((capability) =>
    !(isOptionalFamily(capability.family)
      && (capability.status === 'unsupported' || capability.status === 'forbidden')));
  if (relevant.some((capability) => capability.status === 'error'
    || (capability.status === 'forbidden' && !isOptionalFamily(capability.family)))) return 'blocked';
  // Existing rows stay visible, but a stage with usable data must not be
  // labelled complete while another batch is still in flight.
  if (loading) return relevant.length === 0 ? 'loading' : 'partial';
  if (relevant.some((capability) => capability.status === 'partial')) return 'partial';
  if (relevant.length > 0 && relevant.every((capability) =>
    capability.status === 'available' || capability.status === 'not-started')) return 'complete';
  if (relevant.some((capability) => capability.status === 'unsupported')) return 'partial';
  // Every capability was filtered out as a quiet optional family: the stage
  // settled (quietly), it is not pending forever.
  if (capabilities.length > 0 && relevant.length === 0) return 'complete';
  return 'pending';
}

/**
 * Client-side progress view derived from the snapshot's own capability results.
 * Discovery still happens in one connector call; this makes its stages legible
 * without inventing progress events the API does not expose.
 */
export function discoveryStages(
  inventory: InventorySnapshot | null | undefined,
  loading = false,
): ResourceStage[] {
  return STAGE_FAMILIES.map((stage) => {
    if (stage.id === 'identity') {
      return {
        id: stage.id,
        label: stage.label,
        state: inventory ? 'complete' : loading ? 'loading' : 'pending',
        detail: inventory ? `${inventory.org.alias} · API v${inventory.apiVersion ?? '—'}` : 'Waiting for the connector.',
      };
    }
    if (stage.id === 'relationships') {
      const gaps = inventory?.warnings.filter((warning) =>
        warning.code.startsWith('RELATIONSHIP') && warning.severity !== 'info') ?? [];
      return {
        id: stage.id,
        label: stage.label,
        // Edges found so far are not the finished graph while discovery runs.
        state: inventory ? loading ? 'loading' : gaps.length > 0 ? 'partial' : 'complete' : loading ? 'loading' : 'pending',
        detail: inventory
          ? `${inventory.relationships.length} relationship edges in the current snapshot.${gaps.length > 0 ? ` ${gaps.length} relationship lookup gap${gaps.length === 1 ? '' : 's'}.` : ''}`
          : 'Waiting for the inventory snapshot.',
      };
    }

    const capabilities = stage.families.flatMap((family) => {
      const capability = findCapability(inventory, family);
      return capability ? [capability] : [];
    });
    const state = aggregateState(capabilities, loading);
    const loaded = capabilities.reduce((sum, capability) => sum + (capability.itemCount ?? 0), 0);
    const blocking = capabilities.find((capability) => capability.status === 'error'
      || (capability.status === 'forbidden' && !isOptionalFamily(capability.family)));
    const partial = capabilities.find((capability) => capability.status === 'partial');
    const unsupported = capabilities.filter((capability) => capability.status === 'unsupported'
      && !isOptionalFamily(capability.family));
    const skipped = capabilities.find((capability) => capability.status === 'not-started');

    let detail = 'Waiting for the inventory snapshot.';
    if (state === 'loading') detail = `Checking ${stage.families.map(humanizeResource).join(', ')}...`;
    else if (loading && !partial) detail = `Refreshing ${stage.families.map(humanizeResource).join(', ')}; ${loaded} loaded so far.`;
    else if (blocking) detail = resourceStatusMessage(blocking);
    else if (unsupported.length === capabilities.length && capabilities.length > 0) {
      detail = resourceStatusMessage(unsupported[0]!);
    } else if (unsupported.length > 0) {
      detail = `${unsupported.length} ${unsupported.length === 1 ? 'family' : 'families'} unavailable for this org.`;
    } else if (partial) detail = resourceStatusMessage(partial);
    else if (skipped) detail = resourceStatusMessage(skipped);
    else if (capabilities.length > 0) detail = `${loaded} ${loaded === 1 ? 'item' : 'items'} across ${stage.families.map(humanizeResource).join(', ')}.`;

    return { id: stage.id, label: stage.label, state, detail };
  });
}

export function hasDegradedResources(inventory: InventorySnapshot): boolean {
  return inventory.capabilities.some((capability) => {
    if (capability.status === 'error' || capability.status === 'partial') return true;
    // Optional unsupported/forbidden never degrade a healthy org's core.
    if (isOptionalFamily(capability.family)) return false;
    return capability.status === 'forbidden' || capability.status === 'unsupported';
  });
}

export function retryableFamilyCount(inventory: InventorySnapshot): number {
  return inventory.capabilities.filter((capability) => capability.status === 'error').length;
}

/** Resume clears transient failures only; forbidden/unsupported are org facts. */
export function resumableProgressFamilies(inventory: InventorySnapshot): number {
  return inventory.progress?.families.filter((family) =>
    family.status === 'failed'
    && (family.errorStatus === undefined || family.errorStatus === 'error'),
  ).length ?? 0;
}

const RESUMABLE_GAP_CODES = new Set(['DISCOVERY_DEADLINE', 'DISCOVERY_INTERRUPTED']);

/**
 * Deadline and interruption warnings can accompany a terminal `complete`
 * progress state. Without this check the rows look finished while the missing
 * tail has no recovery action at all.
 */
export function hasResumableDiscoveryGap(inventory: InventorySnapshot): boolean {
  return inventory.warnings.some((warning) =>
    RESUMABLE_GAP_CODES.has(warning.code) && warning.severity !== 'info');
}
