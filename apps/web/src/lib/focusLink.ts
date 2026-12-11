import type { DataMapping, InventorySnapshot, ResourceFamily } from '@dcat/core';
import type { ImpactItem, LineageEdge, LineageNode } from '@dcat/exporters';
import { isFamilyLoading } from './inventoryDisplay.ts';
import { streamRowKey } from './streamDetail.ts';
import { sameName } from './inventory.ts';
import type { FocusKind, FocusObject } from './objectDetail.ts';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';

/** One query parameter carries every cross-family selection across a navigation. */
export const FOCUS_QUERY_PARAM = 'focus';

const FOCUS_KINDS: FocusKind[] = [
  'data-space',
  'dlo',
  'dmo',
  'stream',
  'transform',
  'mapping',
  'relationship',
  'insight',
  'segment',
  'activation',
  'activation-target',
  'identity-resolution',
  'data-graph',
  'data-action',
  'data-action-target',
  'lineage-node',
  'lineage-edge',
];

/** Node-kind prefix in a lineage node id -> focus kind for the owning record. */
const NODE_KIND_BY_PREFIX: Record<string, FocusKind> = {
  segment: 'segment',
  activation: 'activation',
  target: 'activation-target',
  identity: 'identity-resolution',
  graph: 'data-graph',
  dataaction: 'data-action',
  actiontarget: 'data-action-target',
  insight: 'insight',
};

/** Edge-id prefix -> focus kind of the record that owns the edge. */
const EDGE_OWNER_BY_PREFIX: Record<string, FocusKind> = {
  'segment-source': 'segment',
  'activation-segment': 'activation',
  'activation-target': 'activation',
  'identity-input': 'identity-resolution',
  'identity-output': 'identity-resolution',
  'graph-input': 'data-graph',
  'action-source': 'data-action',
  'action-graph': 'data-action',
  'action-target': 'data-action',
  'insight-input': 'insight',
};

const FOCUS_KIND_SET = new Set<string>(FOCUS_KINDS);

/** Legacy endpoint-only key: lineage/impact edge ids for unnamed mappings use this form. */
export function mappingLegacyFocusKey(mapping: DataMapping): string {
  return `${mapping.sourceObject}:${mapping.targetObject}`;
}

