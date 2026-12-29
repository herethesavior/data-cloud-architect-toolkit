import { describe, expect, it } from 'vitest';
import {
  demoRichTransformDetail,
  demoStreamingTransformDetail,
  richTransformNodes,
  richTransformUi,
} from '@dcat/test-fixtures';
import { extractTransformLineage, parseTransformVisualDefinition } from './transformVisual.ts';

type Json = Record<string, unknown>;
const nodes = richTransformNodes as Record<string, Json>;
const params = (id: string) => nodes[id]!.parameters as Json;

/**
 * Contract for the structure Salesforce returns for batch transforms. These
 * assertions pin the shape the step parser is built against; if Salesforce (or
 * the fixture) drifts, this fails before the parser silently misreads it.
 */
describe('rich transform fixture: structure contract', () => {
  it('covers every action kind the explainer must understand', () => {
    const actions = new Set(Object.values(nodes).map((node) => node.action));
    expect([...actions].sort()).toEqual(
      ['aggregate', 'appendV2', 'filter', 'formula', 'join', 'load', 'outputD360', 'schema'],
    );
  });

  it('keeps `sources` pointing only at real top-level node ids', () => {
    for (const [id, node] of Object.entries(nodes)) {
      for (const source of node.sources as string[]) {
        expect(nodes[source], `${id} -> ${source}`).toBeDefined();
      }
    }
  });

  it('models canvas containers as grouping only', () => {
    const ui = richTransformUi.nodes as Record<string, Json>;
    const container = ui.TRANSFORM0!;
    expect(nodes.TRANSFORM0).toBeUndefined();
    const members = Object.keys(container.graph as Json).filter((key) => (container.graph as Json)[key] !== null);
    expect(members.sort()).toEqual(['DROP_FIELDS0', 'FORMULA0']);
    for (const member of members) expect(nodes[member]).toBeDefined();
    for (const node of Object.values(nodes)) {
      expect(node.sources as string[]).not.toContain('TRANSFORM0');
    }
  });

  it('uses the verified filter, join, formula, aggregate, and output parameter names', () => {
    const filter = params('FILTER0');
    expect(filter.filterBooleanLogic).toBe('1 AND (2 OR 3)');
    expect((filter.filterExpressions as Json[]).map((e) => e.operator)).toEqual(['EQUAL', 'GREATER_OR_EQUAL', 'IN_RANGE']);
    expect(params('JOIN0')).toMatchObject({ joinType: 'INNER', leftKeys: ['OrderId__c'], rightKeys: ['OrderId__c'], rightQualifier: 'ORD' });
    expect(params('JOIN1').joinType).toBe('LEFT_OUTER');
    expect(params('APPEND0').fieldMappings).toEqual(expect.arrayContaining([{ top: 'ItemId__c', bottom: 'ItemId__c' }]));
    expect((params('FORMULA0').fields as Json[])[0]).toHaveProperty('formulaExpression');
    expect(params('AGGREGATE0').groupings).toEqual(['ProductId__c']);
    expect((params('AGGREGATE0').aggregations as Json[])[0]).toMatchObject({ action: 'SUM', source: 'LineTotal__c' });
    expect(params('OUTPUT0').fieldsMappings).toEqual(expect.arrayContaining([{ sourceField: 'ORD.AccountId__c', targetField: 'AccountId__c' }]));
  });

  it('keeps formula expressions entity-encoded like the live API', () => {
    const [lineTotal, tier] = params('FORMULA0').fields as Json[];
    expect(String(lineTotal!.formulaExpression)).toContain('&quot;');
    expect(String(tier!.formulaExpression)).toContain('&#39;');
    expect(String(tier!.formulaExpression)).toContain('&gt;');
  });

  it('exposes no step graph for streaming transforms', () => {
    const [definition] = demoStreamingTransformDetail.definitions as Json[];
    expect(definition).toEqual({ type: 'STL_HIDDEN', version: '66.0' });
  });
});

describe('rich transform fixture: existing canvas parser stays safe on real shapes', () => {
  it('reads inputs and outputs without throwing on null graph entries', () => {
    const lineage = extractTransformLineage(demoRichTransformDetail);
    expect(lineage.inputs).toEqual(
      expect.arrayContaining(['Order_DLO__dll', 'OrderItem_DLO__dll', 'Product_DLO__dll', 'OrderItemArchive_DLO__dll']),
    );
    expect(lineage.outputs).toEqual(expect.arrayContaining(['OrderItem_DMO__dlm', 'Product_DMO__dlm']));
  });

  it('builds a canvas graph and returns null for a streaming definition', () => {
    const visual = parseTransformVisualDefinition(demoRichTransformDetail);
    expect(visual).not.toBeNull();
    expect(visual!.nodes.length).toBeGreaterThanOrEqual(10);
    expect(visual!.edges.length).toBeGreaterThan(0);
    expect(parseTransformVisualDefinition(demoStreamingTransformDetail)).toBeNull();
  });
});
