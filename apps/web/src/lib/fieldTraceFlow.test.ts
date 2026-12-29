import { describe, expect, it } from 'vitest';
import { buildLineageGraph, traceFieldLineage } from '@dcat/exporters';
import { demoInventory } from '@dcat/test-fixtures';
import { buildFieldTraceFlow, fieldRefId, FIELD_HOP_WORDS } from './fieldTraceFlow.ts';

const graph = buildLineageGraph(demoInventory);

describe('buildFieldTraceFlow', () => {
  const trace = traceFieldLineage(graph, { object: 'OrderItem_DMO__dlm', field: 'ProductName__c' }, 'both');
  const { nodes, edges } = buildFieldTraceFlow(trace);

  it('puts sources left of the traced field and consumers right of it', () => {
    const start = nodes.find((node) => node.data.role === 'start')!;
    expect(start.position.x).toBe(0);
    const upstream = nodes.filter((node) => node.data.role === 'upstream');
    expect(upstream.length).toBeGreaterThan(0);
    for (const node of upstream) expect(node.position.x).toBeLessThan(0);
  });

  it('draws one edge per hop, left to right, with plain-language labels', () => {
    expect(edges).toHaveLength(trace.hops.length);
    const edge = edges[0]!;
    const source = nodes.find((node) => node.id === edge.source)!;
    const target = nodes.find((node) => node.id === edge.target)!;
    expect(source.position.x).toBeLessThan(target.position.x);
    expect(edge.label).toBe(`Transform · ${FIELD_HOP_WORDS.passthrough}`);
  });

  it('marks derived links dashed and named links solid', () => {
    const calculated = traceFieldLineage(graph, { object: 'OrderItem_DMO__dlm', field: 'LineTotal__c' }, 'upstream');
    const flow = buildFieldTraceFlow(calculated);
    expect(flow.edges.every((edge) => edge.style?.strokeDasharray === '7 5')).toBe(true);
    expect(edges.every((edge) => edge.style?.strokeDasharray === undefined)).toBe(true);
  });

  it('carries why a trace ends on the node where it ends', () => {
    const ended = nodes.filter((node) => node.data.stopReason);
    expect(ended.length).toBeGreaterThan(0);
    expect(ended[0]!.data.stopReason).toMatch(/\w/);
  });

  it('does not mark the traced field itself as an end', () => {
    const start = nodes.find((node) => node.data.role === 'start')!;
    expect(start.data.stopReason).toBeNull();
  });

  it('never stacks two fields in the same place', () => {
    const wide = traceFieldLineage(graph, { object: 'OrderItem_DLO__dll', field: 'Quantity__c' }, 'downstream');
    const flow = buildFieldTraceFlow(wide);
    const positions = flow.nodes.map((node) => `${node.position.x}:${node.position.y}`);
    expect(new Set(positions).size).toBe(positions.length);
  });

  it('is deterministic and keys fields case-insensitively', () => {
    expect(JSON.stringify(buildFieldTraceFlow(trace))).toBe(JSON.stringify({ nodes, edges }));
    expect(fieldRefId({ object: 'A__dlm', field: 'F__c' })).toBe(fieldRefId({ object: 'a__DLM', field: 'f__C' }));
  });
});
