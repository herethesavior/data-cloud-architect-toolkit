import { describe, expect, it } from 'vitest';
import { demoRichTransformDetail, demoStreamingTransformDetail } from '@dcat/test-fixtures';
import {
  decodeEntities,
  describeFilterCondition,
  describeFilterLogic,
  explainTransform,
  extractExpressionReferences,
  transformExplanationSchema,
  type TransformExplanation,
} from './transformSteps.ts';

const explanation: TransformExplanation = explainTransform(demoRichTransformDetail);
const step = (id: string) => explanation.steps.find((candidate) => candidate.id === id)!;
const output = (dataset: string) => explanation.outputs.find((candidate) => candidate.dataset === dataset)!;
const field = (dataset: string, target: string) => output(dataset).fields.find((candidate) => candidate.target === target)!;

describe('decodeEntities', () => {
  it('decodes named and numeric entities once', () => {
    expect(decodeEntities('&quot;A&quot; &gt;= &#39;x&#39; &amp;&amp; &lt;&#x41;')).toBe(`"A" >= 'x' && <A`);
    expect(decodeEntities('&amp;quot;')).toBe('&quot;');
  });
});

describe('decodeEntities: malformed numeric entities', () => {
  it.each(['&#x110000;', '&#99999999999999999999;', '&#xD800;', '&#xDFFF;', '&#xFFFFFFFFFF;'])(
    'keeps %s as written instead of throwing',
    (entity) => {
      expect(() => decodeEntities(`a ${entity} b`)).not.toThrow();
      expect(decodeEntities(`a ${entity} b`)).toBe(`a ${entity} b`);
    },
  );

  it('still decodes valid code points, including the highest', () => {
    expect(decodeEntities('&#x41;&#66;&#x10FFFF;')).toBe(`AB${String.fromCodePoint(0x10ffff)}`);
  });

  it('does not let one bad entity stop a transform from being explained', () => {
    const result = explainTransform({
      definitions: [{
        nodes: {
          A: { action: 'load', sources: [], parameters: { dataset: { name: 'X__dll' }, fields: ['f'] } },
          F: { action: 'formula', sources: ['A'], parameters: { fields: [{ name: 'g', label: 'g', type: 'TEXT', formulaExpression: 'upper(&quot;f&quot;) || &#x110000;' }] } },
          O: { action: 'outputD360', sources: ['F'], parameters: { name: 'Y__dlm', fieldsMappings: [{ sourceField: 'g', targetField: 'g' }] } },
        },
      }],
    });
    expect(result.supported).toBe(true);
    expect(result.outputs[0]!.fields[0]!.origins).toEqual([{ dataset: 'X__dll', field: 'f' }]);
  });
});

describe('extractExpressionReferences', () => {
  it('reads quoted, qualified, and bare identifiers but not literals or functions', () => {
    const refs = extractExpressionReferences(
      `case when &quot;ORD.TotalAmount__c&quot; &gt;= 1000 and Region__c = &#39;EMEA and APAC&#39; then upper(Name__c) else now() end`,
    );
    expect(refs).toEqual(expect.arrayContaining(['ORD.TotalAmount__c', 'Region__c', 'Name__c']));
    expect(refs).not.toContain('EMEA');
    expect(refs).not.toContain('upper');
    expect(refs).not.toContain('now');
    expect(refs).not.toContain('case');
  });

  it('returns nothing for constant expressions', () => {
    expect(extractExpressionReferences('now()')).toEqual([]);
    expect(extractExpressionReferences('row_number()')).toEqual([]);
  });
});

