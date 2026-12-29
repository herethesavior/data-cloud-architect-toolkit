import { MarkerType, Position } from '@xyflow/react';
import type { Edge, Node } from '@xyflow/react';
import type { FieldHop, FieldHopKind, FieldRef, FieldTrace } from '@dcat/exporters';

export interface FieldFlowNodeData extends Record<string, unknown> {
  object: string;
  field: string;
  kind: FieldRef['kind'];
  role: 'start' | 'upstream' | 'downstream';
  /** Why the trace ends here, when it does. */
  stopReason: string | null;
}

export interface FieldFlowEdgeData extends Record<string, unknown> {
  hopId: string;
  confidence: FieldHop['confidence'];
}

export type FieldFlowNode = Node<FieldFlowNodeData, 'fieldRef'>;
export type FieldFlowEdge = Edge<FieldFlowEdgeData, 'smoothstep'>;

export const FIELD_NODE_WIDTH = 232;
export const FIELD_NODE_HEIGHT = 78;
const COLUMN_STEP = 360;
const ROW_STEP = 104;

export const FIELD_HOP_WORDS: Record<FieldHopKind, string> = {
  passthrough: 'Copied as is',
  rename: 'Renamed',
  derived: 'Calculated',
  aggregate: 'Summarised',
  used: 'Used as input',
};

export function fieldRefId(ref: Pick<FieldRef, 'object' | 'field'>): string {
  return `${ref.object.trim().toLowerCase()}|${ref.field.trim().toLowerCase()}`;
}

function hopLabel(hop: FieldHop): string {
  const carrier = { mapping: 'Mapping', transform: 'Transform', insight: 'Insight', segment: 'Segment rule' }[hop.via];
  return `${carrier} · ${FIELD_HOP_WORDS[hop.kind]}`;
}

/**
 * Deterministic left-to-right layout: upstream fields in columns to the left of
 * the traced field, downstream to the right, so data always flows rightwards.
 * No layout library and no DOM measuring, so the result is stable and testable.
 */
export function buildFieldTraceFlow(trace: FieldTrace): { nodes: FieldFlowNode[]; edges: FieldFlowEdge[] } {
  const levels = new Map<string, number>([[fieldRefId(trace.start), 0]]);
  const refs = new Map(trace.refs.map((ref) => [fieldRefId(ref), ref]));

  for (const hop of trace.hops) {
    const other = hop.direction === 'upstream' ? hop.from : hop.to;
    const id = fieldRefId(other);
    const level = hop.direction === 'upstream' ? -hop.distance : hop.distance;
    const existing = levels.get(id);
    if (existing === undefined || Math.abs(level) < Math.abs(existing)) levels.set(id, level);
    if (!refs.has(id)) refs.set(id, other);
  }

  const stopReasons = new Map<string, string[]>();
  for (const stop of trace.stops) {
    const id = fieldRefId(stop.ref);
    stopReasons.set(id, [...(stopReasons.get(id) ?? []), stop.reason]);
  }

  const columns = new Map<number, string[]>();
  for (const [id, level] of levels) columns.set(level, [...(columns.get(level) ?? []), id]);

  const nodes: FieldFlowNode[] = [];
  for (const [level, ids] of columns) {
    const sorted = ids.sort((a, b) => {
      const left = refs.get(a)!;
      const right = refs.get(b)!;
      return left.object.localeCompare(right.object) || left.field.localeCompare(right.field);
    });
    sorted.forEach((id, index) => {
      const ref = refs.get(id)!;
      nodes.push({
        id,
        type: 'fieldRef',
        position: { x: level * COLUMN_STEP, y: (index - (sorted.length - 1) / 2) * ROW_STEP },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        width: FIELD_NODE_WIDTH,
        height: FIELD_NODE_HEIGHT,
        data: {
          object: ref.object,
          field: ref.field,
          kind: ref.kind,
          role: level === 0 ? 'start' : level < 0 ? 'upstream' : 'downstream',
          // The traced field's own stops are listed under the diagram; marking
          // it "ends here" would read as if the trace ended before it began.
          stopReason: level === 0 ? null : stopReasons.get(id)?.join(' ') ?? null,
        },
      });
    });
  }

  const seen = new Set<string>();
  const edges: FieldFlowEdge[] = [];
  for (const hop of trace.hops) {
    if (seen.has(hop.id)) continue;
    seen.add(hop.id);
    const exact = hop.confidence === 'exact';
    edges.push({
      id: hop.id,
      type: 'smoothstep',
      source: fieldRefId(hop.from),
      target: fieldRefId(hop.to),
      label: hopLabel(hop),
      labelBgPadding: [6, 3],
      labelBgBorderRadius: 4,
      labelStyle: { fontSize: 12, fill: 'var(--color-ink-soft)' },
      labelBgStyle: { fill: 'var(--color-surface)', fillOpacity: 0.95 },
      markerEnd: { type: MarkerType.ArrowClosed, color: exact ? 'var(--color-brand)' : 'var(--color-warning)' },
      style: {
        stroke: exact ? 'var(--color-brand)' : 'var(--color-warning)',
        strokeWidth: 1.6,
        strokeDasharray: exact ? undefined : '7 5',
      },
      data: { hopId: hop.id, confidence: hop.confidence },
    });
  }

  return { nodes, edges };
}
