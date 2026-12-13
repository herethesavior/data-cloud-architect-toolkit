import dagre from '@dagrejs/dagre';
import type {
  LineageConfidence,
  LineageGraph,
  LineageLayoutDirection,
  LineageNeighborhood,
  LineageNodeKind,
} from '@dcat/exporters';
import { LINEAGE_NODE_SOFT_LIMIT } from '@dcat/exporters';
import { isNamePatternActive, matchesNamePattern } from './graphNameFilter.ts';
import type { NamePatternFilter } from './graphNameFilter.ts';
import { MarkerType, Position } from '@xyflow/react';
import type { Edge, Node } from '@xyflow/react';

export interface LineageFlowNodeData extends Record<string, unknown> {
  label: string;
  apiName: string;
  subtitle: string;
  kind: LineageNodeKind;
  dataSpace: string | null;
  status: string | null;
  degree: number;
  direction: LineageLayoutDirection;
  dimmed: boolean;
  onPath: boolean;
  unresolved: boolean;
}

export interface LineageFlowEdgeData extends Record<string, unknown> {
  kind: string;
  confidence: LineageConfidence;
  label: string;
  detail: string;
  relationshipCertainty: 'confirmed' | 'inferred' | 'unknown' | null;
  fieldCount: number;
}

export type LineageFlowNode = Node<LineageFlowNodeData, 'lineageStep'>;
export type LineageFlowEdge = Edge<LineageFlowEdgeData, 'smoothstep'>;

export interface LineagePosition {
  x: number;
  y: number;
}

export const LINEAGE_NODE_WIDTH = 214;
export const LINEAGE_NODE_HEIGHT = 74;

export function lineageTone(confidence: LineageConfidence): string {
  if (confidence === 'source') return 'var(--color-brand)';
  if (confidence === 'derived') return 'var(--color-warning)';
  return 'var(--color-danger)';
}

export function lineageDash(confidence: LineageConfidence): string | undefined {
  if (confidence === 'derived') return '7 5';
  if (confidence === 'missing') return '2 4';
  return undefined;
}

export function lineageHandlePosition(direction: LineageLayoutDirection, type: 'source' | 'target'): Position {
  if (type === 'source') return direction === 'LR' ? Position.Right : Position.Bottom;
  return direction === 'LR' ? Position.Left : Position.Top;
}

/** Dagre runs outside render; dragging and viewport changes never re-layout. */
export function buildLineageFlow(
  graph: LineageGraph,
  direction: LineageLayoutDirection = 'LR',
): { nodes: LineageFlowNode[]; edges: LineageFlowEdge[] } {
  const layout = new dagre.graphlib.Graph({ multigraph: true }).setDefaultEdgeLabel(() => ({}));
  layout.setGraph({
    rankdir: direction,
    nodesep: 44,
    ranksep: 124,
    marginx: 40,
    marginy: 40,
    acyclicer: 'greedy',
    // Measured on synthetic graphs (723 nodes): network-simplex costs
    // ~1.3s on wide hierarchies where tight-tree takes ~0.2s, with a
    // near-identical bounding box; on long chains both cost the same.
    // Above the soft limit (the explicit draw-all path) the faster ranker
    // wins; graphs at or under the limit keep the higher-quality layout.
    ranker: graph.nodes.length > LINEAGE_NODE_SOFT_LIMIT ? 'tight-tree' : 'network-simplex',
  });
  for (const node of graph.nodes) {
    layout.setNode(node.id, { width: LINEAGE_NODE_WIDTH, height: LINEAGE_NODE_HEIGHT });
  }
  for (const edge of graph.edges) {
    layout.setEdge(edge.source, edge.target, {}, edge.id);
  }
  try {
    dagre.layout(layout);
  } catch {
    // Same deep-graph overflow guard as the ERD builder: fall back to a
    // grid for unplaced nodes instead of crashing the render.
  }

  const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
  const nodes: LineageFlowNode[] = graph.nodes.map((node, index) => {
    const placed = layout.node(node.id) as { x?: number; y?: number } | undefined;
    return {
      id: node.id,
      type: 'lineageStep',
      position: placed?.x != null && placed?.y != null && Number.isFinite(placed.x) && Number.isFinite(placed.y)
        ? { x: placed.x - LINEAGE_NODE_WIDTH / 2, y: placed.y - LINEAGE_NODE_HEIGHT / 2 }
        : { x: (index % 6) * (LINEAGE_NODE_WIDTH + 60), y: Math.floor(index / 6) * (LINEAGE_NODE_HEIGHT + 60) },
      initialWidth: LINEAGE_NODE_WIDTH,
      initialHeight: LINEAGE_NODE_HEIGHT,
      sourcePosition: lineageHandlePosition(direction, 'source'),
      targetPosition: lineageHandlePosition(direction, 'target'),
      data: {
        label: node.label,
        apiName: node.apiName,
        subtitle: node.subtitle,
        kind: node.kind,
        dataSpace: node.dataSpace,
        status: node.status,
        degree: node.degree,
        direction,
        dimmed: false,
        onPath: false,
        unresolved: node.unresolved,
      },
      ariaLabel: `${node.label} (${node.kind}${node.unresolved ? ', missing from snapshot' : ''})`,
      focusable: true,
    };
  });

  const edges: LineageFlowEdge[] = graph.edges.map((edge) => {
    const tone = lineageTone(edge.confidence);
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'smoothstep',
      sourcePosition: lineageHandlePosition(direction, 'source'),
      targetPosition: lineageHandlePosition(direction, 'target'),
      label: edge.label,
      labelStyle: { fill: 'var(--color-ink-soft)', fontSize: 10, fontWeight: 500 },
      labelBgStyle: { fill: 'var(--color-surface)', stroke: 'var(--color-line)' },
      labelBgPadding: [5, 3],
      labelBgBorderRadius: 4,
      style: {
        stroke: tone,
        strokeWidth: 1.8,
        strokeDasharray: lineageDash(edge.confidence),
      },
      markerEnd: { type: MarkerType.ArrowClosed, color: tone, width: 16, height: 16 },
      ariaLabel: `${labels.get(edge.source) ?? edge.source} to ${labels.get(edge.target) ?? edge.target}, ${edge.label}, ${edge.confidence}`,
      data: {
        kind: edge.kind,
        confidence: edge.confidence,
        label: edge.label,
        detail: edge.detail,
        relationshipCertainty: edge.relationshipCertainty,
        fieldCount: edge.fieldLinks.length,
      },
      deletable: false,
      focusable: true,
    };
  });

  return { nodes, edges };
}