describe('describeFilterCondition', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ field: 'Status', operator: 'EQUAL', operands: ['Active'], type: 'TEXT' }, "Status is 'Active'"],
    [{ field: 'Status', operator: 'EQUAL', operands: ['A', 'B'], type: 'TEXT' }, "Status is one of 'A', 'B'"],
    [{ field: 'Flag', operator: 'NOT', operands: ['true'], type: 'BOOLEAN' }, 'Flag is not true'],
    [{ field: 'Amount', operator: 'GREATER_OR_EQUAL', operands: ['100'], type: 'NUMBER' }, 'Amount is at least 100'],
    [{ field: 'Amount', operator: 'LESS_THAN', operands: ['5'], type: 'NUMBER' }, 'Amount is less than 5'],
    [
      { field: 'D', operator: 'IN_RANGE', operands: ['2026-01-01', '2026-12-31'], type: 'DATE_ONLY' },
      "D is between '2026-01-01' and '2026-12-31'",
    ],
    [{ field: 'Email', operator: 'IS_NULL', operands: [], type: 'TEXT' }, 'Email is empty'],
    [{ field: 'Email', operator: 'IS_NOT_NULL', operands: [], type: 'TEXT' }, 'Email is not empty'],
    [{ field: 'Name', operator: 'CONTAINS', operands: ['x'], type: 'TEXT' }, "Name contains 'x'"],
    [{ field: 'Name', operator: 'SOMETHING_NEW', operands: ['x'], type: 'TEXT' }, "Name something new 'x'"],
  ];
  it.each(cases)('describes %j', (expression, expected) => {
    expect(describeFilterCondition(expression)?.text).toBe(expected);
  });

  it('rejects an expression with no field', () => {
    expect(describeFilterCondition({ operator: 'EQUAL' })).toBeNull();
  });
});

describe('describeFilterLogic', () => {
  it('applies boolean logic with grouping', () => {
    expect(describeFilterLogic(['A', 'B', 'C'], '1 AND (2 OR 3)').text).toBe('A and (B or C)');
  });
  it('ands conditions when no logic is given', () => {
    expect(describeFilterLogic(['A', 'B'], null)).toEqual({ text: 'A and B', logicUsed: false });
  });
  it('never mistakes words inside conditions for operators', () => {
    expect(describeFilterLogic(["Name is 'Tom and Jerry'", 'B'], '1 OR 2').text).toBe("Name is 'Tom and Jerry' or B");
  });
  it('falls back to AND for unsafe or out-of-range logic', () => {
    expect(describeFilterLogic(['A', 'B'], '1 AND 9').logicUsed).toBe(false);
    expect(describeFilterLogic(['A', 'B'], '1; DROP').logicUsed).toBe(false);
  });
});

describe('explainTransform: steps', () => {
  it('validates against its schema and flags nothing as unexplained for the fixture', () => {
    expect(transformExplanationSchema.safeParse(explanation).success).toBe(true);
    expect(explanation.supported).toBe(true);
    expect(explanation.unexplained).toBe(0);
    expect(explanation.truncated).toBe(false);
  });

  it('orders steps so every step follows its sources', () => {
    const index = new Map(explanation.steps.map((candidate, position) => [candidate.id, position]));
    for (const candidate of explanation.steps) {
      for (const source of candidate.sources) {
        expect(index.get(source)!).toBeLessThan(index.get(candidate.id)!);
      }
    }
  });

  it('explains the filter with its boolean logic in plain language', () => {
    expect(step('FILTER0').sentence).toBe(
      "Keep only rows where Status__c is 'Completed' and (TotalAmount__c is at least 100 or OrderDate__c is between '2026-01-01' and '2026-12-31').",
    );
    expect(step('FILTER0').details.map((d) => d.label)).toContain('Logic');
  });

  it('explains joins by type, naming both sides', () => {
    expect(step('JOIN0').sentence).toBe(
      'Keep only rows that match in both "Current and archived items" and "Completed recent orders" where OrderId__c = OrderId__c.',
    );
    expect(step('JOIN1').sentence).toBe(
      'Keep every row from "Attach order" and add the matching Product_DLO__dll data where ProductId__c = ProductId__c.',
    );
    expect(step('JOIN1').details).toContainEqual({ label: 'Right-hand fields are named', value: 'PRD.<field>' });
  });

  it('decodes formula text and explains aggregates, appends, selects, and outputs', () => {
    const formula = step('FORMULA0');
    expect(formula.sentence).toBe('Add calculated fields: Line Total, Order Tier, Loaded At.');
    expect(formula.details.find((d) => d.label.startsWith('Order Tier'))!.value)
      .toBe(`case when "ORD.TotalAmount__c" >= 1000 then 'Large' else 'Standard' end`);
    expect(step('AGGREGATE0').sentence).toBe('Group rows by ProductId__c and calculate the total of LineTotal__c, count of ItemId__c.');
    expect(step('APPEND0').sentence).toContain('Stack the rows of OrderItemArchive_DLO__dll underneath OrderItem_DLO__dll');
    expect(step('DROP_FIELDS0').sentence).toBe('Remove the field: PRD.ListPrice__c.');
    expect(step('OUTPUT0').sentence).toBe('Write 7 fields to OrderItem_DMO__dlm, replacing all existing rows.');
    expect(step('OUTPUT1').sentence).toContain('updating matching rows and adding new ones');
  });

  it('keeps canvas containers as groups of real steps', () => {
    expect(explanation.groups).toEqual([
      expect.objectContaining({ id: 'TRANSFORM0', label: 'Shape line items', stepIds: ['DROP_FIELDS0', 'FORMULA0'] }),
    ]);
    expect(step('FORMULA0').group).toBe('TRANSFORM0');
    expect(explanation.steps.some((candidate) => candidate.id === 'TRANSFORM0')).toBe(false);
  });
});

