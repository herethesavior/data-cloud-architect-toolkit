import type { DataMapping, InventorySnapshot, ResourceFamily } from '@dcat/core';
import type { ImpactItem, LineageEdge, LineageNode } from '@dcat/exporters';
import { isFamilyLoading } from './inventoryDisplay.ts';
import { sameName } from './inventory.ts';
import type { FocusKind, FocusObject } from './objectDetail.ts';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';

/** One query parameter carries every cross-family selection across a navigation. */
export const FOCUS_QUERY_PARAM = 'focus';

const FOCUS_KINDS: FocusKind[] = [
  'dlo',
  'dmo',
  'stream',
  'transform',
  'mapping',
  'relationship',
  'lineage-node',
  'lineage-edge',
];

const FOCUS_KIND_SET = new Set<string>(FOCUS_KINDS);

/** Stable key shared by the mapping explorer, lineage, and impact results. */
export function mappingFocusKey(mapping: DataMapping): string {
  return mapping.apiName?.trim() || `${mapping.sourceObject}:${mapping.targetObject}`;
}

/** The family that owns a focus target. Every cross-link uses this mapping. */
export function pageForFocus(focus: FocusObject): Page {
  if (focus.kind === 'dlo') return 'dlos';
  if (focus.kind === 'dmo') return 'dmos';
  if (focus.kind === 'stream') return 'data-streams';
  if (focus.kind === 'transform') return 'data-transforms';
  if (focus.kind === 'mapping') return 'mappings';
  if (focus.kind === 'relationship') return 'erd';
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

const NODE_PREFIXES = ['connector:', 'stream:', 'dlo:', 'transform:', 'dmo:', 'external:'];
const EDGE_PREFIXES = ['ingest:', 'mapping:', 'transform-input:', 'transform-output:', 'relationship:'];

function startsWithAny(value: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => value.startsWith(prefix));
}

/** Focus the graph step behind a selected lineage node, when it has a family. */
export function focusForLineageNode(node: LineageNode): FocusObject | null {
  if (node.kind === 'dlo' || node.kind === 'dmo') return { kind: node.kind, apiName: node.apiName };
  if (node.kind === 'stream') return { kind: 'stream', apiName: node.apiName };
  if (node.kind === 'transform') return { kind: 'transform', apiName: node.apiName };
  return null;
}

/** Focus the owning record for a selected lineage edge. */
export function focusForLineageEdge(edge: LineageEdge): FocusObject | null {
  if (edge.kind === 'mapping') return { kind: 'mapping', apiName: edge.id.replace(/^mapping:/, '') };
  if (edge.kind === 'relationship') return { kind: 'relationship', apiName: edge.id.replace(/^relationship:/, '') };
  if (edge.kind === 'ingestion') {
    const stream = edge.id.slice('ingest:'.length).split(':')[0];
    return stream ? { kind: 'stream', apiName: stream } : null;
  }
  const transform = /^transform-(?:input|output):([^:]+):/.exec(edge.id);
  return transform?.[1] ? { kind: 'transform', apiName: transform[1] } : null;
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
      const stream = item.id.slice('ingest:'.length).split(':')[0];
      return stream ? { kind: 'stream', apiName: stream } : null;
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
  return null;
}

/** Case-insensitive match for API names and ids that came from metadata. */
export function sameFocusKey(left: string | null | undefined, right: string | null | undefined): boolean {
  return sameName(left, right);
}

/** Families whose batches can still deliver the record a focus target names. */
export function familiesForFocusKind(kind: FocusKind): readonly ResourceFamily[] {
  if (kind === 'dlo') return ['dlos'];
  if (kind === 'stream') return ['data-streams'];
  if (kind === 'transform') return ['data-transforms'];
  if (kind === 'mapping') return ['mappings'];
  // Relationships are derived from DMOs; lineage steps can come from any family.
  if (kind === 'relationship' || kind === 'dmo') return ['dmos'];
  return ['dlos', 'dmos', 'mappings', 'data-streams', 'data-transforms'];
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
  return `Opened from link, but ${focus.apiName} isn't in the current snapshot. `
    + 'It may belong to another org, or loading stopped before it arrived.';
}
