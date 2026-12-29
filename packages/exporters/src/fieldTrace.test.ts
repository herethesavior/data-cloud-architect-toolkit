import { describe, expect, it } from 'vitest';
import type { DataTransform, InventorySnapshot } from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';
import { analyzeImpact, buildImpactTargets } from './impact.ts';
import {
  describeFieldHop,
  exportFieldTraceMarkdown,
  linkedFieldNames,
  listTraceableObjects,
  suggestFieldTraces,
  traceFieldLineage,
} from './fieldTrace.ts';
import { buildLineageGraph } from './lineage.ts';

const graph = buildLineageGraph(demoInventory);
const enrich = demoInventory.dataTransforms.find((transform) => transform.apiName === 'Enrich_Order_Items__dtm')!;

describe('transform field links on lineage edges', () => {
  it('carries input and output field links without changing the graph shape', () => {
    const without = buildLineageGraph({
      ...demoInventory,
      dataTransforms: demoInventory.dataTransforms.map((transform) => ({ ...transform, fieldFlow: undefined })),
    });
    expect(graph.nodes).toHaveLength(without.nodes.length);
    expect(graph.edges).toHaveLength(without.edges.length);

    const input = graph.edges.find((edge) => edge.id === 'transform-input:Enrich_Order_Items__dtm:Product_DLO__dll')!;
    expect(input.fieldLinks).toContainEqual(
      expect.objectContaining({ sourceField: 'ProductName__c', targetField: 'OrderItem_DMO__dlm.ProductName__c' }),
    );
    const output = graph.edges.find((edge) => edge.id === 'transform-output:Enrich_Order_Items__dtm:OrderItem_DMO__dlm')!;
    expect(output.fieldLinks).toContainEqual(
      expect.objectContaining({ sourceField: 'Product_DLO__dll.ProductName__c', targetField: 'ProductName__c' }),
    );
  });
});

describe('traceFieldLineage', () => {
  it('follows a DMO field upstream through the transform to its source DLO field', () => {
    const trace = traceFieldLineage(graph, { object: 'OrderItem_DMO__dlm', field: 'ProductName__c' }, 'upstream');
    expect(trace.hops).toHaveLength(1);
    expect(trace.hops[0]).toMatchObject({
      via: 'transform',
      viaLabel: 'Enrich Order Items',
      kind: 'passthrough',
      confidence: 'exact',
      direction: 'upstream',
      distance: 1,
      from: { object: 'Product_DLO__dll', field: 'ProductName__c', kind: 'dlo' },
      to: { object: 'OrderItem_DMO__dlm', field: 'ProductName__c', kind: 'dmo' },
    });
    expect(trace.refs.map((ref) => `${ref.object}.${ref.field}`)).toEqual([
      'OrderItem_DMO__dlm.ProductName__c',
      'Product_DLO__dll.ProductName__c',
    ]);
  });

  it('follows a source field downstream and labels calculations', () => {
    const trace = traceFieldLineage(graph, { object: 'OrderItem_DLO__dll', field: 'Quantity__c' }, 'downstream');
    const toTotal = trace.hops.find((hop) => hop.to.field === 'LineTotal__c' && hop.to.object === 'OrderItem_DMO__dlm')!;
    expect(toTotal).toMatchObject({ kind: 'derived', confidence: 'derived', direction: 'downstream', distance: 1 });
    expect(toTotal.note).toMatch(/Calculated as/);
    const sold = trace.hops.find((hop) => hop.to.field === 'TotalSold__c')!;
    expect(sold.kind).toBe('aggregate');
  });

  it('explains where it stops instead of guessing', () => {
    const upstream = traceFieldLineage(graph, { object: 'OrderItem_DMO__dlm', field: 'ProductName__c' }, 'upstream');
    expect(upstream.stops).toHaveLength(1);
    expect(upstream.stops[0]!.ref.object).toBe('Product_DLO__dll');
    expect(upstream.stops[0]!.reason).toMatch(/data stream|Nothing in this snapshot feeds/);

    const unknown = traceFieldLineage(graph, { object: 'NoSuch__dlm', field: 'x' }, 'both');
    expect(unknown.hops).toEqual([]);
    expect(unknown.stops.map((stop) => stop.reason).join(' ')).toMatch(/not in this snapshot/);
  });

  it('also follows DLO-to-DMO mappings', () => {
    const mapping = demoInventory.mappings.find((candidate) => candidate.fieldMappings.length > 0)!;
    const link = mapping.fieldMappings[0]!;
    const trace = traceFieldLineage(graph, { object: mapping.sourceObject, field: link.sourceField }, 'downstream');
    expect(trace.hops).toContainEqual(expect.objectContaining({
      via: 'mapping',
      confidence: 'exact',
      to: expect.objectContaining({ object: mapping.targetObject, field: link.targetField }),
    }));
  });

  it('matches names case-insensitively and survives cycles', () => {
    const loop: InventorySnapshot = {
      ...demoInventory,
      dataTransforms: [{
        ...enrich,
        apiName: 'Loop',
        inputs: ['Order_DLO__dll'],
        outputs: ['Order_DLO__dll'],
        fieldFlow: [
          { fromObject: 'order_dlo__dll', fromField: 'status__c', toObject: 'Order_DLO__dll', toField: 'Copy__c', kind: 'passthrough', confidence: 'exact', via: null },
          { fromObject: 'Order_DLO__dll', fromField: 'Copy__c', toObject: 'Order_DLO__dll', toField: 'Status__c', kind: 'passthrough', confidence: 'exact', via: null },
        ],
      } as DataTransform],
    };
    const trace = traceFieldLineage(buildLineageGraph(loop), { object: 'ORDER_DLO__DLL', field: 'STATUS__C' }, 'both');
    expect(trace.hops.length).toBeGreaterThan(0);
    expect(trace.hops.length).toBeLessThan(10);
  });

  it('caps depth and says so', () => {
    const chain = Array.from({ length: 8 }, (_, index) => ({
      fromObject: `Order_DLO__dll`,
      fromField: `f${index}`,
      toObject: 'Order_DLO__dll',
      toField: `f${index + 1}`,
      kind: 'passthrough' as const,
      confidence: 'exact' as const,
      via: null,
    }));
    const long: InventorySnapshot = {
      ...demoInventory,
      dataTransforms: [{ ...enrich, apiName: 'Chain', inputs: ['Order_DLO__dll'], outputs: ['Order_DLO__dll'], fieldFlow: chain }],
    };
    const trace = traceFieldLineage(buildLineageGraph(long), { object: 'Order_DLO__dll', field: 'f0' }, 'downstream', 3);
    expect(trace.truncated).toBe(true);
    expect(Math.max(...trace.hops.map((hop) => hop.distance))).toBe(3);
  });
});