describe('explainTransform: field lineage', () => {
  it('traces a plain pass-through to its source DLO field', () => {
    const id = field('OrderItem_DMO__dlm', 'Id__c');
    expect(id).toMatchObject({ source: 'ItemId__c', derivation: 'renamed', confidence: 'exact' });
    expect(id.origins).toEqual(
      expect.arrayContaining([
        { dataset: 'OrderItem_DLO__dll', field: 'ItemId__c' },
        { dataset: 'OrderItemArchive_DLO__dll', field: 'ItemId__c' },
      ]),
    );
  });

  it('follows right-hand join fields through their qualifier', () => {
    const name = field('OrderItem_DMO__dlm', 'ProductName__c');
    expect(name.origins).toEqual([{ dataset: 'Product_DLO__dll', field: 'ProductName__c' }]);
    expect(name.via.map((hop) => hop.kind)).toContain('join');
    const account = field('OrderItem_DMO__dlm', 'AccountId__c');
    expect(account.origins).toEqual([{ dataset: 'Order_DLO__dll', field: 'AccountId__c' }]);
  });

  it('resolves formula fields to the fields they read and keeps the expression', () => {
    const total = field('OrderItem_DMO__dlm', 'LineTotal__c');
    expect(total).toMatchObject({ derivation: 'formula', confidence: 'derived', expression: '"Quantity__c" * "UnitPrice__c"' });
    expect(new Set(total.origins.map((origin) => origin.field))).toEqual(new Set(['Quantity__c', 'UnitPrice__c']));
    const tier = field('OrderItem_DMO__dlm', 'OrderTier__c');
    expect(tier.origins).toEqual([{ dataset: 'Order_DLO__dll', field: 'TotalAmount__c' }]);
  });

  it('traces aggregates through the calculated field they sum', () => {
    const sold = field('Product_DMO__dlm', 'TotalSold__c');
    expect(sold).toMatchObject({ derivation: 'aggregate', confidence: 'derived', expression: 'SUM(LineTotal__c)' });
    expect(sold.origins.map((origin) => origin.field)).toEqual(expect.arrayContaining(['Quantity__c', 'UnitPrice__c']));
    const key = field('Product_DMO__dlm', 'ProductKey__c');
    expect(key.derivation).toBe('renamed');
    expect(key.origins.map((origin) => origin.dataset)).toEqual(
      expect.arrayContaining(['OrderItem_DLO__dll', 'OrderItemArchive_DLO__dll']),
    );
  });

  it('keeps a branch-specific hop off the field and on the flow of that origin', () => {
    const id = field('OrderItem_DMO__dlm', 'Id__c');
    expect(id.origins).toHaveLength(2);
    expect(id.via.some((hop) => hop.kind === 'append')).toBe(false);
    const archiveFlow = explanation.fieldFlow.find(
      (flow) => flow.fromObject === 'OrderItemArchive_DLO__dll' && flow.toField === 'Id__c',
    )!;
    expect(archiveFlow.via).toBe('Stacked in from OrderItemArchive_DLO__dll');
    const currentFlow = explanation.fieldFlow.find(
      (flow) => flow.fromObject === 'OrderItem_DLO__dll' && flow.toField === 'Id__c',
    )!;
    expect(currentFlow.via).toBeNull();
  });

  it('lists every step that can affect an output, in execution order', () => {
    const ids = output('Product_DMO__dlm').upstreamStepIds;
    expect(ids).toEqual(expect.arrayContaining(['FILTER0', 'JOIN0', 'JOIN1', 'FORMULA0', 'AGGREGATE0']));
    expect(ids.indexOf('FILTER0')).toBeLessThan(ids.indexOf('JOIN0'));
    expect(ids).not.toContain('OUTPUT0');
  });

  it('emits a compact field flow for the snapshot', () => {
    expect(explanation.fieldFlow).toContainEqual({
      fromObject: 'Product_DLO__dll',
      fromField: 'ProductName__c',
      toObject: 'OrderItem_DMO__dlm',
      toField: 'ProductName__c',
      kind: 'passthrough',
      confidence: 'exact',
      via: 'Matched in from Product_DLO__dll where ProductId__c = ProductId__c',
    });
    expect(explanation.fieldFlow.every((flow) => flow.toObject.endsWith('__dlm'))).toBe(true);
  });
});

