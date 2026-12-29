import { describe, expect, it } from 'vitest';
import { explainTransform } from '@dcat/core';
import { demoRichTransformDetail, demoStreamingTransformDetail } from '@dcat/test-fixtures';
import {
  describeOrigins,
  exportTransformExplanationMarkdown,
  exportTransformFieldsCsv,
} from './transformExplanation.ts';

const explanation = explainTransform(demoRichTransformDetail);

describe('exportTransformFieldsCsv', () => {
  it('writes one row per output field with origins, how, and confidence', () => {
    const csv = exportTransformFieldsCsv(explanation);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('Output object,Output field,Built from,How,Expression,Confidence');
    expect(lines).toHaveLength(1 + 7 + 3);
    expect(csv).toContain('OrderItem_DMO__dlm,ProductName__c,Product_DLO__dll.ProductName__c,Copied as is,,Exact');
    expect(csv).toContain('Summarised');
  });

  it('limits rows to one output when asked', () => {
    const csv = exportTransformFieldsCsv(explanation, 'Product_DMO__dlm');
    expect(csv.trim().split('\n')).toHaveLength(1 + 3);
    expect(csv).not.toContain('OrderItem_DMO__dlm');
  });
});

describe('exportTransformExplanationMarkdown', () => {
  const markdown = exportTransformExplanationMarkdown(explanation, 'Enrich Order Items');

  it('describes steps in order, then each output as a table', () => {
    expect(markdown).toMatch(/^# How Enrich Order Items works/);
    expect(markdown).toContain("**Completed recent orders**: Keep only rows where Status__c is 'Completed'");
    expect(markdown).toContain('## Output: OrderItem_DMO__dlm');
    expect(markdown).toContain('| Field | Built from | How | Confidence |');
    expect(markdown).toContain('| LineTotal__c |');
    expect(markdown.indexOf('## Steps')).toBeLessThan(markdown.indexOf('## Output: OrderItem_DMO__dlm'));
  });

  it('keeps table cells intact when values contain pipes or line breaks', () => {
    const odd = explainTransform({
      definitions: [{
        nodes: {
          A: { action: 'load', sources: [], parameters: { dataset: { name: 'X__dll' }, fields: ['a'] } },
          F: {
            action: 'formula',
            sources: ['A'],
            parameters: { fields: [{ name: 'b', label: 'b', type: 'TEXT', formulaExpression: "a || '|'\nend" }] },
          },
          O: { action: 'outputD360', sources: ['F'], parameters: { name: 'Y__dlm', fieldsMappings: [{ sourceField: 'b', targetField: 'b' }] } },
        },
      }],
    });
    const row = exportTransformExplanationMarkdown(odd, 'Odd').split('\n').find((line) => line.startsWith('| b |'))!;
    expect(row.split(/(?<!\\)\|/)).toHaveLength(6);
    expect(row).not.toContain('\n');
  });

  it('writes the reason when no steps are available', () => {
    const text = exportTransformExplanationMarkdown(explainTransform(demoStreamingTransformDetail), 'Stream');
    expect(text).toContain('does not expose the steps');
    expect(text).not.toContain('## Steps');
  });
});

describe('describeOrigins', () => {
  it('summarises long origin lists', () => {
    const field = explanation.outputs[0]!.fields.find((candidate) => candidate.target === 'Id__c')!;
    expect(describeOrigins(field, 1)).toBe('OrderItem_DLO__dll.ItemId__c (+1 more)');
  });

  it('explains fields with no source field', () => {
    const field = {
      target: 'LoadedAt__c', source: 'LoadedAt__c', derivation: 'formula' as const,
      expression: 'now()', confidence: 'derived' as const, origins: [], via: [],
    };
    expect(describeOrigins(field)).toBe('No source field (constant or function)');
  });
});
