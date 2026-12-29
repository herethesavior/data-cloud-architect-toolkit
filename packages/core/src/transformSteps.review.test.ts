import { describe, expect, it } from 'vitest';
import { describeSegmentCriteria, maskLiteral } from './definitions.ts';
import { describeFilterCondition, describeFilterLogic, explainTransform } from './transformSteps.ts';

type Node = { action: string; sources: string[]; parameters: Record<string, unknown> };
const detail = (nodes: Record<string, Node>) => ({ definitions: [{ nodes }] });
const load = (fields: string[]): Node => ({ action: 'load', sources: [], parameters: { dataset: { name: 'Src__dll' }, fields } });
const output = (source: string, fields: string[]): Node => ({
  action: 'outputD360',
  sources: [source],
  parameters: { name: 'Out__dlm', fieldsMappings: fields.map((field) => ({ sourceField: field, targetField: field })) },
});

describe('field resolution does not blow up on diamond-shaped dependencies', () => {
  it('finishes quickly and reports each source once, even after dozens of steps that each use two earlier fields', () => {
    const nodes: Record<string, Node> = { L: load(['a', 'b']) };
    let previous = 'L';
    // Every step defines a and b from both of the previous a and b: 2^N paths if each is kept.
    for (let index = 0; index < 40; index += 1) {
      const id = `F${index}`;
      nodes[id] = {
        action: 'formula',
        sources: [previous],
        parameters: { fields: [
          { name: 'a', label: 'a', type: 'NUMBER', formulaExpression: '"a" + "b"' },
          { name: 'b', label: 'b', type: 'NUMBER', formulaExpression: '"a" - "b"' },
        ] },
      };
      previous = id;
    }
    nodes.O = output(previous, ['a', 'b']);
    const started = Date.now();
    const result = explainTransform(detail(nodes));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.supported).toBe(true);
    const origins = result.outputs[0]!.fields.find((field) => field.target === 'a')!.origins;
    expect(origins).toEqual(expect.arrayContaining([{ dataset: 'Src__dll', field: 'a' }, { dataset: 'Src__dll', field: 'b' }]));
    expect(origins.length).toBeLessThanOrEqual(64);
  });
});

describe('personal-looking literals are masked wherever transform text is built', () => {
  const nodes = {
    L: load(['Email', 'Phone', 'Tier']),
    F: { action: 'filter', sources: ['L'], parameters: { filterExpressions: [
      { field: 'Email', operator: 'EQUAL', operands: ['jane.doe@acme.com'], type: 'TEXT' },
      { field: 'Phone', operator: 'EQUAL', operands: ['+1 415 555 0134'], type: 'TEXT' },
    ] } },
    C: { action: 'formula', sources: ['F'], parameters: { fields: [{ name: 'Flag', label: 'Flag', type: 'TEXT', formulaExpression: "case when \"Email\" = 'ceo@acme.com' then 'x' else 'y' end" }] } },
    O: output('C', ['Flag']),
  } satisfies Record<string, Node>;
  const result = explainTransform(detail(nodes));
  const everything = JSON.stringify(result);

  it('keeps emails and phone numbers out of sentences, details, formulas, hops, and the snapshot field flow', () => {
    expect(everything).not.toMatch(/acme\.com/);
    expect(everything).not.toContain('415 555 0134');
    expect(result.steps.find((step) => step.kind === 'filter')!.sentence).toContain('‹email›');
    expect(result.fieldFlow.some((flow) => flow.via?.includes('‹email›'))).toBe(true);
  });

  it('still names the fields, so the lineage is intact', () => {
    expect(result.outputs[0]!.fields[0]!.origins).toEqual([{ dataset: 'Src__dll', field: 'Email' }]);
  });
});

