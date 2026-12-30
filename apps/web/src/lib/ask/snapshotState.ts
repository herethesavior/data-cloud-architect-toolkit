import type { InventorySnapshot, LiveKind, ResourceFamily } from '@dcat/core';
import { data360NotEnabled, humanizeResource } from '../resourceStatus.ts';
import type { WorkspaceContext } from '../workspace.ts';

/**
 * How much of the org the assistant can see right now. Everything it says about
 * "what exists" depends on this: a name missing from a snapshot that is still
 * loading may simply not have arrived yet.
 */
export type AskPhase =
  /** No org is selected. */
  | 'no-org'
  /** An org is selected but no snapshot has arrived yet. */
  | 'discovering'
  /** Some metadata has arrived and more is on its way. */
  | 'loading'
  /** Loading has finished, but some metadata could not be read in full. */
  | 'partial'
  /** Loading has finished and the org has no Data 360 objects. */
  | 'empty'
  /** Data 360 is switched off for this org or user. */
  | 'not-enabled'
  /** Loading failed before anything arrived. */
  | 'error'
  | 'complete';

export interface UnreadableFamily {
  family: ResourceFamily;
  label: string;
  status: 'forbidden' | 'unsupported';
}

export interface AskInventoryState {
  phase: AskPhase;
  /** Families that have finished loading, out of the families being tracked. */
  doneFamilies: number;
  totalFamilies: number;
  /** Families whose rows may still be missing, as plain words ("DMOs", "Data Streams"). */
  pending: string[];
  pendingFamilies: ResourceFamily[];
  /** Families this user cannot read, or the org does not offer. A live lookup would fail the same way. */
  unreadable: UnreadableFamily[];
  generatedAt: string | null;
  /** Why loading stopped, when it did. */
  message: string | null;
}

/** The family whose rows a live lookup of this kind stands in for. */
export const LIVE_FAMILY: Record<LiveKind, ResourceFamily> = {
  dmo: 'dmos',
  dlo: 'dlos',
  stream: 'data-streams',
  insight: 'calculated-insights',
  segment: 'segments',
  'mappings-for-dmo': 'mappings',
  relationships: 'dmos',
};

const EMPTY_STATE: AskInventoryState = {
  phase: 'discovering',
  doneFamilies: 0,
  totalFamilies: 0,
  pending: [],
  pendingFamilies: [],
  unreadable: [],
  generatedAt: null,
  message: null,
};

function isEmptyOrg(inventory: InventorySnapshot): boolean {
  return inventory.dlos.length === 0
    && inventory.dmos.length === 0
    && inventory.dataStreams.length === 0
    && inventory.dataTransforms.length === 0
    && (inventory.calculatedInsights ?? []).length === 0
    && (inventory.segments ?? []).length === 0;
}

export interface AskStateInput {
  /** Whether an org is selected at all. */
  hasContext: boolean;
  /** Why the inventory query failed, when it did. */
  error?: string | null;
}

/**
 * Describe what the assistant can see. Pure: the same snapshot always gives the
 * same answer, so it is safe to recompute on every batch and on every tool call.
 */