function mappingFieldFingerprint(mapping: DataMapping): string {
  const fields = mapping.fieldMappings.map((field) => JSON.stringify(field)).join('|');
  let hash = 0x811c9dc5;
  for (let index = 0; index < fields.length; index += 1) {
    hash ^= fields.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Stable key shared by the mapping explorer, lineage, and impact results.
 * Unnamed mappings sharing endpoints are told apart by a field-map
 * fingerprint (mirroring the merge row identity), so palette results,
 * expansion state, and deep links open the exact mapping clicked.
 */
export function mappingFocusKey(mapping: DataMapping): string {
  const named = mapping.apiName?.trim();
  return named || `${mappingLegacyFocusKey(mapping)}:${mappingFieldFingerprint(mapping)}`;
}

/** The family that owns a focus target. Every cross-link uses this mapping. */
export function pageForFocus(focus: FocusObject): Page {
  if (focus.kind === 'data-space') return 'data-spaces';
  if (focus.kind === 'dlo') return 'dlos';
  if (focus.kind === 'dmo') return 'dmos';
  if (focus.kind === 'stream') return 'data-streams';
  if (focus.kind === 'transform') return 'data-transforms';
  if (focus.kind === 'mapping') return 'mappings';
  if (focus.kind === 'relationship') return 'erd';
  if (focus.kind === 'insight' || focus.kind === 'segment' || focus.kind === 'activation'
    || focus.kind === 'activation-target' || focus.kind === 'identity-resolution'
    || focus.kind === 'data-graph' || focus.kind === 'data-action'
    || focus.kind === 'data-action-target') return 'audiences';
  return 'lineage';
}

export function encodeFocus(focus: FocusObject): string {
  return `${focus.kind}:${focus.apiName}`;
}

export function decodeFocus(value: string | null): FocusObject | null {
  if (!value) return null;
  const separator = value.indexOf(':');
  if (separator <= 0) return null;
  const kind = value.slice(0, separator);
  const apiName = value.slice(separator + 1);
  if (!FOCUS_KIND_SET.has(kind) || !apiName.trim()) return null;
  return { kind: kind as FocusKind, apiName };
}

export function readFocus(search = window.location.search): FocusObject | null {
  return decodeFocus(new URLSearchParams(search).get(FOCUS_QUERY_PARAM));
}

/** A plain href still opens the exact item in a new tab or via a modified click. */
export function focusHref(page: Page, focus: FocusObject): string {
  const params = new URLSearchParams();
  params.set(FOCUS_QUERY_PARAM, encodeFocus(focus));
  return `${pagePath(page)}?${params.toString()}`;
}

const NODE_PREFIXES = [
  'connector:', 'stream:', 'dlo:', 'transform:', 'dmo:', 'external:',
  'segment:', 'activation:', 'target:', 'identity:', 'graph:', 'dataaction:', 'actiontarget:', 'insight:',
];
const EDGE_PREFIXES = [
  'ingest:', 'mapping:', 'transform-input:', 'transform-output:', 'relationship:',
  'segment-source:', 'activation-segment:', 'activation-target:',
  'identity-input:', 'identity-output:', 'graph-input:',
  'action-source:', 'action-graph:', 'action-target:', 'insight-input:',
];

function startsWithAny(value: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => value.startsWith(prefix));
}

/** Focus the graph step behind a selected lineage node, when it has a family. */
export function focusForLineageNode(node: LineageNode): FocusObject | null {
  if (node.kind === 'dlo' || node.kind === 'dmo') return { kind: node.kind, apiName: node.apiName };
  if (node.kind === 'stream') {
    // Graph nodes merge duplicate API names, but the entity still carries
    // the exact stream — key the focus by it so the explorer opens this one.
    const entity = node.entity?.kind === 'stream' ? node.entity.value : null;
    const apiName = entity && 'sourceConnector' in entity ? streamRowKey(entity) : node.apiName;
    return { kind: 'stream', apiName };
  }
  if (node.kind === 'transform') return { kind: 'transform', apiName: node.apiName };
  const mapped = NODE_KIND_BY_PREFIX[node.kind];
  return mapped ? { kind: mapped, apiName: node.apiName } : null;
}

/** Parse an owner record focus from a lineage/impact edge id, when unambiguous. */
function focusForEdgeId(edgeId: string): FocusObject | null {
  for (const [prefix, kind] of Object.entries(EDGE_OWNER_BY_PREFIX)) {
    if (!edgeId.startsWith(`${prefix}:`)) continue;
    const owner = edgeId.slice(prefix.length + 1).split(':')[0];
    return owner ? { kind, apiName: owner } : null;
  }
  return null;
}

/** Focus the owning record for a selected lineage edge. */
export function focusForLineageEdge(edge: LineageEdge): FocusObject | null {
  if (edge.kind === 'mapping') return { kind: 'mapping', apiName: edge.id.replace(/^mapping:/, '') };
  if (edge.kind === 'relationship') return { kind: 'relationship', apiName: edge.id.replace(/^relationship:/, '') };
  if (edge.kind === 'ingestion') {
    const [stream, second] = edge.id.slice('ingest:'.length).split(':');
    if (!stream) return null;
    // Duplicate stream API names are told apart by the segment the edge
    // carries: the target DLO, or the connector on the source edge.
    if (second === 'source') {
      const connector = edge.source.startsWith('connector:') ? edge.source.slice('connector:'.length) : '';
      return { kind: 'stream', apiName: `${stream}|${connector}|` };
    }
    return { kind: 'stream', apiName: second ? `${stream}||${second}` : stream };
  }
  const transform = /^transform-(?:input|output):([^:]+):/.exec(edge.id);
  if (transform?.[1]) return { kind: 'transform', apiName: transform[1] };
  return focusForEdgeId(edge.id);
}

/** Focus the lineage node or edge that explains an impact result. */
export function lineageFocusForImpactItem(item: ImpactItem): FocusObject | null {
  if (item.kind === 'gap') {
    if (item.id.startsWith('gap:stream-target:')) {
      return { kind: 'lineage-node', apiName: `stream:${item.id.slice('gap:stream-target:'.length)}` };
    }
    if (item.id.startsWith('gap:orphan:')) {
      return { kind: 'lineage-node', apiName: item.id.slice('gap:orphan:'.length) };
    }
    const edgeId = item.id.startsWith('gap:') ? item.id.slice('gap:'.length) : '';
    return startsWithAny(edgeId, EDGE_PREFIXES) ? { kind: 'lineage-edge', apiName: edgeId } : null;
  }
  if (startsWithAny(item.id, NODE_PREFIXES)) return { kind: 'lineage-node', apiName: item.id };
  if (startsWithAny(item.id, EDGE_PREFIXES)) return { kind: 'lineage-edge', apiName: item.id };
  return null;
}

/**
 * The record to open from an impact result. Mapping, transform, stream, and
 * relationship groups point at the edge that represents that record.
 */
export function focusForImpactItem(item: ImpactItem): FocusObject | null {
  if (item.kind === 'gap') return null;
  if (item.explorer === 'dlos') return { kind: 'dlo', apiName: item.id.replace(/^dlo:/, '') };
  if (item.explorer === 'dmos') return { kind: 'dmo', apiName: item.id.replace(/^dmo:/, '') };
  if (item.explorer === 'data-streams') {
    if (item.id.startsWith('stream:')) return { kind: 'stream', apiName: item.id.slice('stream:'.length) };
    if (item.id.startsWith('ingest:')) {
      const [stream, target] = item.id.slice('ingest:'.length).split(':');
      if (!stream) return null;
      if (target === 'source') {
        const source = item.steps[0]?.source ?? '';
        const connector = source.startsWith('connector:') ? source.slice('connector:'.length) : '';
        return { kind: 'stream', apiName: `${stream}|${connector}|` };
      }
      return { kind: 'stream', apiName: target ? `${stream}||${target}` : stream };
    }
    return null;
  }
  if (item.explorer === 'data-transforms') {
    if (item.id.startsWith('transform:')) return { kind: 'transform', apiName: item.id.slice('transform:'.length) };
    const transform = /^transform-(?:input|output):([^:]+):/.exec(item.id);
    return transform?.[1] ? { kind: 'transform', apiName: transform[1] } : null;
  }
  if (item.explorer === 'mappings') return { kind: 'mapping', apiName: item.id.replace(/^mapping:/, '') };
  if (item.explorer === 'erd') return { kind: 'relationship', apiName: item.id.replace(/^relationship:/, '') };
  if (item.explorer === 'audiences') {
    for (const [prefix, kind] of Object.entries(NODE_KIND_BY_PREFIX)) {
      if (item.id.startsWith(`${prefix}:`)) return { kind, apiName: item.id.slice(prefix.length + 1) };
    }
    return focusForEdgeId(item.id);
  }
  return null;
}

/** Case-insensitive match for API names and ids that came from metadata. */
export function sameFocusKey(left: string | null | undefined, right: string | null | undefined): boolean {
  return sameName(left, right);
}

/** Families whose batches can still deliver the record a focus target names. */
export function familiesForFocusKind(kind: FocusKind): readonly ResourceFamily[] {
  if (kind === 'data-space') return ['data-spaces'];
  if (kind === 'dlo') return ['dlos'];
  if (kind === 'stream') return ['data-streams'];
  if (kind === 'transform') return ['data-transforms'];
  if (kind === 'mapping') return ['mappings'];
  if (kind === 'insight') return ['calculated-insights'];
  if (kind === 'segment') return ['segments'];
  if (kind === 'activation') return ['activations'];
  if (kind === 'activation-target') return ['activation-targets'];
  if (kind === 'identity-resolution') return ['identity-resolutions'];
  if (kind === 'data-graph') return ['data-graphs'];
  if (kind === 'data-action') return ['data-actions'];
  if (kind === 'data-action-target') return ['data-action-targets'];
  // Relationships are derived from DMOs; lineage steps can come from any family,
  // and optional families only start after the core settles — a lineage focus
  // must stay pending until they have had their chance to arrive.
  if (kind === 'relationship' || kind === 'dmo') return ['dmos'];
  return [
    'dlos', 'dmos', 'mappings', 'data-streams', 'data-transforms',
    'calculated-insights', 'segments', 'activations', 'activation-targets',
    'identity-resolutions', 'data-graphs', 'data-actions', 'data-action-targets',
  ];
}

/**
 * Progressive snapshots become query successes before their batches finish.
 * A focus target may simply not have arrived yet, so explorers must keep the
 * request pending while its family loads instead of discarding it.
 */
export function focusFamilyPending(
  inventory: InventorySnapshot | null | undefined,
  families: readonly ResourceFamily[],
): boolean {
  return Boolean(inventory && families.some((family) => isFamilyLoading(inventory, family)));
}

/** Honest explanation when a settled snapshot genuinely has no such record. */
export function focusNotFoundMessage(focus: FocusObject): string {
  const displayName = focus.kind === 'stream' ? focus.apiName.split('|')[0] : focus.apiName;
  return `Opened from link, but ${displayName} isn't in the current snapshot. `
    + 'It may belong to another org, or loading stopped before it arrived.';
}
