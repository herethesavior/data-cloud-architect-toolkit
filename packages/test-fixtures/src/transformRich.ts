/**
 * Synthetic batch-transform detail payloads that mirror the structure Salesforce
 * returns from `GET /ssot/data-transforms/{id}?filterGroup=Big`.
 *
 * Every object, field, and value here is invented. The SHAPE was verified read-only
 * against real orgs (December 2026); conventions worth knowing before changing it:
 *
 * - `definitions[0].nodes` is the flat, authoritative graph. Each node has `action`,
 *   `sources[]`, and `parameters`.
 * - `definitions[0].ui.nodes` is the canvas. A `TRANSFORM` canvas node is only a
 *   grouping container: its id never appears in `nodes`, its `graph` keys name the
 *   member step ids that do appear in `nodes`, and downstream `sources` reference the
 *   member ids, never the container id.
 * - Fields from the right side of a join are qualified as `<rightQualifier>.<field>`
 *   in later steps and in `outputD360.fieldsMappings`.
 * - `formulaExpression` is HTML-entity encoded (`&quot;`, `&#39;`, `&gt;`) and may
 *   quote identifiers, qualify them, or leave them bare.
 * - `filterBooleanLogic` is optional; without it the expressions are ANDed.
 * - A streaming transform exposes only `{ type, version }` as its definition.
 */

type Json = Record<string, unknown>;

const loadNode = (name: string, fields: string[]): Json => ({
  action: 'load',
  sources: [],
  parameters: {
    dataset: { name, type: 'dataLakeObject' },
    fields,
    sampleDetails: { sortBy: [], type: 'TopN' },
  },
});

const uiNode = (type: string, label: string, top: number, left: number, extra: Json = {}): Json => ({
  label,
  type,
  top,
  left,
  ...extra,
});

export const richTransformNodes: Record<string, Json> = {
  LOAD_DATASET0: loadNode('Order_DLO__dll', ['OrderId__c', 'AccountId__c', 'Status__c', 'TotalAmount__c', 'OrderDate__c']),
  LOAD_DATASET1: loadNode('OrderItem_DLO__dll', ['ItemId__c', 'OrderId__c', 'ProductId__c', 'Quantity__c', 'UnitPrice__c']),
  LOAD_DATASET2: loadNode('Product_DLO__dll', ['ProductId__c', 'ProductName__c', 'Category__c', 'ListPrice__c']),
  LOAD_DATASET3: loadNode('OrderItemArchive_DLO__dll', ['ItemId__c', 'OrderId__c', 'ProductId__c', 'Quantity__c', 'UnitPrice__c']),
  FILTER0: {
    action: 'filter',
    sources: ['LOAD_DATASET0'],
    parameters: {
      filterBooleanLogic: '1 AND (2 OR 3)',
      filterExpressions: [
        { field: 'Status__c', operator: 'EQUAL', operands: ['Completed'], type: 'TEXT' },
        { field: 'TotalAmount__c', operator: 'GREATER_OR_EQUAL', operands: ['100'], type: 'NUMBER' },
        { field: 'OrderDate__c', operator: 'IN_RANGE', operands: ['2026-01-01', '2026-12-31'], type: 'DATE_ONLY' },
      ],
    },
  },
  APPEND0: {
    action: 'appendV2',
    sources: ['LOAD_DATASET1', 'LOAD_DATASET3'],
    parameters: {
      columnMappings: {},
      fieldMappings: [
        { top: 'ItemId__c', bottom: 'ItemId__c' },
        { top: 'OrderId__c', bottom: 'OrderId__c' },
        { top: 'ProductId__c', bottom: 'ProductId__c' },
        { top: 'Quantity__c', bottom: 'Quantity__c' },
        { top: 'UnitPrice__c', bottom: 'UnitPrice__c' },
      ],
    },
  },
  JOIN0: {
    action: 'join',
    sources: ['APPEND0', 'FILTER0'],
    parameters: { joinType: 'INNER', leftKeys: ['OrderId__c'], rightKeys: ['OrderId__c'], rightQualifier: 'ORD' },
  },
  JOIN1: {
    action: 'join',
    sources: ['JOIN0', 'LOAD_DATASET2'],
    parameters: { joinType: 'LEFT_OUTER', leftKeys: ['ProductId__c'], rightKeys: ['ProductId__c'], rightQualifier: 'PRD' },
  },
  DROP_FIELDS0: {
    action: 'schema',
    sources: ['JOIN1'],
    parameters: {
      fields: [],
      slice: { fields: ['PRD.ListPrice__c'], ignoreMissingFields: true, mode: 'DROP' },
    },
  },
  FORMULA0: {
    action: 'formula',
    sources: ['DROP_FIELDS0'],
    parameters: {
      expressionType: 'SQL',
      fields: [
        {
          name: 'LineTotal__c',
          label: 'Line Total',
          type: 'NUMBER',
          businessType: 'Number',
          formulaExpression: '&quot;Quantity__c&quot; * &quot;UnitPrice__c&quot;',
          precision: 18,
          scale: 2,
          defaultValue: '',
        },
        {
          name: 'OrderTier__c',
          label: 'Order Tier',
          type: 'TEXT',
          businessType: 'Text',
          formulaExpression: 'case when &quot;ORD.TotalAmount__c&quot; &gt;= 1000 then &#39;Large&#39; else &#39;Standard&#39; end',
          defaultValue: '',
        },
        {
          name: 'LoadedAt__c',
          label: 'Loaded At',
          type: 'DATETIME',
          businessType: 'DateTime',
          formulaExpression: 'now()',
          defaultValue: '',
        },
      ],
    },
  },
  AGGREGATE0: {
    action: 'aggregate',
    sources: ['FORMULA0'],
    parameters: {
      nodeType: 'STANDARD',
      groupings: ['ProductId__c'],
      aggregations: [
        { action: 'SUM', label: 'Sum of LineTotal', name: 'TotalSold__c', source: 'LineTotal__c' },
        { action: 'COUNT', label: 'Count of ItemId', name: 'OrderLines__c', source: 'ItemId__c' },
      ],
    },
  },
  OUTPUT0: {
    action: 'outputD360',
    sources: ['FORMULA0'],
    parameters: {
      name: 'OrderItem_DMO__dlm',
      type: 'dataLakeObject',
      writeMode: 'OVERWRITE',
      dedupOrder: [],
      fieldsMappings: [
        { sourceField: 'ItemId__c', targetField: 'Id__c' },
        { sourceField: 'OrderId__c', targetField: 'OrderId__c' },
        { sourceField: 'ProductId__c', targetField: 'ProductId__c' },
        { sourceField: 'LineTotal__c', targetField: 'LineTotal__c' },
        { sourceField: 'OrderTier__c', targetField: 'OrderTier__c' },
        { sourceField: 'ORD.AccountId__c', targetField: 'AccountId__c' },
        { sourceField: 'PRD.ProductName__c', targetField: 'ProductName__c' },
      ],
    },
  },
  OUTPUT1: {
    action: 'outputD360',
    sources: ['AGGREGATE0'],
    parameters: {
      name: 'Product_DMO__dlm',
      type: 'dataLakeObject',
      writeMode: 'MERGE',
      dedupOrder: [],
      fieldsMappings: [
        { sourceField: 'ProductId__c', targetField: 'ProductKey__c' },
        { sourceField: 'TotalSold__c', targetField: 'TotalSold__c' },
        { sourceField: 'OrderLines__c', targetField: 'OrderLines__c' },
      ],
    },
  },
};