describe('explainTransform: resilience', () => {
  it('reports a streaming definition as not exposed rather than failing', () => {
    const result = explainTransform(demoStreamingTransformDetail);
    expect(result).toMatchObject({ supported: false, steps: [], outputs: [], fieldFlow: [] });
    expect(result.reason).toMatch(/does not expose/);
  });

  it.each([null, undefined, 42, 'text', [], {}, { definitions: [] }, { definitions: [{ nodes: {} }] }])(
    'does not throw for %j',
    (input) => {
      const result = explainTransform(input);
      expect(result.supported).toBe(false);
      expect(transformExplanationSchema.safeParse(result).success).toBe(true);
    },
  );

  it('keeps unknown actions visible, key/value, and marks confidence down', () => {
    const result = explainTransform({
      definitions: [{
        nodes: {
          A: { action: 'load', sources: [], parameters: { dataset: { name: 'X__dll' }, fields: ['f'] } },
          B: { action: 'futureMagic', sources: ['A'], parameters: { mode: 'x', n: 3 } },
          C: {
            action: 'outputD360',
            sources: ['B'],
            parameters: { name: 'Y__dlm', fieldsMappings: [{ sourceField: 'f', targetField: 'g' }] },
          },
        },
      }],
    });
    expect(result.unexplained).toBe(1);
    const unknown = result.steps.find((candidate) => candidate.id === 'B')!;
    expect(unknown).toMatchObject({ kind: 'unknown', explained: false });
    expect(unknown.details).toEqual([{ label: 'mode', value: 'x' }, { label: 'n', value: '3' }]);
    expect(result.outputs[0]!.fields[0]).toMatchObject({
      target: 'g',
      confidence: 'derived',
      origins: [{ dataset: 'X__dll', field: 'f' }],
    });
  });

  it('survives cycles and missing sources', () => {
    const result = explainTransform({
      definitions: [{
        nodes: {
          A: { action: 'filter', sources: ['B'], parameters: {} },
          B: { action: 'filter', sources: ['A'], parameters: {} },
          O: {
            action: 'outputD360',
            sources: ['A', 'MISSING'],
            parameters: { name: 'Z', fieldsMappings: [{ sourceField: 'q', targetField: 'q' }] },
          },
        },
      }],
    });
    expect(result.supported).toBe(true);
    expect(result.outputs[0]!.fields[0]).toMatchObject({ derivation: 'unresolved', confidence: 'unknown' });
  });

  it('accepts a definition delivered as a JSON string and tolerates null graph entries', () => {
    const wrapped = { definition: JSON.stringify((demoRichTransformDetail.definitions as unknown[])[0]) };
    expect(explainTransform(wrapped).steps).toHaveLength(explanation.steps.length);
  });

  it('is deterministic', () => {
    expect(JSON.stringify(explainTransform(demoRichTransformDetail))).toBe(JSON.stringify(explanation));
  });
});
