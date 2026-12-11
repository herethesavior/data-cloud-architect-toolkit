import type { TransformVisualDefinition, TransformVisualNode } from '@dcat/core';
import { MarkerType, Position } from '@xyflow/react';
import type { Edge, Node } from '@xyflow/react';

export interface TransformFlowNodeData extends Record<string, unknown> {
  label: string;
  type: string | null;
  action: string | null;
  description: string | null;
  fieldCount: number | null;
  sourceCount: number | null;
  summary: string[];
}

export type TransformFlowNode = Node<TransformFlowNodeData, 'transformStep'>;
export type TransformFlowEdge = Edge<Record<string, unknown>, 'smoothstep'>;

/** Fixed card width rendered by TransformNode.tsx; layout reserves this much per step. */
export const TRANSFORM_NODE_WIDTH = 208;

/** Clear channel left between a source card and its target for the arrow. */
const TRANSFORM_EDGE_GAP = 80;
/** Minimum clear space between two cards that share a row or column. */
const TRANSFORM_GAP_X = 56;
const TRANSFORM_GAP_Y = 36;

/**
 * Conservative rendered-height estimate for a step card: vertical padding,
 * the kind row, the wrapping label, an optional two-line description, and
 * one single-line row per summary item, plus slack for borders. Layout uses
 * the estimate so cards never need to measure before they can be placed
 * without overlap.
 */
export function transformNodeHeight(node: Pick<TransformVisualNode, 'label' | 'description' | 'summary'>): number {
  const labelLines = Math.max(1, Math.ceil(node.label.length / 24));
  let height = 24 + 16 + 6 + labelLines * 20;
  if (node.description) height += 4 + 2 * 16;
  if (node.summary.length > 0) height += 8 + 8 + node.summary.length * 18;
  return height + 6;
}

interface PlacedStep {
  id: string;
  x: number;
  y: number;
  height: number;
}

/**
 * Salesforce's own canvas coordinates routinely place the wide step cards
 * closer than their rendered width (columns ~140px apart against 208px
 * cards), which hides connectors under the next card. Keep the source
 * arrangement whenever it already reads cleanly; otherwise push steps only
 * right or down — edge targets first (so flow stays left-to-right with a
 * visible arrow channel), then any remaining overlapping pair — until no
 * two cards overlap. Pushes are monotonic and pass-bounded, so even a
 * cyclic definition terminates. Running this in the web layer (rather than
 * only in the parser) also fixes demo fixtures and inventory snapshots
 * cached by earlier versions.
 */
function resolveStepPositions(definition: TransformVisualDefinition): PlacedStep[] {
  const placed: PlacedStep[] = definition.nodes.map((node) => ({
    id: node.id,
    x: Number.isFinite(node.left) ? node.left : 0,
    y: Number.isFinite(node.top) ? node.top : 0,
    height: transformNodeHeight(node),
  }));
  const byId = new Map(placed.map((step) => [step.id, step]));
  const nodeIds = new Set(byId.keys());

  const edges = definition.edges.filter(
    (edge) => edge.source !== edge.target && nodeIds.has(edge.source) && nodeIds.has(edge.target),
  );
  const edgePairs = new Set(edges.map((edge) => `${edge.source}->${edge.target}`));

  const maxPasses = placed.length * 3 + 6;
  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = false;

    for (const edge of edges) {
      const source = byId.get(edge.source)!;
      const target = byId.get(edge.target)!;
      const minX = source.x + TRANSFORM_NODE_WIDTH + TRANSFORM_EDGE_GAP;
      if (target.x < minX) {
        target.x = minX;
        moved = true;
      }
    }

    const ordered = [...placed].sort((a, b) =>
      a.x - b.x || a.y - b.y || a.id.localeCompare(b.id));
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const a = ordered[i]!;
        const b = ordered[j]!;
        const overlaps = a.x < b.x + TRANSFORM_NODE_WIDTH + TRANSFORM_GAP_X
          && b.x < a.x + TRANSFORM_NODE_WIDTH + TRANSFORM_GAP_X
          && a.y < b.y + b.height + TRANSFORM_GAP_Y
          && b.y < a.y + a.height + TRANSFORM_GAP_Y;
        if (!overlaps) continue;
        if (edgePairs.has(`${a.id}->${b.id}`)) {
          b.x = a.x + TRANSFORM_NODE_WIDTH + TRANSFORM_GAP_X;
        } else if (edgePairs.has(`${b.id}->${a.id}`)) {
          a.x = b.x + TRANSFORM_NODE_WIDTH + TRANSFORM_GAP_X;
        } else {
          const pushRight = a.x + TRANSFORM_NODE_WIDTH + TRANSFORM_GAP_X - b.x;
          const pushDown = a.y + a.height + TRANSFORM_GAP_Y - b.y;
          if (pushDown < pushRight) {
            b.y = a.y + a.height + TRANSFORM_GAP_Y;
          } else {
            b.x = a.x + TRANSFORM_NODE_WIDTH + TRANSFORM_GAP_X;
          }
        }
        moved = true;
      }
    }

    if (!moved) break;
  }

  return placed;
}

export function buildTransformFlow(definition: TransformVisualDefinition): {
  nodes: TransformFlowNode[];
  edges: TransformFlowEdge[];
} {
  const placedById = new Map(resolveStepPositions(definition).map((step) => [step.id, step]));
  const nodes = definition.nodes.map((node) => {
    const placed = placedById.get(node.id)!;
    return {
      id: node.id,
      type: 'transformStep' as const,
      position: { x: placed.x, y: placed.y },
      initialWidth: TRANSFORM_NODE_WIDTH,
      initialHeight: placed.height,
      data: {
        label: node.label,
        type: node.type ?? null,
        action: node.action ?? null,
        description: node.description ?? null,
        fieldCount: node.fieldCount ?? null,
        sourceCount: node.sourceCount ?? null,
        summary: node.summary,
      },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
    };
  });

  const edges = definition.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'smoothstep' as const,
    label: edge.label ?? undefined,
    markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--color-brand)' },
    style: { stroke: 'var(--color-brand)', strokeWidth: 1.5 },
    labelStyle: { fill: 'var(--color-ink-soft)', fontSize: 11 },
  }));

  return { nodes, edges };
}