export const richTransformUi: Json = {
  nodes: {
    LOAD_DATASET0: uiNode('LOAD_DATASET', 'Order_DLO', 40, 40),
    LOAD_DATASET1: uiNode('LOAD_DATASET', 'OrderItem_DLO', 160, 40),
    LOAD_DATASET3: uiNode('LOAD_DATASET', 'OrderItemArchive_DLO', 280, 40),
    LOAD_DATASET2: uiNode('LOAD_DATASET', 'Product_DLO', 400, 40),
    FILTER0: uiNode('FILTER', 'Completed recent orders', 40, 260),
    APPEND0: uiNode('APPEND', 'Current and archived items', 220, 260),
    JOIN0: uiNode('JOIN', 'Attach order', 130, 480),
    JOIN1: uiNode('JOIN', 'Attach product', 270, 700),
    TRANSFORM0: uiNode('TRANSFORM', 'Shape line items', 270, 920, {
      description: 'Drops list price and derives line total and order tier.',
      graph: {
        DROP_FIELDS0: { label: 'Drop list price' },
        FORMULA0: { label: 'Derive line total and tier', parameters: { type: 'BASE_FORMULA_UI' } },
        // Real payloads occasionally carry null graph entries.
        FORMULA_GONE: null,
      },
      connectors: [{ source: 'DROP_FIELDS0', target: 'FORMULA0' }],
    }),
    AGGREGATE0: uiNode('AGGREGATE', 'Roll up by product', 400, 1140),
    OUTPUT0: uiNode('OUTPUT', 'OrderItem_DMO', 270, 1360),
    OUTPUT1: uiNode('OUTPUT', 'Product_DMO', 400, 1360),
  },
  connectors: [
    { source: 'LOAD_DATASET0', target: 'FILTER0' },
    { source: 'LOAD_DATASET1', target: 'APPEND0' },
    { source: 'LOAD_DATASET3', target: 'APPEND0' },
    { source: 'APPEND0', target: 'JOIN0' },
    { source: 'FILTER0', target: 'JOIN0' },
    { source: 'JOIN0', target: 'JOIN1' },
    { source: 'LOAD_DATASET2', target: 'JOIN1' },
    { source: 'JOIN1', target: 'TRANSFORM0' },
    { source: 'TRANSFORM0', target: 'AGGREGATE0' },
    { source: 'TRANSFORM0', target: 'OUTPUT0' },
    { source: 'AGGREGATE0', target: 'OUTPUT1' },
  ],
};

/** Raw `filterGroup=Big` detail for the "Enrich Order Items" demo transform. */
export const demoRichTransformDetail: Json = {
  id: '0TfDEMO000000004AAA',
  name: 'Enrich_Order_Items__dtm',
  label: 'Enrich Order Items',
  type: 'BATCH',
  status: 'ACTIVE',
  creationType: 'CUSTOM',
  lastRunStatus: 'SUCCESS',
  definitions: [
    {
      name: 'Enrich_Order_Items',
      label: 'Enrich Order Items',
      type: 'STL',
      version: '66.0',
      nodes: richTransformNodes,
      outputDataObjects: [
        { name: 'OrderItem_DMO__dlm', label: 'Order Item', type: 'dataLakeObject' },
        { name: 'Product_DMO__dlm', label: 'Product', type: 'dataLakeObject' },
      ],
      ui: richTransformUi,
    },
  ],
};

/** Streaming transforms expose no step graph. */
export const demoStreamingTransformDetail: Json = {
  id: '0TfDEMO000000002AAA',
  name: 'Stream_Click_Events__dtm',
  label: 'Stream Click Events',
  type: 'STREAMING',
  status: 'ACTIVE',
  creationType: 'SYSTEM',
  definitions: [{ type: 'STL_HIDDEN', version: '66.0' }],
};