describe('maskLiteral', () => {
  it('masks emails and phone-shaped numbers', () => {
    expect(maskLiteral('a@b.co and +1 (415) 555-0134 and 415-555-0134')).toBe('‹email› and ‹number› and ‹number›');
  });

  it('masks a bare digit run only when it is a quoted value, so thresholds and timestamps stay readable', () => {
    expect(maskLiteral("Phone = '4155550134'")).toBe("Phone = '‹number›'");
    expect(maskLiteral('SUM(x) > 1000000000')).toBe('SUM(x) > 1000000000');
    expect(maskLiteral('ts = 1700000000000')).toBe('ts = 1700000000000');
    expect(maskLiteral("d = '2026-01-01 12:00:00'")).toBe("d = '2026-01-01 12:00:00'");
  });
});

describe('join wording', () => {
  const join = (joinType: string) => explainTransform(detail({
    A: load(['k']),
    B: { action: 'load', sources: [], parameters: { dataset: { name: 'Other__dll' }, fields: ['k'] } },
    J: { action: 'join', sources: ['A', 'B'], parameters: { joinType, leftKeys: ['k'], rightKeys: ['k'] } },
    O: output('J', ['k']),
  })).steps.find((step) => step.kind === 'join')!.sentence;

  it('only calls a join "keep only rows that match in both" when it is an inner join', () => {
    expect(join('INNER')).toMatch(/^Keep only rows that match in both/);
    for (const type of ['FULL_OUTER', 'CROSS', 'LEFT_ANTI']) {
      expect(join(type)).not.toMatch(/Keep only rows that match/);
      expect(join(type)).toMatch(/\(.* join\)/);
    }
  });
});

describe('filter wording keeps every operand and every condition number', () => {
  it('keeps numeric, boolean, and empty operands, and doubles an apostrophe', () => {
    expect(describeFilterCondition({ field: 'Amt', operator: 'GREATER_THAN', operands: [100], type: 'NUMBER' })!.text).toBe('Amt is greater than 100');
    expect(describeFilterCondition({ field: 'Active', operator: 'EQUAL', operands: [true], type: 'BOOLEAN' })!.text).toBe('Active is true');
    expect(describeFilterCondition({ field: 'N', operator: 'IN', operands: ['', 'x'], type: 'TEXT' })!.text).toBe("N is one of '', 'x'");
    expect(describeFilterCondition({ field: 'Name', operator: 'EQUAL', operands: ["O'Brien"], type: 'TEXT' })!.text).toBe("Name is 'O''Brien'");
  });

  it('points "1 OR 2" at the right conditions even when one condition cannot be read', () => {
    const result = explainTransform(detail({
      L: load(['A', 'B']),
      F: { action: 'filter', sources: ['L'], parameters: {
        filterExpressions: [{ operator: 'EQUAL', operands: ['x'] }, { field: 'A', operator: 'EQUAL', operands: ['1'], type: 'TEXT' }, { field: 'B', operator: 'EQUAL', operands: ['2'], type: 'TEXT' }],
        filterBooleanLogic: '1 OR 2',
      } },
      O: output('F', ['A']),
    }));
    const sentence = result.steps.find((step) => step.kind === 'filter')!.sentence;
    expect(sentence).toBe("Keep only rows where a condition DCAT could not read or A is '1'.");
    expect(describeFilterLogic(['x', 'y'], '1 OR 2').text).toBe('x or y');
  });
});

describe('segment rules never read as complete when a branch could not be read', () => {
  it('flags the rule as partial instead of silently narrowing an OR', () => {
    const rule = JSON.stringify({ operator: 'or', filters: [
      { filter: { type: 'TextComparison', subject: { objectApiName: 'Account__dlm', fieldApiName: 'Region__c', fieldLabel: 'Region' }, operator: 'equal', subjectFieldDataType: 'TEXT', values: ['EMEA'] }, containerObjectApiName: 'Account__dlm', path: [] },
      { type: 'unknown-shape' },
    ] });
    const described = describeSegmentCriteria(rule);
    expect(described?.text).toMatch(/Region/);
    expect(described?.text).toMatch(/not the whole rule/);
  });
});