export function getLineagePositions(nodes: LineageFlowNode[]): Record<string, LineagePosition> {
  return Object.fromEntries(nodes.map((node) => [node.id, { ...node.position }]));
}

export function applyLineagePositions(
  nodes: LineageFlowNode[],
  positions: Record<string, LineagePosition>,
): LineageFlowNode[] {
  return nodes.map((node) => {
    const position = positions[node.id];
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return node;
    return { ...node, position: { x: position.x, y: position.y } };
  });
}

/**
 * The draw limit for the lineage canvas, mirroring the ERD guard: above this
 * many visible steps the explorer asks the user to narrow the view instead of
 * mounting a canvas that can freeze the page. Auto-hidden optional kinds
 * usually keep core-only graphs under it; this is the backstop when they
 * cannot.
 */
export function exceedsLineageSoftLimit(stepCount: number): boolean {
  return stepCount > LINEAGE_NODE_SOFT_LIMIT;
}

/**
 * Narrow a lineage graph to the steps whose API name matches the pattern —
 * the strict family subset. Only links between surviving steps are kept, and
 * gaps anchored to a surviving step stay; gaps for removed steps go with
 * them, matching `filterLineageGraph`.
 *
 * With `keepPathsBetweenMatches`, steps on a directed path between two
 * matching steps (e.g. the transform bridging two `EDP_` objects) are kept
 * as well, so the family reads as end-to-end flows instead of islands. A
 * step survives when it is reachable from a match and can reach a match;
 * side branches off the path are still excluded. Iterative walks only, so
 * deep chains cannot overflow the stack.
 */
export function narrowLineageGraphByNamePattern(
  graph: LineageGraph,
  filter: NamePatternFilter,
  options: { keepPathsBetweenMatches?: boolean } = {},
): LineageGraph {
  if (!isNamePatternActive(filter)) return graph;
  const matchedIds = new Set(
    graph.nodes.filter((node) => matchesNamePattern(node.apiName, filter)).map((node) => node.id),
  );
  let keep = matchedIds;
  if (options.keepPathsBetweenMatches && matchedIds.size > 0) {
    const forward = new Map<string, string[]>();
    const backward = new Map<string, string[]>();
    for (const edge of graph.edges) {
      const out = forward.get(edge.source);
      if (out) out.push(edge.target);
      else forward.set(edge.source, [edge.target]);
      const into = backward.get(edge.target);
      if (into) into.push(edge.source);
      else backward.set(edge.target, [edge.source]);
    }
    const walk = (adjacency: Map<string, string[]>): Set<string> => {
      const seen = new Set(matchedIds);
      const stack = [...matchedIds];
      while (stack.length > 0) {
        const current = stack.pop()!;
        for (const next of adjacency.get(current) ?? []) {
          if (!seen.has(next)) {
            seen.add(next);
            stack.push(next);
          }
        }
      }
      return seen;
    };
    const downstream = walk(forward);
    const upstream = walk(backward);
    keep = new Set(graph.nodes
      .filter((node) => downstream.has(node.id) && upstream.has(node.id))
      .map((node) => node.id));
  }
  const nodes = graph.nodes.filter((node) => keep.has(node.id));
  return {
    ...graph,
    nodes,
    edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target)),
    gaps: graph.gaps.filter((gap) => !gap.focusNodeId || keep.has(gap.focusNodeId)),
  };
}

