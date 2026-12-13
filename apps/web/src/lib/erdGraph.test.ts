import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  applyErdPositions,
  buildErdGraph,
  countErdCardinalities,
  ERD_NODE_SOFT_LIMIT,
  erdConnectedApiNames,
  erdDisplayEdges,
  erdDisplayNodes,
  erdMinimapNodeColor,
  erdSourceHandleId,
  erdTargetHandleId,
  exceedsErdSoftLimit,
  filterErdEdges,
  getErdPositions,
  narrowErdGraphByDataSpace,
  narrowErdGraphByNamePattern,
  nodeMatchesSearch,
  perspectiveCardinality,
  erdTraceHighlight,
  transformFlowPairs,
} from './erdGraph.ts';

describe('ERD graph model', () => {
  it('counts transform-connected objects when another listed input is missing from the snapshot', () => {
    // The drawn graph pairs from lineage-resolved lists (missing inputs are
    // already excluded), so a 1-known-input / 2-output transform draws flow
    // edges. Connected-only must agree or it empties the view mid-load.
    const inventory = structuredClone(demoInventory);
    const transform = inventory.dataTransforms[0]!;
    const knownInput = inventory.dlos[0]!.apiName;
    const outputs = inventory.dmos.slice(0, 2).map((object) => object.apiName);
    inventory.dataTransforms = [{
      ...transform,
      inputs: [knownInput, 'Missing_DLO__dll'],
      outputs,
      visualDefinition: null,
    }];
    inventory.mappings = [];
    inventory.relationships = [];
    const connected = erdConnectedApiNames(inventory);
    expect(connected.has(knownInput.toLowerCase())).toBe(true);
    for (const output of outputs) expect(connected.has(output.toLowerCase())).toBe(true);
    // And the drawn graph agrees: flow edges from the known input exist.
    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    const flows = graph.edges.filter((edge) => edge.data?.kind === 'flow');
    expect(flows.length).toBeGreaterThan(0);
  });


  it('builds a deterministic dagre layout for the demo inventory', () => {
    const first = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected' });
    const second = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected' });

    expect(first.nodes).toHaveLength(8);
    expect(first.edges).toHaveLength(10);
    expect(getErdPositions(first.nodes)).toEqual(getErdPositions(second.nodes));
    expect(first.nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    expect(new Set(first.nodes.map((node) => `${node.position.x}:${node.position.y}`)).size).toBe(8);
  });

  it('maps relationship join fields to field-level handles', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected' });
    const inferred = graph.edges.find((edge) => edge.data?.joinField === 'ContactId');
    expect(inferred).toBeDefined();
    expect(inferred!.sourceHandle).toBe(erdSourceHandleId('ContactId'));
    expect(inferred!.targetHandle).toBe(erdTargetHandleId());
    expect(inferred!.style?.strokeDasharray).toBe('7 5');

    const confirmed = graph.edges.find((edge) => edge.data?.certainty === 'confirmed');
    expect(confirmed!.style?.strokeDasharray).toBeUndefined();
  });

  it('uses an explicit target join field instead of reusing the source field', () => {
    const inventory = {
      ...demoInventory,
      relationships: [{
        ...demoInventory.relationships[0]!,
        id: 'target-field-relationship',
        targetField: 'Id',
      }],
    };
    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected' });
    const edge = graph.edges.find((candidate) => candidate.id === 'target-field-relationship');

    expect(edge?.targetHandle).toBe(erdTargetHandleId('Id'));
    expect(edge?.data?.targetField).toBe('Id');
  });

  it('does not echo the source join field as a target field when none was supplied', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected' });
    const inferred = graph.edges.find((edge) => edge.data?.joinField === 'ContactId');

    expect(inferred?.data?.targetField).toBeNull();
    expect(inferred?.targetHandle).toBe(erdTargetHandleId());
  });

  it('preserves source relationship status on graph edges', () => {
    const inventory = {
      ...demoInventory,
      relationships: [{
        ...demoInventory.relationships[0]!,
        id: 'status-relationship',
        status: 'INACTIVE',
      }],
    };
    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected' });

    expect(graph.edges.find((edge) => edge.id === 'status-relationship')?.data?.status).toBe('INACTIVE');
  });

  it('sorts objects alphabetically when requested', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'TB', sortMode: 'alphabetical' });
    expect(graph.nodes[0]?.data.label).toBe('Account DMO');
    expect(graph.nodes[0]?.data.direction).toBe('TB');
    expect(graph.nodes[0]?.sourcePosition).toBe('bottom');
    expect(graph.nodes[0]?.targetPosition).toBe('top');
  });

  it('treats unknown certainty as inferred when filtering', () => {
    // The synthetic edge uses its own pair/join field: a clone of an
    // existing relationship would now be deduped against the original.
    const inventory = {
      ...demoInventory,
      relationships: [
        ...demoInventory.relationships,
        {
          ...demoInventory.relationships[0]!,
          id: 'unknown-relationship',
          target: 'Campaign_DMO__dlm',
          label: 'SyntheticId',
          targetField: null,
          cardinality: null,
          certainty: 'unknown' as const,
        },
      ],
    };
    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected' });
    expect(graph.edges).toHaveLength(demoInventory.relationships.length + 1);
    expect(filterErdEdges(graph.edges, 'confirmed')).toHaveLength(4);
    // 6 inferred demo edges plus the synthetic unknown edge above.
    expect(filterErdEdges(graph.edges, 'inferred')).toHaveLength(7);
  });

  it('keeps relationships whose endpoints differ only in casing from DMO names', () => {
    const relationship = demoInventory.relationships[0]!;
    const inventory = {
      ...demoInventory,
      relationships: [{
        ...relationship,
        source: relationship.source.toLowerCase(),
        target: relationship.target.toUpperCase(),
      }],
    };

    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected' });

    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]).toMatchObject({ id: relationship.id, source: relationship.source, target: relationship.target });
    const sourceNode = graph.nodes.find((node) => node.id === relationship.source);
    expect(sourceNode?.data.connectionCount).toBe(1);
  });

  it('prefers an exact join-field match over an earlier suffix match', () => {
    const inventory = structuredClone(demoInventory);
    const order = inventory.dmos.find((object) => object.apiName === 'Order_DMO__dlm')!;
    const accountField = order.fields.find((field) => field.apiName === 'AccountId')!;
    order.fields = [{ ...accountField, apiName: 'ExternalAccountId', label: 'External Account Id' }, ...order.fields];
    inventory.relationships = [{
      ...inventory.relationships[0]!,
      id: 'exact-join',
      source: 'Order_DMO__dlm',
      target: 'Account_DMO__dlm',
      label: 'AccountId',
    }];

    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected' });
    const edge = graph.edges.find((candidate) => candidate.id === 'exact-join');

    expect(edge?.sourceHandle).toBe(erdSourceHandleId('AccountId'));
    const orderNode = graph.nodes.find((node) => node.id === 'Order_DMO__dlm');
    expect(orderNode?.data.fields.find((field) => field.apiName === 'AccountId')?.isForeignKey).toBe(true);
    expect(orderNode?.data.fields.find((field) => field.apiName === 'ExternalAccountId')?.isForeignKey).toBe(false);
  });

  it('shows canonical cardinality on edge labels and aria labels, honestly when absent', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected' });
    const confirmed = graph.edges.find((edge) => edge.id === 'order-item-order')!;
    expect(confirmed.label).toContain('· N:1');
    expect(confirmed.data?.cardinality).toBe('ManyToOne');
    expect(confirmed.data?.cardinalityCanonical).toBe('N:1');
    expect(confirmed.ariaLabel).toContain('many-to-one');
    expect(confirmed.ariaLabel).toContain('confirmed');

    const inferred = graph.edges.find((edge) => edge.id === 'order-account')!;
    expect(inferred.label).not.toContain('·');
    expect(inferred.data?.cardinalityCanonical).toBeNull();
    expect(inferred.ariaLabel).toContain('cardinality not provided');

    const oneToOne = graph.edges.find((edge) => edge.id === 'campaign-product')!;
    expect(oneToOne.label).toContain('· 1:1');
    expect(oneToOne.data?.cardinalityCanonical).toBe('1:1');
  });

  it('filters and counts by cardinality independently of certainty', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected' });
    expect(filterErdEdges(graph.edges, 'all', 'N:1')).toHaveLength(3);
    expect(filterErdEdges(graph.edges, 'all', '1:1')).toHaveLength(1);
    expect(filterErdEdges(graph.edges, 'all', 'none')).toHaveLength(6);
    expect(filterErdEdges(graph.edges, 'confirmed', 'none')).toHaveLength(0);
    expect(filterErdEdges(graph.edges, 'inferred', 'N:1')).toHaveLength(0);
    expect(countErdCardinalities(graph.edges)).toEqual({
      all: 10,
      '1:1': 1,
      '1:N': 0,
      'N:1': 3,
      'M:N': 0,
      none: 6,
    });
  });

  it('reverses cardinality from the target perspective', () => {
    expect(perspectiveCardinality('N:1', true)).toBe('N:1');
    expect(perspectiveCardinality('N:1', false)).toBe('1:N');
    expect(perspectiveCardinality('1:N', false)).toBe('N:1');
    expect(perspectiveCardinality('1:1', false)).toBe('1:1');
    expect(perspectiveCardinality(null, false)).toBeNull();
  });

  it('dmo mode is exactly the pre-selector graph: bare ids, relationship edges only', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'dmo' });
    expect(graph.nodes.map((node) => node.id).sort()).toEqual(
      demoInventory.dmos.map((object) => object.apiName).sort(),
    );
    expect(graph.nodes.every((node) => node.data.kind === 'dmo')).toBe(true);
    expect(graph.edges).toHaveLength(10);
    expect(graph.edges.every((edge) => edge.data?.kind === 'relationship')).toBe(true);
    expect(graph.skippedFlowReferences).toBe(0);
  });

  it('merges duplicate-named DMOs into one node id', () => {
    // Duplicate API names are one node in the canvas; React Flow requires
    // unique ids, so a repeated DMO must not produce a second node.
    const inventory = structuredClone(demoInventory);
    inventory.dmos = [...inventory.dmos, structuredClone(inventory.dmos[0]!)];
    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected', objectType: 'dmo' });
    const ids = graph.nodes.map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(demoInventory.dmos.length);
  });

  it('dlo mode draws only DLO nodes and the DLO→DLO transform flow edge', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'dlo' });
    expect(graph.nodes).toHaveLength(9);
    expect(graph.nodes.every((node) => node.id.startsWith('dlo:') && node.data.kind === 'dlo')).toBe(true);
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]).toMatchObject({
      source: 'dlo:Account_DLO__dll',
      target: 'dlo:Account_Clean_DLO__dll',
    });
    expect(graph.edges[0]!.data).toMatchObject({ kind: 'flow', flowKind: 'transform', via: 'Legacy Account Sync' });
  });

  it('both mode draws the medallion chain as flow edges without cardinality', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    expect(graph.nodes).toHaveLength(17);
    const flows = graph.edges.filter((edge) => edge.data?.kind === 'flow');
    const hasFlow = (source: string, target: string, via: string) => flows.some(
      (edge) => edge.source === source && edge.target === target && edge.data?.via === via,
    );
    expect(hasFlow('dlo:Account_DLO__dll', 'dlo:Account_Clean_DLO__dll', 'Legacy Account Sync')).toBe(true);
    expect(hasFlow('dlo:Account_Clean_DLO__dll', 'Contact_DMO__dlm', 'Normalize Contacts')).toBe(true);
    expect(hasFlow('dlo:Account_Clean_DLO__dll', 'Account_DMO__dlm', 'Account_Clean_Map')).toBe(true);
    // 10 relationships + 12 aggregated flow edges. The 8 mappings and the
    // transform pairs (Normalize 3 into its single output, Stream Clicks 1,
    // Legacy Sync 1, Route Cases 2) collapse to one connector per pair:
    // Case_DLO→Case_DMO (mapping+transform), WebClick→ClickEvent_DMO
    // (mapping+transform), and Contact_DLO→Contact_DMO (mapping+transform)
    // each aggregate two flows into one edge. Enrich_Order_Items (3 inputs,
    // 2 outputs, no visual definition) invents no pairs and counts once
    // as ambiguous instead of contributing 6 cartesian edges.
    expect(graph.edges).toHaveLength(22);
    expect(flows).toHaveLength(12);
    expect(graph.ambiguousFlowReferences).toBe(1);
    expect(flows.some((edge) => edge.source === 'dlo:Order_DLO__dll' && edge.target === 'Product_DMO__dlm')).toBe(false);
    const caseFlow = flows.find((edge) => edge.source === 'dlo:Case_DLO__dll' && edge.target === 'Case_DMO__dlm')!;
    expect(caseFlow.data?.flows?.map((flow) => flow.flowKind)).toEqual(['mapping', 'transform']);
    expect(caseFlow.data?.flowKind).toBeUndefined();
    expect(caseFlow.data?.certainty).toBe('inferred');
    expect(caseFlow.label).toContain('+1 more');
    for (const flow of flows) {
      expect(flow.data?.cardinality).toBe('');
      expect(flow.data?.cardinalityCanonical).toBeNull();
      expect(flow.label).not.toContain('·');
    }
    // Any specific cardinality filter hides flow edges entirely.
    expect(filterErdEdges(graph.edges, 'all', 'N:1')).toHaveLength(3);
    expect(filterErdEdges(graph.edges, 'all', 'all')).toHaveLength(22);
    expect(countErdCardinalities(graph.edges).all).toBe(10);
  });

  it('marks transform flow pairings as inferred while mapping flows stay confirmed', () => {
    // A mapping names its exact source and target, but a transform only
    // names input and output sets: every input-to-output pairing drawn
    // through it is DCAT-derived, not a source-confirmed pair.
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    const flows = graph.edges.filter((edge) => edge.data?.kind === 'flow');
    expect(flows.filter((edge) => edge.data?.flowKind === 'transform').every((edge) => edge.data?.certainty === 'inferred')).toBe(true);
    expect(flows.filter((edge) => edge.data?.flowKind === 'mapping').every((edge) => edge.data?.certainty === 'confirmed')).toBe(true);
    // The certainty filter follows the same split.
    const inferred = filterErdEdges(graph.edges, 'inferred');
    expect(inferred.some((edge) => edge.data?.flowKind === 'transform')).toBe(true);
    expect(inferred.some((edge) => edge.data?.flowKind === 'mapping')).toBe(false);
  });

  it('creates no flow edge for unresolved references and counts them as skipped', () => {
    const inventory = structuredClone(demoInventory);
    inventory.dataTransforms[0]!.outputs = ['Contact_DMO__dlm', 'Missing_Output__dlm'];
    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    expect(graph.edges.some((edge) => edge.source.includes('Missing') || edge.target.includes('Missing'))).toBe(false);
    expect(graph.skippedFlowReferences).toBe(1);
  });

  it('narrows by Data Space keeping spaceless objects and only internal edges', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    const narrowed = narrowErdGraphByDataSpace(graph, 'sales_space');
    const ids = new Set(narrowed.nodes.map((node) => node.id));
    // Product DLO has no Data Space and stays visible in either space.
    expect(ids.has('dlo:Product_DLO__dll')).toBe(true);
    expect(ids.has('dlo:Account_DLO__dll')).toBe(false);
    expect(narrowed.edges.every((edge) => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
    expect(narrowed.nodes.length).toBeLessThan(graph.nodes.length);
  });

  it('narrows by Data Space case-insensitively', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    const narrowed = narrowErdGraphByDataSpace(graph, 'SALES_SPACE');
    const ids = new Set(narrowed.nodes.map((node) => node.id));
    // WebClick lives in sales_space; the space filter casing must not hide it.
    expect(ids.has('dlo:WebClick_DLO__dll')).toBe(true);
  });

  it('collects connected API names from relationships, mappings, and transforms', () => {
    const connected = erdConnectedApiNames(demoInventory);
    // Relationship endpoint, mapping target, and transform input/output.
    expect(connected.has('account_dmo__dlm')).toBe(true);
    expect(connected.has('account_dlo__dll')).toBe(true);
    expect(connected.has('account_clean_dlo__dll')).toBe(true);
    // With no relationships, mappings, or transforms, nothing is connected.
    expect(erdConnectedApiNames({
      ...demoInventory, relationships: [], mappings: [], dataTransforms: [],
    }).size).toBe(0);
    // View-relative: restricted to one endpoint, its connections to objects
    // outside the subset do not count.
    expect(erdConnectedApiNames(demoInventory, new Set(['account_dmo__dlm'])).size).toBe(0);
    expect(erdConnectedApiNames(demoInventory, new Set(['account_dmo__dlm', 'order_dmo__dlm'])).size).toBeGreaterThan(0);
  });

  it('narrows to the strict API-name family subset with only internal edges', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    const narrowed = narrowErdGraphByNamePattern(graph, { operator: 'starts-with', value: 'account_' });
    const ids = new Set(narrowed.nodes.map((node) => node.id));
    // dlo:Account_DLO, dlo:Account_Clean_DLO, and the bare Account_DMO id.
    expect([...ids].sort()).toEqual(['Account_DMO__dlm', 'dlo:Account_Clean_DLO__dll', 'dlo:Account_DLO__dll']);
    expect(narrowed.edges.every((edge) => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
    expect(narrowed.skippedFlowReferences).toBe(graph.skippedFlowReferences);
    // A blank pattern is inactive and returns the graph untouched.
    expect(narrowErdGraphByNamePattern(graph, { operator: 'starts-with', value: ' ' })).toBe(graph);
  });

  it('enforces the large-org soft limit strictly above it', () => {
    expect(ERD_NODE_SOFT_LIMIT).toBe(150);
    expect(exceedsErdSoftLimit(0)).toBe(false);
    expect(exceedsErdSoftLimit(150)).toBe(false);
    expect(exceedsErdSoftLimit(151)).toBe(true);
  });

  it('calibration: times buildErdGraph at 150 / 300 / 700 nodes (40 fields each)', () => {
    const template = demoInventory.dmos[0]!;
    for (const count of [150, 300, 700]) {
      const dmos = Array.from({ length: count }, (_, index) => ({
        ...template,
        apiName: `Synth_${String(index).padStart(4, '0')}__dlm`,
        label: `Synthetic ${index}`,
        fields: Array.from({ length: 40 }, (_, fieldIndex) => ({
          ...template.fields[0]!,
          apiName: `Field_${fieldIndex}`,
          label: null,
        })),
      }));
      const inventory = { ...demoInventory, dmos, relationships: [] };
      const started = performance.now();
      const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected' });
      const elapsed = performance.now() - started;
      // Log-only calibration (Phase 6): keep 150 unless this shows it is untenable.
      console.log(`[erd-calibration] ${count} nodes built in ${elapsed.toFixed(1)}ms`);
      expect(graph.nodes).toHaveLength(count);
    }
  });

  it('colors minimap nodes by object kind, dimmed nodes recede', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    const dlo = graph.nodes.find((node) => node.data.kind === 'dlo')!;
    const dmo = graph.nodes.find((node) => node.data.kind === 'dmo')!;
    expect(erdMinimapNodeColor(dlo)).toBe('var(--color-success)');
    expect(erdMinimapNodeColor(dmo)).toBe('var(--color-brand)');
    expect(erdMinimapNodeColor({ ...dmo, data: { ...dmo.data, dimmed: true } }))
      .toBe('var(--color-line-strong)');
  });

  it('survives a deep chain that overflows dagre recursive layout', () => {
    // A 3000-long relationship chain overflows dagre's recursive rank walk
    // (RangeError). The builder must degrade to fallback positions instead
    // of throwing during render.
    const template = demoInventory.dmos[0]!;
    const count = 3000;
    const dmos = Array.from({ length: count }, (_, index) => ({
      ...template,
      apiName: `Deep_${String(index).padStart(4, '0')}__dlm`,
      label: `Deep ${index}`,
      fields: template.fields.slice(0, 3),
    }));
    const relationships = Array.from({ length: count - 1 }, (_, index) => ({
      ...demoInventory.relationships[0]!,
      id: `deep-rel-${index}`,
      source: dmos[index]!.apiName,
      target: dmos[index + 1]!.apiName,
    }));
    const graph = buildErdGraph({ ...demoInventory, dmos, relationships }, { direction: 'LR', sortMode: 'connected' });
    expect(graph.nodes).toHaveLength(count);
    expect(graph.nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    expect(new Set(graph.nodes.map((node) => `${node.position.x}:${node.position.y}`)).size).toBeGreaterThan(1000);
  });

  it('applies only valid persisted positions and matches search text', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected' });
    const node = graph.nodes[0]!;
    const positioned = applyErdPositions(graph.nodes, {
      [node.id]: { x: 123, y: 456 },
      [graph.nodes[1]!.id]: { x: Number.NaN, y: 0 },
    });

    expect(positioned[0]?.position).toEqual({ x: 123, y: 456 });
    expect(positioned[1]?.position).toEqual(graph.nodes[1]?.position);
    expect(nodeMatchesSearch(node, node.data.fields[0]!.apiName)).toBe(true);
    expect(nodeMatchesSearch(node, 'does-not-exist')).toBe(false);
  });

  it('preserves node and edge identity when display flags are unchanged', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    const related = new Set<string>();

    const plain = erdDisplayNodes(graph.nodes, related, '');
    // No search and nothing related: every node keeps its identity, which
    // is what lets memoized node components bail out on unrelated renders.
    expect(plain.every((node, index) => node === graph.nodes[index])).toBe(true);

    const search = graph.nodes[0]!.data.fields[0]!.apiName;
    const dimmed = erdDisplayNodes(graph.nodes, related, search);
    expect(dimmed[0]).toBe(graph.nodes[0]);
    expect(dimmed.some((node, index) => node.data.dimmed && node !== graph.nodes[index])).toBe(true);
    // Re-running with the same inputs on the result is stable again.
    const again = erdDisplayNodes(dimmed, related, search);
    expect(again.every((node, index) => node === dimmed[index])).toBe(true);

    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const plainEdges = erdDisplayEdges(graph.edges, byId, { selectedNodeId: null, selectedEdgeId: null, search: '' });
    // Feeding the previous output back in (the drag/pan scenario) is stable.
    const restyled = erdDisplayEdges(plainEdges, byId, { selectedNodeId: null, selectedEdgeId: null, search: '' });
    expect(restyled.every((edge, index) => edge === plainEdges[index])).toBe(true);
    expect(plainEdges[0]?.style?.opacity).toBe(1);

    const nodeId = graph.nodes[0]!.id;
    const highlighted = erdDisplayEdges(plainEdges, byId, { selectedNodeId: nodeId, selectedEdgeId: null, search: '' });
    const touched = highlighted.filter((edge, index) => edge !== plainEdges[index]);
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((edge) => edge.style?.strokeWidth === 2.4)).toBe(true);
    expect(highlighted.every((edge, index) =>
      touched.includes(edge) || edge === plainEdges[index])).toBe(true);
  });

  it('lays out wide graphs above the soft limit with finite distinct positions', () => {
    // 200 DMOs in a binary-tree hierarchy: above ERD_NODE_SOFT_LIMIT the
    // builder takes the fast tight-tree ranker path (draw-all only).
    const template = demoInventory.dmos[0]!;
    const relTemplate = demoInventory.relationships[0]!;
    const count = 200;
    const dmos = Array.from({ length: count }, (_, index) => ({
      ...template,
      apiName: `Wide_${String(index).padStart(3, '0')}__dlm`,
      label: `Wide ${index}`,
    }));
    const relationships = Array.from({ length: count - 1 }, (_, i) => {
      const child = i + 1;
      const parent = Math.floor((child - 1) / 2);
      return {
        ...relTemplate,
        id: `tree-${child}`,
        source: `Wide_${String(child).padStart(3, '0')}__dlm`,
        target: `Wide_${String(parent).padStart(3, '0')}__dlm`,
        label: 'ParentId',
        certainty: 'confirmed' as const,
      };
    });
    const graph = buildErdGraph(
      { ...demoInventory, dmos, dlos: [], relationships },
      { direction: 'LR', sortMode: 'connected', objectType: 'dmo' },
    );
    expect(graph.nodes).toHaveLength(count);
    expect(graph.nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    expect(new Set(graph.nodes.map((node) => `${node.position.x}:${node.position.y}`)).size).toBe(count);
  });

  it('draws one relationship when a confirmed edge duplicates an inferred one', () => {
    const inferred = demoInventory.relationships[0]!;
    const inventory = {
      ...demoInventory,
      relationships: [
        ...demoInventory.relationships,
        { ...inferred, id: 'confirmed-duplicate', certainty: 'confirmed' as const, cardinality: 'ManyToOne' },
      ],
    };
    const graph = buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected' });
    const pair = graph.edges.filter((edge) => edge.source === inferred.source && edge.target === inferred.target);
    expect(pair).toHaveLength(1);
    expect(pair[0]).toMatchObject({ id: 'confirmed-duplicate' });
    expect(pair[0]?.data?.certainty).toBe('confirmed');
    expect(pair[0]?.data?.cardinalityCanonical).toBe('N:1');
    expect(graph.edges).toHaveLength(demoInventory.relationships.length);
  });

  it('pairs transform inputs to outputs only where the metadata is unambiguous', () => {
    const base = { inputs: ['A__dll'], outputs: ['B__dll'], visualDefinition: null };
    expect(transformFlowPairs(base)).toEqual({ pairs: [['A__dll', 'B__dll']], ambiguous: false });
    expect(transformFlowPairs({ inputs: ['A__dll', 'B__dll'], outputs: ['C__dlm'], visualDefinition: null }))
      .toEqual({ pairs: [['A__dll', 'C__dlm'], ['B__dll', 'C__dlm']], ambiguous: false });
    expect(transformFlowPairs({ inputs: ['A__dll', 'B__dll'], outputs: ['C__dlm', 'D__dlm'], visualDefinition: null }))
      .toEqual({ pairs: [], ambiguous: true });

    const visual = {
      name: 'T', label: 'T', version: '1', layout: 'source' as const, truncated: false,
      nodes: [
        { id: 'L1', label: 'A__dll', type: 'LOAD_DATASET', action: 'load', top: 0, left: 0, fieldCount: 1, sourceCount: 0, summary: [] },
        { id: 'L2', label: 'B__dll', type: 'LOAD_DATASET', action: 'load', top: 0, left: 0, fieldCount: 1, sourceCount: 0, summary: [] },
        { id: 'X', label: 'Join', type: 'TRANSFORM', action: 'transform', top: 0, left: 0, fieldCount: 1, sourceCount: 2, summary: [] },
        { id: 'O1', label: 'C__dlm', type: 'OUTPUT', action: 'output', top: 0, left: 0, fieldCount: 1, sourceCount: 1, summary: [] },
        { id: 'O2', label: 'D__dlm', type: 'OUTPUT', action: 'output', top: 0, left: 0, fieldCount: 1, sourceCount: 1, summary: [] },
      ],
      edges: [
        { id: 'e1', source: 'L1', target: 'X', label: null },
        { id: 'e2', source: 'X', target: 'O1', label: null },
        { id: 'e3', source: 'L2', target: 'O2', label: null },
      ],
    };
    expect(transformFlowPairs({
      inputs: ['A__dll', 'B__dll'], outputs: ['C__dlm', 'D__dlm'], visualDefinition: visual,
    })).toEqual({ pairs: [['A__dll', 'C__dlm'], ['B__dll', 'D__dlm']], ambiguous: false });
  });

  it('traces upstream, downstream, and full paths over drawn edges', () => {
    const graph = buildErdGraph(demoInventory, { direction: 'LR', sortMode: 'connected', objectType: 'both' });
    // Medallion chain: Account_DLO --Legacy--> Account_Clean_DLO --Normalize--> Contact_DMO.
    const anchor = 'dlo:Account_Clean_DLO__dll';
    const downstream = erdTraceHighlight(graph.edges, 'downstream', anchor, null);
    expect(downstream.nodeIds.has('dlo:Account_DLO__dll')).toBe(false);
    expect(downstream.nodeIds.has('Contact_DMO__dlm')).toBe(true);
    expect(downstream.nodeIds.has('Account_DMO__dlm')).toBe(true);

    const upstream = erdTraceHighlight(graph.edges, 'upstream', anchor, null);
    expect(upstream.nodeIds.has('dlo:Account_DLO__dll')).toBe(true);
    expect(upstream.nodeIds.has('Contact_DMO__dlm')).toBe(false);

    const full = erdTraceHighlight(graph.edges, 'full', anchor, null);
    expect(full.nodeIds.has('dlo:Account_DLO__dll')).toBe(true);
    expect(full.nodeIds.has('Contact_DMO__dlm')).toBe(true);
    expect(full.edgeIds.size).toBeGreaterThan(upstream.edgeIds.size);

    expect(erdTraceHighlight(graph.edges, 'off', anchor, null).nodeIds.size).toBe(0);
    expect(erdTraceHighlight(graph.edges, 'full', null, null).nodeIds.size).toBe(0);

    // Display dimming follows the trace set and stays identity-preserving.
    const dimmed = erdDisplayNodes(graph.nodes, new Set(), '', downstream.nodeIds);
    const cleanNode = dimmed.find((node) => node.id === 'dlo:Account_DLO__dll')!;
    const tracedNode = dimmed.find((node) => node.id === 'Contact_DMO__dlm')!;
    expect(cleanNode.data.dimmed).toBe(true);
    expect(tracedNode.data.dimmed).toBe(false);
    expect(tracedNode.data.related).toBe(true);
  });
});
