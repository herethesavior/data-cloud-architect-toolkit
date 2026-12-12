// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import { buildLineageGraph } from '@dcat/exporters';
import {
  applyLineagePositions,
  buildLineageFlow,
  exceedsLineageSoftLimit,
  filterLineageGraphToConnected,
  getLineagePositions,
  lineageDash,
  lineageDisplayEdges,
  lineageDisplayNodes,
  lineageHandlePosition,
  lineageMinimapNodeColor,
  lineageNodeMatchesSearch,
  lineageTone,
  narrowLineageGraphByNamePattern,
} from './lineageGraph.ts';

const graph = buildLineageGraph(demoInventory);

describe('lineage flow model', () => {
  it('lays out the demo graph deterministically without touching the domain model', () => {
    const first = buildLineageFlow(graph, 'LR');
    const second = buildLineageFlow(graph, 'LR');

    expect(first.nodes).toHaveLength(51);
    expect(first.edges).toHaveLength(69);
    expect(getLineagePositions(first.nodes)).toEqual(getLineagePositions(second.nodes));
    expect(first.nodes.every((node) =>
      Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    expect(new Set(first.nodes.map((node) => `${node.position.x}:${node.position.y}`)).size).toBe(51);
    expect(graph.nodes[0]?.degree).toBeGreaterThanOrEqual(0);
  });

  it('uses stage-appropriate handles for both layout directions', () => {
    const leftToRight = buildLineageFlow(graph, 'LR');
    const topToBottom = buildLineageFlow(graph, 'TB');

    expect(leftToRight.nodes[0]?.sourcePosition).toBe('right');
    expect(leftToRight.nodes[0]?.targetPosition).toBe('left');
    expect(topToBottom.nodes[0]?.sourcePosition).toBe('bottom');
    expect(topToBottom.nodes[0]?.targetPosition).toBe('top');
    expect(lineageHandlePosition('LR', 'source')).toBe('right');
    expect(lineageHandlePosition('TB', 'target')).toBe('top');
  });

  it('keeps grounded, derived, and missing links visually distinct', () => {
    const flow = buildLineageFlow(graph);
    const derived = flow.edges.find((edge) => edge.data?.confidence === 'derived');
    const source = flow.edges.find((edge) => edge.data?.confidence === 'source');

    expect(derived?.style?.strokeDasharray).toBe('7 5');
    expect(source?.style?.strokeDasharray).toBeUndefined();
    expect(lineageDash('missing')).toBe('2 4');
    expect(lineageTone('source')).toBe('var(--color-brand)');
    expect(lineageTone('derived')).toBe('var(--color-warning)');
    expect(lineageTone('missing')).toBe('var(--color-danger)');
  });

  it('applies only finite saved positions and matches search across useful fields', () => {
    const flow = buildLineageFlow(graph);
    const node = flow.nodes[0]!;
    const positioned = applyLineagePositions(flow.nodes, {
      [node.id]: { x: 123, y: 456 },
      [flow.nodes[1]!.id]: { x: Number.NaN, y: 0 },
    });

    expect(positioned[0]?.position).toEqual({ x: 123, y: 456 });
    expect(positioned[1]?.position).toEqual(flow.nodes[1]?.position);
    expect(lineageNodeMatchesSearch(node, node.data.apiName)).toBe(true);
    expect(lineageNodeMatchesSearch(node, node.data.kind)).toBe(true);
    expect(lineageNodeMatchesSearch(node, 'definitely-not-a-step')).toBe(false);
  });

  it('narrows to the strict API-name subset, keeping only internal links and their gaps', () => {
    const narrowed = narrowLineageGraphByNamePattern(graph, { operator: 'ends-with', value: '__DLL' });
    const ids = new Set(narrowed.nodes.map((node) => node.id));
    expect(narrowed.nodes.length).toBeGreaterThan(0);
    expect(narrowed.nodes.every((node) => node.apiName.toLowerCase().endsWith('__dll'))).toBe(true);
    expect(narrowed.edges.every((edge) => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
    expect(narrowed.gaps.every((gap) => !gap.focusNodeId || ids.has(gap.focusNodeId))).toBe(true);
    // A blank pattern is inactive and returns the graph untouched.
    expect(narrowLineageGraphByNamePattern(graph, { operator: 'contains', value: '' })).toBe(graph);
  });

  it('colors minimap nodes by kind like the canvas accents', () => {
    const flow = buildLineageFlow(graph, 'LR');
    const byKind = (kind: string) => flow.nodes.find((node) => node.data.kind === kind)!;
    expect(lineageMinimapNodeColor(byKind('dlo'))).toBe('var(--color-success)');
    expect(lineageMinimapNodeColor(byKind('transform'))).toBe('var(--color-warning)');
    expect(lineageMinimapNodeColor(byKind('dmo'))).toBe('var(--color-brand)');
    expect(lineageMinimapNodeColor(byKind('external'))).toBe('var(--color-danger)');
    expect(lineageMinimapNodeColor(byKind('connector'))).toBe('var(--color-line-strong)');
    const dimmed = byKind('dlo');
    expect(lineageMinimapNodeColor({ ...dimmed, data: { ...dimmed.data, dimmed: true } }))
      .toBe('var(--color-line-strong)');
  });

  it('survives a deep transform chain that overflows dagre recursive layout', () => {
    // DLO -> transform -> DLO -> ... chains make dagre's rank walk recursive
    // over the longest path; the flow builder must degrade to fallback
    // positions instead of throwing (draw-all on huge graphs reaches here).
    const dloTemplate = demoInventory.dlos[0]!;
    const transformTemplate = demoInventory.dataTransforms[0]!;
    const count = 1200;
    const dlos = Array.from({ length: count }, (_, index) => ({
      ...dloTemplate,
      apiName: `Deep_DLO_${index}__dll`,
      label: `Deep DLO ${index}`,
    }));
    const dataTransforms = Array.from({ length: count - 1 }, (_, index) => ({
      ...transformTemplate,
      apiName: `Deep_Transform_${index}__dtm`,
      label: `Deep Transform ${index}`,
      inputs: [dlos[index]!.apiName],
      outputs: [dlos[index + 1]!.apiName],
    }));
    const deepGraph = buildLineageGraph({
      ...demoInventory,
      dlos,
      dmos: [],
      mappings: [],
      relationships: [],
      dataStreams: [],
      dataTransforms,
      segments: [],
      activations: [],
      activationTargets: [],
      identityResolutions: [],
      dataGraphs: [],
      calculatedInsights: [],
      dataActions: [],
      dataActionTargets: [],
    });
    const flow = buildLineageFlow(deepGraph, 'LR');
    expect(flow.nodes).toHaveLength(deepGraph.nodes.length);
    expect(flow.nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    expect(new Set(flow.nodes.map((node) => `${node.position.x}:${node.position.y}`)).size).toBeGreaterThan(1000);
  });

  it('keeps paths between matches only when asked, excluding side branches', () => {
    const dloTemplate = demoInventory.dlos[0]!;
    const transformTemplate = demoInventory.dataTransforms[0]!;
    const makeDlo = (apiName: string) => ({ ...dloTemplate, apiName, label: apiName });
    const inventory = {
      ...demoInventory,
      dlos: ['EDP_A__dll', 'MID__dll', 'EDP_B__dll', 'SIDE__dll', 'EDP_ISO__dll'].map(makeDlo),
      dmos: [],
      mappings: [],
      relationships: [],
      dataStreams: [],
      dataTransforms: [
        { ...transformTemplate, apiName: 'T1__dtm', label: 'T1', inputs: ['EDP_A__dll'], outputs: ['MID__dll'] },
        { ...transformTemplate, apiName: 'T2__dtm', label: 'T2', inputs: ['MID__dll'], outputs: ['EDP_B__dll'] },
        { ...transformTemplate, apiName: 'T3__dtm', label: 'T3', inputs: ['MID__dll'], outputs: ['SIDE__dll'] },
      ],
      segments: [], activations: [], activationTargets: [], identityResolutions: [],
      dataGraphs: [], calculatedInsights: [], dataActions: [], dataActionTargets: [],
    };
    const chain = buildLineageGraph(inventory);
    const pattern = { operator: 'starts-with' as const, value: 'EDP_' };

    const strict = narrowLineageGraphByNamePattern(chain, pattern);
    expect(strict.nodes.map((node) => node.apiName).sort()).toEqual(['EDP_A__dll', 'EDP_B__dll', 'EDP_ISO__dll']);
    expect(strict.edges).toHaveLength(0);

    const withPaths = narrowLineageGraphByNamePattern(chain, pattern, { keepPathsBetweenMatches: true });
    const kept = withPaths.nodes.map((node) => node.apiName).sort();
    // The bridge transform+DLO between the matches survives; the side
    // branch and its transform do not.
    expect(kept).toEqual(['EDP_A__dll', 'EDP_B__dll', 'EDP_ISO__dll', 'MID__dll', 'T1__dtm', 'T2__dtm']);
    expect(withPaths.edges).toHaveLength(4);
    expect(withPaths.edges.every((edge) => kept.includes(
      chain.nodes.find((node) => node.id === edge.source)!.apiName,
    ))).toBe(true);
  });

  it('drops isolated steps with the connected-only filter', () => {
    const connected = filterLineageGraphToConnected(graph);
    const ids = new Set(connected.nodes.map((node) => node.id));
    expect(connected.nodes.length).toBeLessThan(graph.nodes.length);
    expect(connected.edges.every((edge) => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
    expect(connected.nodes.every((node) => connected.edges.some(
      (edge) => edge.source === node.id || edge.target === node.id,
    ))).toBe(true);
  });

  it('enforces the lineage soft limit strictly above it', () => {
    expect(exceedsLineageSoftLimit(200)).toBe(false);
    expect(exceedsLineageSoftLimit(201)).toBe(true);
  });

  it('preserves node and edge identity when display flags are unchanged', () => {
    const flow = buildLineageFlow(graph, 'LR');

    const plain = lineageDisplayNodes(flow.nodes, '', null);
    expect(plain.every((node, index) => node === flow.nodes[index])).toBe(true);

    const search = flow.nodes[0]!.data.apiName;
    const dimmed = lineageDisplayNodes(flow.nodes, search, null);
    expect(dimmed[0]).toBe(flow.nodes[0]);
    expect(dimmed.some((node, index) => node.data.dimmed && node !== flow.nodes[index])).toBe(true);
    const again = lineageDisplayNodes(dimmed, search, null);
    expect(again.every((node, index) => node === dimmed[index])).toBe(true);

    const byId = new Map(flow.nodes.map((node) => [node.id, node]));
    const plainEdges = lineageDisplayEdges(flow.edges, byId, {
      selectedNodeId: null, selectedEdgeId: null, search: '', trace: null,
    });
    expect(plainEdges[0]?.style?.opacity).toBe(1);
    const restyled = lineageDisplayEdges(plainEdges, byId, {
      selectedNodeId: null, selectedEdgeId: null, search: '', trace: null,
    });
    expect(restyled.every((edge, index) => edge === plainEdges[index])).toBe(true);
  });

  it('lays out graphs above the soft limit with finite distinct positions', () => {
    // 120 DLO->transform->DLO segments = 239+ steps: above the 200 soft
    // limit the builder takes the fast tight-tree ranker path (draw-all
    // only); small graphs keep network-simplex (covered above).
    const dloTemplate = demoInventory.dlos[0]!;
    const transformTemplate = demoInventory.dataTransforms[0]!;
    const count = 120;
    const dlos = Array.from({ length: count }, (_, index) => ({
      ...dloTemplate,
      apiName: `Wide_DLO_${index}__dll`,
      label: `Wide DLO ${index}`,
    }));
    const dataTransforms = Array.from({ length: count - 1 }, (_, index) => ({
      ...transformTemplate,
      apiName: `Wide_Transform_${index}__dtm`,
      label: `Wide Transform ${index}`,
      inputs: [dlos[index]!.apiName],
      outputs: [dlos[index + 1]!.apiName],
    }));
    const wideGraph = buildLineageGraph({
      ...demoInventory,
      dlos,
      dmos: [],
      mappings: [],
      relationships: [],
      dataStreams: [],
      dataTransforms,
      segments: [], activations: [], activationTargets: [], identityResolutions: [],
      dataGraphs: [], calculatedInsights: [], dataActions: [], dataActionTargets: [],
    });
    expect(wideGraph.nodes.length).toBeGreaterThan(200);
    const flow = buildLineageFlow(wideGraph, 'LR');
    expect(flow.nodes).toHaveLength(wideGraph.nodes.length);
    expect(flow.nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    expect(new Set(flow.nodes.map((node) => `${node.position.x}:${node.position.y}`)).size).toBe(flow.nodes.length);
  });
});
