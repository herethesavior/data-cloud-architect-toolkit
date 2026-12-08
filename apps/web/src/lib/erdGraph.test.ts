import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  applyErdPositions,
  buildErdGraph,
  countErdCardinalities,
  erdSourceHandleId,
  erdTargetHandleId,
  filterErdEdges,
  getErdPositions,
  nodeMatchesSearch,
  perspectiveCardinality,
} from './erdGraph.ts';

describe('ERD graph model', () => {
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
    const inventory = {
      ...demoInventory,
      relationships: [
        ...demoInventory.relationships,
        {
          ...demoInventory.relationships[0]!,
          id: 'unknown-relationship',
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
});