describe('a trace that hits its field cap says so', () => {
  it('marks the trace truncated and explains where it stopped', () => {
    const fan = Array.from({ length: 450 }, (_, index) => ({
      fromObject: 'Order_DLO__dll',
      fromField: 'Status__c',
      toObject: 'Order_DLO__dll',
      toField: `copy_${index}`,
      kind: 'passthrough' as const,
      confidence: 'exact' as const,
      via: null,
    }));
    const wide: InventorySnapshot = {
      ...demoInventory,
      dataTransforms: [{ ...enrich, apiName: 'Fan', inputs: ['Order_DLO__dll'], outputs: ['Order_DLO__dll'], fieldFlow: fan }],
    };
    const trace = traceFieldLineage(buildLineageGraph(wide), { object: 'Order_DLO__dll', field: 'Status__c' }, 'downstream');
    expect(trace.refs).toHaveLength(400);
    expect(trace.truncated).toBe(true);
    expect(trace.stops.some((stop) => /first 400 fields/.test(stop.reason))).toBe(true);
    expect(exportFieldTraceMarkdown(trace, 'demo')).toContain('cut short');
  });

  it('does not claim truncation for an ordinary trace', () => {
    expect(traceFieldLineage(graph, { object: 'OrderItem_DMO__dlm', field: 'ProductName__c' }, 'upstream').truncated).toBe(false);
  });
});

describe('field trace output', () => {
  const trace = traceFieldLineage(graph, { object: 'OrderItem_DMO__dlm', field: 'LineTotal__c' }, 'upstream');

  it('describes a hop in one sentence', () => {
    const hop = trace.hops[0]!;
    expect(describeFieldHop(hop)).toMatch(/→ OrderItem_DMO__dlm\.LineTotal__c: calculated by transform "Enrich Order Items"/);
  });

  it('writes a Markdown handover note with stops and grounding', () => {
    const markdown = exportFieldTraceMarkdown(trace, 'demo-uat');
    expect(markdown).toContain('# Field trace: OrderItem_DMO__dlm.LineTotal__c');
    expect(markdown).toContain('## Where it comes from');
    expect(markdown).toContain('derived by DCAT');
    expect(markdown).toContain('Stops at');
    expect(markdown).not.toContain('## What it feeds');
  });
});