export function askInventoryState(inventory: InventorySnapshot | null, input: AskStateInput): AskInventoryState {
  if (!input.hasContext) return { ...EMPTY_STATE, phase: 'no-org' };
  // The placeholder snapshot (no generation time) stands for "nothing has arrived yet".
  if (!inventory || inventory.generatedAt === '') {
    return input.error ? { ...EMPTY_STATE, phase: 'error', message: input.error } : { ...EMPTY_STATE };
  }

  const unreadable: UnreadableFamily[] = inventory.capabilities.flatMap((capability) =>
    (capability.status === 'forbidden' || capability.status === 'unsupported') && capability.family !== 'api-versions'
      ? [{ family: capability.family as ResourceFamily, label: humanizeResource(capability.family), status: capability.status }]
      : []);
  const unreadableSet = new Set<string>(unreadable.map((entry) => entry.family));

  const progress = inventory.progress;
  const tracked = (progress?.families ?? []).filter((family) => family.status !== 'skipped');
  const done = tracked.filter((family) => family.status === 'complete');
  const notDone = tracked.filter((family) => family.status !== 'complete' && !unreadableSet.has(family.family));
  // A family can also be incomplete without progress info (an older snapshot): the capability says so.
  const partialByCapability = inventory.capabilities
    .filter((capability) => (capability.status === 'partial' || capability.status === 'error') && capability.family !== 'api-versions')
    .map((capability) => capability.family as ResourceFamily);
  const pendingFamilies = [...new Set<ResourceFamily>([
    ...notDone.map((family) => family.family),
    ...partialByCapability.filter((family) => !unreadableSet.has(family)),
  ])];
  const base = {
    doneFamilies: done.length,
    totalFamilies: tracked.length,
    pending: pendingFamilies.map((family) => humanizeResource(family)),
    pendingFamilies,
    unreadable,
    generatedAt: inventory.generatedAt,
    message: progress?.state === 'failed' ? (progress.message ?? 'Loading stopped before it finished.') : null,
  };

  if (data360NotEnabled(inventory)) return { ...base, phase: 'not-enabled' };
  if (progress?.state === 'running') return { ...base, phase: 'loading' };
  // Nothing here because this user may not read it is not an empty org: say partial, not "no objects".
  if (isEmptyOrg(inventory) && pendingFamilies.length === 0 && unreadable.length === 0) return { ...base, phase: 'empty' };
  if (pendingFamilies.length > 0 || unreadable.length > 0 || progress?.state === 'failed' || progress?.state === 'partial') return { ...base, phase: 'partial' };
  return { ...base, phase: 'complete' };
}

/**
 * Whether a missing record could still arrive, so a live read is worth its
 * seconds. False once the family is fully loaded (the record truly is not
 * there) and false when this user cannot read the family at all.
 */
export function mayStillArrive(state: AskInventoryState, family: ResourceFamily): boolean {
  if (state.unreadable.some((entry) => entry.family === family)) return false;
  if (state.phase === 'discovering') return true;
  return state.pendingFamilies.includes(family);
}

/** Whether the snapshot can be trusted to list everything of a kind. */
export function isListComplete(state: AskInventoryState, family: ResourceFamily): boolean {
  return state.phase !== 'discovering' && !state.pendingFamilies.includes(family) && !state.unreadable.some((entry) => entry.family === family);
}

/** An empty, schema-shaped snapshot for the moments before the first batch arrives. */
export function placeholderSnapshot(context: WorkspaceContext): InventorySnapshot {
  return {
    org: {
      alias: context.alias ?? 'org',
      username: null,
      orgId: context.orgId,
      environment: context.environment === 'demo' ? 'unknown' : context.environment,
      connectedStatus: 'Connected',
      isDefault: false,
      isDevHub: false,
      source: 'salesforce-cli',
    },
    apiVersion: null,
    generatedAt: '',
    mode: context.mode,
    capabilities: [],
    dataSpaces: [],
    dlos: [],
    dmos: [],
    mappings: [],
    dataStreams: [],
    dataTransforms: [],
    calculatedInsights: [],
    segments: [],
    activations: [],
    activationTargets: [],
    identityResolutions: [],
    dataGraphs: [],
    dataActions: [],
    dataActionTargets: [],
    relationships: [],
    warnings: [],
  };
}

/** One plain sentence for the state, for the Ask panel and the model's orientation line. */
export function describeLoading(state: AskInventoryState): string | null {
  switch (state.phase) {
    case 'discovering':
      return 'The inventory has not started to arrive yet.';
    case 'loading':
      return state.totalFamilies > 0
        ? `Still loading: ${state.doneFamilies} of ${state.totalFamilies} types of metadata are in.`
        : 'Still loading the inventory.';
    default:
      return null;
  }
}