/**
 * Drop steps with no link inside this graph (isolates). Degree is computed
 * from the graph at hand, so a step whose only links were filtered away
 * upstream counts as unconnected here. Gaps anchored to surviving steps
 * stay, matching `filterLineageGraph`.
 */
export function filterLineageGraphToConnected(graph: LineageGraph): LineageGraph {
  const connected = new Set<string>();
  for (const edge of graph.edges) {
    connected.add(edge.source);
    connected.add(edge.target);
  }
  const nodes = graph.nodes.filter((node) => connected.has(node.id));
  const keep = new Set(nodes.map((node) => node.id));
  return {
    ...graph,
    nodes,
    edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target)),
    gaps: graph.gaps.filter((gap) => !gap.focusNodeId || keep.has(gap.focusNodeId)),
  };
}

/**
 * Minimap node colors mirror the canvas kind accents (success/warning/
 * brand/danger left borders) so a step can be located by the same color it
 * carries on the canvas. Neutral kinds use line-strong, which stays above
 * the 3:1 non-text contrast floor on surface in every theme.
 */
const LINEAGE_MINIMAP_KIND_COLORS: Record<LineageNodeKind, string> = {
  connector: 'var(--color-line-strong)',
  stream: 'var(--color-line-strong)',
  dlo: 'var(--color-success)',
  transform: 'var(--color-warning)',
  identity: 'var(--color-brand)',
  dmo: 'var(--color-brand)',
  graph: 'var(--color-success)',
  dataaction: 'var(--color-warning)',
  actiontarget: 'var(--color-warning)',
  insight: 'var(--color-line-strong)',
  segment: 'var(--color-success)',
  activation: 'var(--color-warning)',
  target: 'var(--color-warning)',
  external: 'var(--color-danger)',
};

export function lineageMinimapNodeColor(node: LineageFlowNode): string {
  if (node.data.dimmed) return 'var(--color-line-strong)';
  return LINEAGE_MINIMAP_KIND_COLORS[node.data.kind];
}

/**
 * Identity-preserving display mapping (same contract as the ERD helper):
 * unchanged dimmed/onPath flags keep the original node/edge objects so
 * memoized components bail out during drags, pans, and unrelated renders.
 */
export function lineageDisplayNodes(
  nodes: LineageFlowNode[],
  search: string,
  trace: LineageNeighborhood | null,
): LineageFlowNode[] {
  return nodes.map((node) => {
    const dimmed = (search.trim().length > 0 && !lineageNodeMatchesSearch(node, search))
      || Boolean(trace && !trace.nodes.has(node.id));
    const onPath = Boolean(trace?.nodes.has(node.id));
    if (node.data.dimmed === dimmed && node.data.onPath === onPath) return node;
    return {
      ...node,
      data: {
        ...node.data,
        dimmed,
        onPath,
      },
    };
  });
}

export function lineageDisplayEdges(
  edges: LineageFlowEdge[],
  nodeById: ReadonlyMap<string, LineageFlowNode>,
  options: {
    selectedNodeId: string | null;
    selectedEdgeId: string | null;
    search: string;
    trace: LineageNeighborhood | null;
  },
): LineageFlowEdge[] {
  const { selectedNodeId, selectedEdgeId, search, trace } = options;
  return edges.map((edge) => {
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    const highlighted = selectedEdgeId === edge.id
      || Boolean(trace?.edges.has(edge.id))
      || Boolean(selectedNodeId && (edge.source === selectedNodeId || edge.target === selectedNodeId));
    const dimmed = (search.trim().length > 0
      && (!source || !lineageNodeMatchesSearch(source, search))
      && (!target || !lineageNodeMatchesSearch(target, search)))
      || Boolean(trace && !trace.edges.has(edge.id));
    const zIndex = highlighted ? 10 : 0;
    const opacity = dimmed ? 0.14 : 1;
    const strokeWidth = highlighted ? 2.4 : 1.8;
    if (edge.zIndex === zIndex && edge.style?.opacity === opacity && edge.style?.strokeWidth === strokeWidth) {
      return edge;
    }
    return {
      ...edge,
      zIndex,
      style: {
        ...edge.style,
        opacity,
        strokeWidth,
      },
    };
  });
}

export function lineageNodeMatchesSearch(node: LineageFlowNode, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [node.data.label, node.data.apiName, node.data.subtitle, node.data.kind, node.data.dataSpace ?? '']
    .some((value) => value.toLowerCase().includes(needle));
}