describe('insights and segments as consumers of a field', () => {
  it('shows a KPI summing a field and labels it a summary', () => {
    const trace = traceFieldLineage(graph, { object: 'Order_DMO__dlm', field: 'Amount' }, 'downstream');
    const hop = trace.hops.find((candidate) => candidate.via === 'insight')!;
    expect(hop).toMatchObject({
      kind: 'aggregate',
      confidence: 'derived',
      note: 'SUM(Order_DMO__dlm.Amount)',
      to: { object: 'Account_Engagement_Score', field: 'total_spend__c', kind: 'insight' },
    });
    expect(describeFieldHop(hop)).toBe(
      'Order_DMO__dlm.Amount → Account_Engagement_Score.total_spend__c: summarised by insight "Account Engagement Score" (SUM(Order_DMO__dlm.Amount))',
    );
  });

  it('shows the audience rule that reads a field, and says where that ends', () => {
    const trace = traceFieldLineage(graph, { object: 'Account_DMO__dlm', field: 'AnnualRevenue' }, 'downstream');
    const hop = trace.hops.find((candidate) => candidate.via === 'segment')!;
    expect(hop).toMatchObject({ kind: 'used', confidence: 'exact', to: { object: 'Engaged_Accounts_Segment', field: 'Audience rule', kind: 'segment' } });
    expect(hop.note).toMatch(/^Includes records where Annual revenue greater than or equal 100000/);
    const stop = trace.stops.find((candidate) => candidate.ref.kind === 'segment');
    expect(stop?.reason).toMatch(/Used by|Nothing in this snapshot uses/);
  });

  it('treats a bare reference as a copy and traces upstream through an insight', () => {
    const trace = traceFieldLineage(graph, { object: 'Account_Engagement_Score', field: 'account_id__c' }, 'upstream');
    expect(trace.hops[0]).toMatchObject({ via: 'insight', kind: 'passthrough', confidence: 'exact', from: { object: 'Account_DMO__dlm', field: 'Id' } });
  });

  it('never suggests an insight or segment as a place to start', () => {
    for (const ref of suggestFieldTraces(graph, 50)) expect(['insight', 'segment']).not.toContain(ref.kind);
  });
});

describe('starting points', () => {
  it('suggests varied fields that something feeds, calculated ones first', () => {
    const suggestions = suggestFieldTraces(graph, 4);
    expect(suggestions).toHaveLength(4);
    expect(new Set(suggestions.map((ref) => ref.object.toLowerCase())).size).toBeGreaterThan(1);
    for (const ref of suggestions) {
      expect(traceFieldLineage(graph, ref, 'upstream').hops.length).toBeGreaterThan(0);
    }
  });

  it('lists fields that only appear in links, so they can be picked', () => {
    expect(linkedFieldNames(graph, 'OrderItem_DMO__dlm')).toEqual(
      expect.arrayContaining(['LineTotal__c', 'OrderTier__c', 'ProductName__c']),
    );
    expect(linkedFieldNames(graph, 'no_such_object')).toEqual([]);
  });
});

describe('listTraceableObjects', () => {
  it('lists objects with fields, sorted by label', () => {
    const objects = listTraceableObjects(demoInventory);
    expect(objects.length).toBeGreaterThan(0);
    expect(objects.every((object) => object.fields.length > 0)).toBe(true);
    const labels = objects.map((object) => object.label);
    expect([...labels].sort((a, b) => a.localeCompare(b))).toEqual(labels);
  });
});

describe('change impact picks up transform field links', () => {
  it('finds an exact field match on the transform step for a DLO field', () => {
    const inventory = structuredClone(demoInventory);
    const product = inventory.dlos.find((dlo) => dlo.apiName === 'Product_DLO__dll')!;
    product.fields = [...product.fields, { ...product.fields[0]!, apiName: 'ProductName__c', label: 'Product Name' }];
    const target = buildImpactTargets(inventory).find((candidate) =>
      candidate.kind === 'field' && candidate.fieldApiName === 'ProductName__c' && candidate.nodeId === 'dlo:Product_DLO__dll')!;
    expect(target).toBeDefined();

    const result = analyzeImpact(inventory, target, { direction: 'downstream', depth: 'direct' });

    const exact = result.items
      .flatMap((item) => item.steps)
      .filter((step) => step.kind === 'field-mapping' && step.edgeId.startsWith('transform-input:Enrich_Order_Items__dtm'));
    expect(exact.length).toBeGreaterThan(0);
    expect(exact[0]!.objectLevelOnly).toBe(false);
  });
});
