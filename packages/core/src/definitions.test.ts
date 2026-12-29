import { describe, expect, it } from 'vitest';
import {
  describeInsightDefinition,
  describeSegmentCriteria,
  maskLiteral,
  qualifiedReferences,
} from './definitions.ts';

/** The shape the API returns for includeCriteria, with invented names (verified read-only against live orgs). */
const criteria = {
  type: 'LogicalComparison',
  operator: 'and',
  filters: [
    {
      filter: {
        type: 'TextComparison',
        path: [[{ objectApiName: 'Individual__dlm', fieldApiName: 'Id__c', objectLabel: 'Individual', fieldLabel: 'Id' }]],
        subject: { objectApiName: 'Account__dlm', fieldApiName: 'Region__c', fieldLabel: 'Region' },
        operator: 'equal',
        subjectFieldDataType: 'TEXT',
        values: ['EMEA'],
      },
      containerObjectApiName: 'Account__dlm',
      path: [],
    },
    {
      type: 'LogicalComparison',
      operator: 'or',
      filters: [
        {
          filter: {
            type: 'NumberComparison',
            subject: { objectApiName: 'Account__dlm', fieldApiName: 'Revenue__c', fieldLabel: 'Annual revenue' },
            operator: 'greater than or equal',
            subjectFieldDataType: 'NUMBER',
            values: ['100000'],
          },
          containerObjectApiName: 'Account__dlm',
        },
        {
          filter: {
            type: 'DateComparison',
            subject: { objectApiName: 'Account__dlm', fieldApiName: 'Joined__c', fieldLabel: 'Joined' },
            operator: 'between',
            subjectFieldDataType: 'DATE',
            values: ['2026-01-01', '2026-06-30'],
          },
          containerObjectApiName: 'Account__dlm',
        },
      ],
    },
    {
      type: 'NumberAggregation',
      aggregateFunction: 'count',
      containerObjectApiName: 'Order__dlm',
      filter: {
        type: 'TextComparison',
        subject: { objectApiName: 'Order__dlm', fieldApiName: 'Status__c', fieldLabel: 'Status' },
        operator: 'equal',
        subjectFieldDataType: 'TEXT',
        values: ['Completed'],
      },
      comparison: {
        type: 'NumberComparison',
        subject: { objectApiName: 'Order__dlm', fieldApiName: 'Id__c' },
        operator: 'greater than or equal',
        value: 3,
      },
    },
  ],
};

