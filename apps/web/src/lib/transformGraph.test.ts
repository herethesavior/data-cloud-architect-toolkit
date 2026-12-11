import { describe, expect, it } from 'vitest';
import type { TransformVisualDefinition, TransformVisualNode } from '@dcat/core';
import { buildTransformFlow, TRANSFORM_NODE_WIDTH, transformNodeHeight } from './transformGraph.ts';

function node(id: string, left: number, top: number, extra: Partial<TransformVisualNode> = {}): TransformVisualNode {
  return {
    id,
    label: extra.label ?? id,
    type: extra.type ?? 'TRANSFORM',
    action: extra.action ?? 'transform',
    description: extra.description ?? null,
    top,
    left,
    fieldCount: extra.fieldCount ?? 2,
    sourceCount: extra.sourceCount ?? 0,
    summary: extra.summary ?? ['2 mapped fields'],
  };
}

function definition(
  nodes: TransformVisualNode[],
  edges: Array<[string, string]>,
): TransformVisualDefinition {
  return {
    name: 'Test_Transform',
    label: 'Test Transform',
    version: '1',
    layout: 'source',
    truncated: false,
    nodes,
    edges: edges.map(([source, target]) => ({ id: `${source}->${target}`, source, target, label: null })),
  };
}

function positionsOf(def: TransformVisualDefinition) {
  const { nodes } = buildTransformFlow(def);
  return new Map(nodes.map((flowNode) => [flowNode.id, flowNode.position]));
}

function expectNoOverlaps(def: TransformVisualDefinition) {
  const { nodes, edges } = buildTransformFlow(def);
  const byId = new Map(def.nodes.map((entry) => [entry.id, entry]));
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      const aNode = byId.get(a.id)!;
      const bNode = byId.get(b.id)!;
      const aHeight = transformNodeHeight(aNode);
      const bHeight = transformNodeHeight(bNode);
      const xOverlap = a.position.x < b.position.x + TRANSFORM_NODE_WIDTH
        && b.position.x < a.position.x + TRANSFORM_NODE_WIDTH;
      const yOverlap = a.position.y < b.position.y + bHeight
        && b.position.y < a.position.y + aHeight;
      expect(xOverlap && yOverlap, `${a.id} must not overlap ${b.id}`).toBe(false);
    }
  }
  const flowById = new Map(nodes.map((flowNode) => [flowNode.id, flowNode]));
  for (const edge of edges) {
    const source = flowById.get(edge.source)!;
    const target = flowById.get(edge.target)!;
    const arrowChannel = target.position.x - (source.position.x + TRANSFORM_NODE_WIDTH);
    expect(arrowChannel, `${edge.source}->${edge.target} needs a visible arrow channel`).toBeGreaterThanOrEqual(48);
  }
}

describe('buildTransformFlow layout', () => {
  it('widens a tightly spaced chain so every arrow has a channel', () => {
    const def = definition(
      [node('A', 72, 72), node('B', 316, 72), node('C', 560, 72)],
      [['A', 'B'], ['B', 'C']],
    );

    const positions = positionsOf(def);

    expect(positions.get('A')).toEqual({ x: 72, y: 72 });
    expect(positions.get('B')!.x).toBeGreaterThanOrEqual(72 + TRANSFORM_NODE_WIDTH + 48);
    expect(positions.get('C')!.x).toBeGreaterThanOrEqual(positions.get('B')!.x + TRANSFORM_NODE_WIDTH + 48);
    expectNoOverlaps(def);
  });

  it('de-overlaps a Salesforce-style layout with 140px columns and a fan-in join', () => {
    const def = definition(
      [
        node('LOAD1', 112, 112, { label: 'Orders_DLO__dll', summary: ['Input: Orders_DLO__dll', '12 fields'] }),
        node('LOAD2', 112, 222, { label: 'OrderItems_DLO__dll', summary: ['Input: OrderItems_DLO__dll', '6 fields'] }),
        node('JOIN', 252, 160, { label: 'Join order items', summary: ['9 mapped fields', '2 upstream sources'] }),
        node('CLEAN', 392, 160, { label: 'Clean totals' }),
        node('OUT', 532, 160, { label: 'Order_DMO__dlm', type: 'OUTPUT', action: 'output' }),
      ],
      [['LOAD1', 'JOIN'], ['LOAD2', 'JOIN'], ['JOIN', 'CLEAN'], ['CLEAN', 'OUT']],
    );

    expectNoOverlaps(def);
  });

  it('keeps an already well-spaced source layout exactly where Salesforce put it', () => {
    const def = definition(
      [node('A', 40, 80), node('B', 400, 80), node('C', 400, 320), node('OUT', 760, 200)],
      [['A', 'B'], ['A', 'C'], ['B', 'OUT'], ['C', 'OUT']],
    );

    const positions = positionsOf(def);

    expect(positions.get('A')).toEqual({ x: 40, y: 80 });
    expect(positions.get('B')).toEqual({ x: 400, y: 80 });
    expect(positions.get('C')).toEqual({ x: 400, y: 320 });
    expect(positions.get('OUT')).toEqual({ x: 760, y: 200 });
    expectNoOverlaps(def);
  });

  it('pushes a wrapped generated-layout target to the right of its source', () => {
    const def: TransformVisualDefinition = {
      ...definition(
        Array.from({ length: 9 }, (_, index) => node(`N${index}`, 64 + (index % 4) * 220, 64 + Math.floor(index / 4) * 132)),
        Array.from({ length: 8 }, (_, index) => [`N${index}`, `N${index + 1}`] as [string, string]),
      ),
      layout: 'generated',
    };

    expectNoOverlaps(def);
  });

  it('separates unconnected steps that Salesforce stacked on top of each other', () => {
    const def = definition(
      [node('A', 100, 100), node('B', 110, 130), node('C', 120, 165)],
      [],
    );

    expectNoOverlaps(def);
  });

  it('terminates with finite positions for a cyclic definition', () => {
    const def = definition(
      [node('A', 0, 0), node('B', 100, 0), node('C', 200, 0)],
      [['A', 'B'], ['B', 'C'], ['C', 'A']],
    );

    const { nodes } = buildTransformFlow(def);

    expect(nodes).toHaveLength(3);
    for (const flowNode of nodes) {
      expect(Number.isFinite(flowNode.position.x)).toBe(true);
      expect(Number.isFinite(flowNode.position.y)).toBe(true);
    }
  });

  it('leaves a single step untouched', () => {
    const def = definition([node('ONLY', 123, 45)], []);

    expect(positionsOf(def).get('ONLY')).toEqual({ x: 123, y: 45 });
  });

  it('estimates taller cards for longer labels, descriptions, and summaries', () => {
    const base = node('A', 0, 0);
    const rich = node('B', 0, 0, {
      label: 'A considerably longer step label that wraps',
      description: 'Explains what this transform step does to the data',
      summary: ['one', 'two', 'three', 'four'],
    });

    expect(transformNodeHeight(rich)).toBeGreaterThan(transformNodeHeight(base));
  });
});