const encoded = JSON.stringify(criteria).replace(/"/g, '&quot;').replace(/'/g, '&#39;');

describe('describeSegmentCriteria', () => {
  const described = describeSegmentCriteria(encoded)!;

  it('reads entity-encoded filter trees into one plain sentence', () => {
    expect(described.text).toBe(
      "Includes records where Region equal 'EMEA' and (Annual revenue greater than or equal 100000 or Joined between '2026-01-01' and '2026-06-30') and count of Order__dlm where Status equal 'Completed' is greater than or equal 3.",
    );
  });

  it('lists each condition and every field the rule reads', () => {
    expect(described.conditions).toHaveLength(4);
    expect(described.fields).toEqual(expect.arrayContaining([
      { object: 'Account__dlm', field: 'Region__c' },
      { object: 'Account__dlm', field: 'Revenue__c' },
      { object: 'Account__dlm', field: 'Joined__c' },
      { object: 'Order__dlm', field: 'Status__c' },
      { object: 'Order__dlm', field: 'Id__c' },
    ]));
    expect(described.truncated).toBe(false);
  });

  it('accepts an already parsed object', () => {
    expect(describeSegmentCriteria(criteria)?.text).toBe(described.text);
  });

  it('names the related objects a condition travels through', () => {
    const related = describeSegmentCriteria({
      filters: [{
        filter: {
          path: [[
            { objectApiName: 'Individual__dlm', objectLabel: 'Individual' },
            { objectApiName: 'Order__dlm', objectLabel: 'Order' },
          ]],
          subject: { objectApiName: 'Order__dlm', fieldApiName: 'Total__c', fieldLabel: 'Total' },
          operator: 'less than',
          subjectFieldDataType: 'NUMBER',
          values: ['5'],
        },
      }],
    });
    expect(related?.text).toBe('Includes records where Total less than 5 (via Individual → Order).');
  });

  it('masks personal-looking literals', () => {
    const masked = describeSegmentCriteria({
      filters: [{
        filter: {
          subject: { objectApiName: 'P__dlm', fieldApiName: 'Email__c', fieldLabel: 'Email' },
          operator: 'equal',
          subjectFieldDataType: 'TEXT',
          values: ['person@example.com'],
        },
      }],
    });
    expect(masked?.text).toBe("Includes records where Email equal '‹email›'.");
    expect(masked?.text).not.toContain('person@');
  });

  it.each([null, undefined, '', 'not json', '[]', '{}', 42, { filters: [] }, '&quot;unterminated'])(
    'returns null for criteria it cannot read: %j',
    (input) => {
      expect(describeSegmentCriteria(input)).toBeNull();
    },
  );

  it('stops reading an enormous or very deep tree instead of hanging', () => {
    let deep: Record<string, unknown> = { filter: { subject: { objectApiName: 'A', fieldApiName: 'f' }, operator: 'equal', values: ['x'] } };
    for (let index = 0; index < 40; index += 1) deep = { operator: 'and', filters: [deep] };
    const result = describeSegmentCriteria(deep);
    expect(result === null || result.truncated).toBe(true);

    const wide = { operator: 'and', filters: Array.from({ length: 800 }, (_, index) => ({
      filter: { subject: { objectApiName: 'A', fieldApiName: `f${index}` }, operator: 'equal', values: ['x'] },
    })) };
    expect(describeSegmentCriteria(wide)?.truncated).toBe(true);
  });
});

describe('describeInsightDefinition', () => {
  const row = {
    apiName: 'Revenue_KPI__cio',
    definitionType: 'CALCULATED_METRIC',
    expression: 'SELECT SUM(Order__dlm.Total__c) AS revenue, Order__dlm.Account__c AS acct FROM Order__dlm GROUP BY Order__dlm.Account__c WHERE Order__dlm.Status__c = &#39;Done&#39;',
    dimensions: [
      { apiName: 'acct__c', displayName: 'Account', dataType: 'Text', formula: 'Order__dlm.Account__c', dataSource: { sourceApiName: 'ssot__Id__c' } },
    ],
    measures: [
      { apiName: 'revenue__c', displayName: 'Revenue', dataType: 'Number', fieldAggregationType: 'AGGREGATABLE', formula: 'SUM(Order__dlm.Total__c * Order__dlm.Rate__c)' },
    ],
  };

  it('decodes the SQL and lists each field with its formula', () => {
    const definition = describeInsightDefinition(row);
    expect(definition.expression).toContain("WHERE Order__dlm.Status__c = 'Done'");
    expect(definition.definitionType).toBe('CALCULATED_METRIC');
    expect(definition.fields.map((field) => [field.role, field.apiName, field.aggregation])).toEqual([
      ['dimension', 'acct__c', null],
      ['measure', 'revenue__c', 'AGGREGATABLE'],
    ]);
  });

  it('collects every qualified field the SQL and formulas read, once', () => {
    const { references } = describeInsightDefinition(row);
    expect(references).toEqual(expect.arrayContaining([
      { object: 'Order__dlm', field: 'Total__c' },
      { object: 'Order__dlm', field: 'Rate__c' },
      { object: 'Order__dlm', field: 'Account__c' },
      { object: 'Order__dlm', field: 'Status__c' },
    ]));
    expect(new Set(references.map((reference) => `${reference.object}.${reference.field}`)).size).toBe(references.length);
  });

  it('tolerates builder metrics with no SQL and rows with missing parts', () => {
    expect(describeInsightDefinition({ apiName: 'X', measures: [{ apiName: 'm', formula: 'Order__dlm.Total__c' }] }).expression).toBeNull();
    expect(describeInsightDefinition(null)).toEqual({ expression: null, definitionType: null, fields: [], references: [] });
    expect(describeInsightDefinition({ dimensions: 'nope', measures: [null, 3, {}] }).fields).toEqual([]);
  });

  it('masks personal-looking literals in SQL', () => {
    const { expression } = describeInsightDefinition({ expression: "SELECT 1 WHERE Contact__dlm.Email__c = 'a@b.org'" });
    expect(expression).toContain('‹email›');
    expect(expression).not.toContain('a@b.org');
  });
});

describe('helpers', () => {
  it('maskLiteral hides emails and long numbers but leaves ordinary values', () => {
    expect(maskLiteral('call +1 (555) 123-4567 or a.b@c.io')).toBe('call ‹number› or ‹email›');
    expect(maskLiteral('Completed 2026')).toBe('Completed 2026');
  });

  it('qualifiedReferences keeps only Object.field tokens', () => {
    expect(qualifiedReferences("SUM(A__dlm.x__c) + 1 / count(*) AND 'B__dlm.y'")).toEqual([{ object: 'A__dlm', field: 'x__c' }]);
  });
});
