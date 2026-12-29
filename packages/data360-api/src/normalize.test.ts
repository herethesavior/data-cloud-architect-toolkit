import { describe, expect, it } from 'vitest';
import { dataTransformSchema, inventorySnapshotSchema, transformBundleSchema } from '@dcat/core';
import { CliError } from '@dcat/salesforce-cli';
import {
  calculatedInsightsJson,
  dataSpacesJson,
  demoInventory,
  demoTransformBundles,
  dlosJson,
  dmoRelationshipsJson,
  dmosJson,
  mappingsJson,
  transformLiveDetailJson,
} from '@dcat/test-fixtures';
import {
  deriveInferredRelationships,
  extractCollection,
  mappingCandidateDmos,
  normalizeDataSpaces,
  normalizeDataStreams,
  normalizeDlos,
  normalizeDmos,
  normalizeDmoRelationships,
  normalizeCalculatedInsights,
  normalizeMappings,
  normalizeDataTransforms,
  parseJsonResponse,
  normalizeTransformType,
} from './normalize.ts';
import type { NormalizeContext } from './normalize.ts';

const context: NormalizeContext = {
  orgId: '00DTEST000000000AAA',
  orgAlias: 'test-org',
  apiVersion: '65.0',
  endpoint: 'services/data/v65.0/ssot/test',
  retrievedAt: '2026-11-18T00:00:00.000Z',
};

describe('Data 360 response normalization', () => {
  it('accepts arrays and documented envelopes but rejects unknown shapes', () => {
    expect(extractCollection([{ name: 'A' }], 'Test')).toHaveLength(1);
    expect(extractCollection({ records: [{ name: 'A' }] }, 'Test')).toHaveLength(1);
    expect(extractCollection({ result: { items: [] }, items: [{ name: 'B' }] }, 'Test')).toHaveLength(1);
    expect(extractCollection({ dataModelObject: [] }, 'Data Model Objects')).toEqual([]);
    expect(extractCollection({ objectSourceTargetMaps: [{ name: 'A' }] }, 'Mappings')).toHaveLength(1);
    expect(() => extractCollection({ histories: [] }, 'Test')).toThrow(CliError);
    expect(extractCollection({ histories: [] }, 'Test', ['histories'])).toEqual([]);
    expect(() => extractCollection({ unexpected: true }, 'Test')).toThrow(CliError);
    expect(() => parseJsonResponse('not json', 'Test')).toThrow(/not valid JSON/);
  });

  it('prefers a populated envelope over an empty one with another alias', () => {
    expect(extractCollection({ records: [], results: [{ apiName: 'A' }] }, 'Test')).toEqual([{ apiName: 'A' }]);
    expect(extractCollection({ records: [], items: [] }, 'Test')).toEqual([]);
  });

  it('does not invent a confirmed edge from a relationship field name', () => {
    const result = normalizeDmos(
      [{ apiName: 'Account_DMO__dlm', relationships: [{ apiName: 'AccountId', joinField: 'AccountId' }] }],
      context,
    );
    expect(result.items).toHaveLength(1);
    expect(result.relationships).toEqual([]);
  });

  it('normalizes v68 per-DMO relationships without changing source status', () => {
    const result = normalizeDmoRelationships(parseJsonResponse(dmoRelationshipsJson, 'Relationships'), context);

    expect(result.skipped).toBe(0);
    expect(result.items).toEqual([expect.objectContaining({
      id: '0geDEMO000000001AAA',
      source: 'Account_DMO__dlm',
      target: 'Contact_DMO__dlm',
      label: 'ContactId',
      targetField: 'Id',
      cardinality: 'ManyToOne',
      status: 'INACTIVE',
      certainty: 'confirmed',
      provenance: expect.objectContaining({ apiVersion: '65.0', confidence: 'source' }),
    })]);
  });

  it('skips relationship rows without both object names', () => {
    const result = normalizeDmoRelationships({
      relationships: [{ id: 'incomplete', sourceObject: { name: 'Account_DMO__dlm' } }],
    }, context);

    expect(result.items).toEqual([]);
    expect(result.skipped).toBe(1);
  });

  it('normalizes data spaces using alternate field names', () => {
    const result = normalizeDataSpaces(parseJsonResponse(dataSpacesJson, 'Data Spaces'), context);
    expect(result.skipped).toBe(0);
    expect(result.items[0]).toMatchObject({ apiName: 'default', label: 'Default Space', isDefault: true });
    expect(result.items[1]).toMatchObject({ apiName: 'sales_space', label: 'Sales Space' });
    expect(result.items[0]?.provenance).toMatchObject({
      orgAlias: 'test-org',
      sourceEndpoint: context.endpoint,
      apiVersion: '65.0',
      confidence: 'source',
    });
  });

  it('normalizes real Salesforce v68 payload shapes used for Data Space counts', () => {
    const spaces = normalizeDataSpaces({
      currentPageUrl: '/services/data/v68.0/ssot/data-spaces?batchSize=50&offset=0',
      dataSpaces: [{
        dataSpaceDefinitionId: '0wSg7000000GF4jEAG',
        dataSpaceType: 'Default',
        name: 'default',
        status: 'Active',
      }],
      totalSize: 1,
    }, context);
    expect(spaces.items[0]).toMatchObject({ apiName: 'default', isDefault: true });

    const dlos = normalizeDlos({
      currentPageUrl: '/services/data/v68.0/ssot/data-lake-objects?limit=20&offset=0',
      nextPageUrl: '/services/data/v68.0/ssot/data-lake-objects?limit=20&offset=20',
      totalSize: 23,
      dataLakeObjects: [{
        name: 'Account_Home__dll',
        label: 'Account_Home',
        dataSpaceInfo: [{ label: 'default', name: 'default' }],
        fields: [],
      }],
    }, context);
    expect(dlos.items[0]).toMatchObject({
      apiName: 'Account_Home__dll',
      dataSpace: 'default',
    });

    const dmos = normalizeDmos({
      dataModelObject: [{
        name: 'Account_DMO__dlm',
        dataSpaceName: 'default',
        creationType: 'Custom',
        isEnabled: true,
        hasExternalDataLakeObjectMappings: false,
        fields: [],
      }],
    }, context);
    expect(dmos.items[0]).toMatchObject({
      apiName: 'Account_DMO__dlm',
      dataSpace: 'default',
      isCustom: true,
      isEnabled: true,
      hasExternalDataLakeObjectMappings: false,
    });

    const streams = normalizeDataStreams({
      currentPageUrl: '/services/data/v68.0/ssot/data-streams?limit=10&offset=1',
      nextPageUrl: '/services/data/v68.0/ssot/data-streams?limit=10&offset=11',
      totalSize: 22,
      dataStreams: [{
        name: 'Account_Home',
        label: 'Account_Home',
        connectorInfo: { connectorDetails: { name: 'Salesforce_Home', type: 'SalesforceDotCom' } },
        dataLakeObjectInfo: {
          name: 'Account_Home__dll',
          dataSpaceInfo: [{ label: 'default', name: 'default' }],
        },
        status: 'ACTIVE',
      }],
    }, context);
    expect(streams.items[0]).toMatchObject({
      apiName: 'Account_Home',
      targetDlo: 'Account_Home__dll',
      dataSpace: 'default',
      sourceConnector: 'SalesforceDotCom',
      sourceConnectionName: 'Salesforce_Home',
    });
  });

  it('reads every documented Data Space membership shape so assigned objects are counted', () => {
    // Salesforce returns membership as `dataSpaceName`, nested `dataSpaceInfo`,
    // or the lowercase-`dataspaceInfo` DTO spelling, depending on endpoint and
    // API version. Dropping any of them silently counts assigned DMOs/DLOs as 0.
    const dloLower = normalizeDlos({
      dataLakeObjects: [{ name: 'Account_Home__dll', dataspaceInfo: [{ name: 'default' }] }],
    }, context);
    expect(dloLower.items[0]).toMatchObject({ dataSpace: 'default' });

    const dmoLower = normalizeDmos({
      dataModelObject: [{ name: 'Account_DMO__dlm', dataspaceInfo: [{ name: 'default' }], fields: [] }],
    }, context);
    expect(dmoLower.items[0]).toMatchObject({ dataSpace: 'default' });

    const dmoBare = normalizeDmos({
      dataModelObject: [{ name: 'Account_DMO__dlm', dataspace: 'default', fields: [] }],
    }, context);
    expect(dmoBare.items[0]).toMatchObject({ dataSpace: 'default' });

    const streamLower = normalizeDataStreams({
      dataStreams: [{
        name: 'Account_Home',
        dataLakeObjectInfo: { name: 'Account_Home__dll', dataspaceInfo: [{ name: 'default' }] },
      }],
    }, context);
    expect(streamLower.items[0]).toMatchObject({ dataSpace: 'default', targetDlo: 'Account_Home__dll' });
  });

  it('prefers the developer name over a display label for the Data Space join key', () => {
    // When a space carries both a display name and a developer name, the card
    // key and the object join key must agree on the developer name; picking
    // the label on either side makes assigned objects count as zero.
    const spaces = normalizeDataSpaces({
      dataSpaces: [{ developerName: 'sales_space', name: 'Sales Space' }],
    }, context);
    expect(spaces.items[0]).toMatchObject({ apiName: 'sales_space', label: 'Sales Space' });

    const dmos = normalizeDmos({
      dataModelObject: [{
        name: 'Order_DMO__dlm',
        dataSpaceInfo: [{ name: 'Sales Space', developerName: 'sales_space' }],
        fields: [],
      }],
    }, context);
    expect(dmos.items[0]).toMatchObject({ dataSpace: 'sales_space' });
  });

  it('joins card and object keys through one precedence when both identifiers exist', () => {
    // If a payload carried different apiName and developerName values, the
    // card key and the object join key must still agree — divergent orders
    // would silently zero the counts again.
    const spaces = normalizeDataSpaces({
      dataSpaces: [{ apiName: 'from_api', developerName: 'from_dev', label: 'Display' }],
    }, context);
    expect(spaces.items[0]).toMatchObject({ apiName: 'from_dev' });

    const dmos = normalizeDmos({
      dataModelObject: [{
        name: 'Order_DMO__dlm',
        dataSpaceInfo: [{ apiName: 'from_api', developerName: 'from_dev' }],
        fields: [],
      }],
    }, context);
    expect(dmos.items[0]).toMatchObject({ dataSpace: 'from_dev' });

    // A label-only info object is display text, not a join key: it must not
    // shadow the stream's real membership from its target DLO.
    const streams = normalizeDataStreams({
      dataStreams: [{
        name: 'S',
        dataSpaceInfo: [{ label: 'Sales Space' }],
        dataLakeObjectInfo: { name: 'A__dll', dataSpaceName: 'sales_space' },
      }],
    }, context);
    expect(streams.items[0]).toMatchObject({ dataSpace: 'sales_space' });
  });

  it('selects only explicitly enabled or custom DMOs for mapping lookups', () => {
    const dmos = normalizeDmos({
      dataModelObject: [
        { name: 'Enabled__dlm', isEnabled: true, creationType: 'Standard', fields: [] },
        { name: 'External__dlm', isEnabled: false, hasExternalDataLakeObjectMappings: true, fields: [] },
        { name: 'Unused__dlm', isEnabled: false, creationType: 'Standard', fields: [] },
      ],
    }, context).items;

    expect(mappingCandidateDmos(dmos).map((dmo) => dmo.apiName)).toEqual(['Enabled__dlm', 'External__dlm']);
    expect(mappingCandidateDmos([
      { ...dmos[0]!, isEnabled: null, hasExternalDataLakeObjectMappings: null },
    ])).toHaveLength(1);
  });

  it('normalizes fields from inline, alternate, and nested schema shapes', () => {
    const result = normalizeDlos(parseJsonResponse(dlosJson, 'Data Lake Objects'), context);
    const account = result.items[0]!;
    const order = result.items[1]!;

    expect(account.fields[0]).toMatchObject({
      apiName: 'Id',
      isPrimaryKey: true,
      isNullable: false,
      dataType: 'String',
    });
    expect(account.fields[1]).toMatchObject({ apiName: 'Name', label: 'Account Name', isNullable: false });
    expect(order.fields[0]).toMatchObject({ apiName: 'Id', isPrimaryKey: true });
    expect(result.skipped).toBe(0);
  });

  it('records source-confirmed relationships found on DMOs', () => {
    const result = normalizeDmos(parseJsonResponse(dmosJson, 'Data Model Objects'), context);
    expect(result.items).toHaveLength(3);
    expect(result.relationships).toHaveLength(1);
    expect(result.relationships[0]).toMatchObject({
      source: 'Account_DMO__dlm',
      target: 'Contact_DMO__dlm',
      label: 'AccountId',
      certainty: 'confirmed',
    });
    expect(result.relationships[0]?.provenance.confidence).toBe('source');
  });

  it('derives only conservatively matched relationships and marks them inferred', () => {
    const result = normalizeDmos(parseJsonResponse(dmosJson, 'Data Model Objects'), context);
    const edges = deriveInferredRelationships(result.items, context);
    const descriptions = edges.map((edge) => `${edge.source}->${edge.target}:${edge.label}`);

    expect(descriptions).toContain('Contact_DMO__dlm->Account_DMO__dlm:AccountId');
    expect(descriptions).toContain('Order_DMO__dlm->Account_DMO__dlm:AccountId');
    expect(edges.every((edge) => edge.certainty === 'inferred')).toBe(true);
    expect(edges.every((edge) => edge.provenance.confidence === 'derived')).toBe(true);
  });

  it('normalizes mappings including source/from aliases and field detail', () => {
    const result = normalizeMappings(parseJsonResponse(mappingsJson, 'Mappings'), context);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.fieldMappings).toEqual([
      { sourceField: 'Id', targetField: 'Id', transformation: null },
      { sourceField: 'Name', targetField: 'Name', transformation: 'trim' },
    ]);
    expect(result.items[1]).toMatchObject({ sourceObject: 'Order_DLO__dll', targetObject: 'Order_DMO__dlm' });
  });

  it('normalizes documented entity and field developer-name aliases', () => {
    const result = normalizeMappings({
      objectSourceTargetMaps: [{
        developerName: 'Customer_Map__m',
        sourceEntityDeveloperName: 'Customer_DLO__dll',
        targetEntityDeveloperName: 'Customer_DMO__dlm',
        fieldMappings: [{ sourceFieldDeveloperName: 'Id', targetFieldDeveloperName: 'Id' }],
      }],
    }, context);

    expect(result.skipped).toBe(0);
    expect(result.items[0]).toMatchObject({
      apiName: 'Customer_Map__m',
      sourceObject: 'Customer_DLO__dll',
      targetObject: 'Customer_DMO__dlm',
      fieldMappings: [{ sourceField: 'Id', targetField: 'Id' }],
    });
  });

  it('normalizes enriched transform metadata from plausible aliases', () => {
    const record = {
      id: '0TfTEST000000001AAA',
      apiName: 'Batch_Transform__dtm',
      label: 'Batch Transform',
      transformStatus: 'Active',
      type: 'bAtCh',
      inputObjects: 'Account_DLO__dll, Order_DLO__dll',
      targetObjects: ['Account_DMO__dlm'],
      lastRunStatus: 'Failure',
      lastRunTimestamp: '2026-11-17T01:30:00.000Z',
      scheduleSummary: 'Daily at 02:00 UTC',
      transformDefinition: { nodes: [] },
      dataSpace: 'default',
      createdDate: '2026-09-01T09:00:00.000Z',
      LastModifiedDate: '2026-11-16T14:20:00.000Z',
      ownerName: 'architect@example.invalid',
    };
    const result = normalizeDataTransforms({ records: [record] }, context);
    const transform = result.items[0]!;

    expect(result.skipped).toBe(0);
    expect(transform).toMatchObject({
      id: '0TfTEST000000001AAA',
      type: 'Batch',
      status: 'Active',
      lastRunStatus: 'Failure',
      lastRunAt: '2026-11-17T01:30:00.000Z',
      schedule: 'Daily at 02:00 UTC',
      dataSpace: 'default',
      createdAt: '2026-09-01T09:00:00.000Z',
      modifiedAt: '2026-11-16T14:20:00.000Z',
      owner: 'architect@example.invalid',
    });
    expect(transform.inputs).toEqual(['Account_DLO__dll', 'Order_DLO__dll']);
    expect(transform.outputs).toEqual(['Account_DMO__dlm']);
    expect(transform.definition).toBe('{"nodes":[]}');
    expect(transform.raw).toEqual(record);
    expect(transform.status).not.toBe(transform.lastRunStatus);
  });

  it('derives lineage and definition from live Big transform definitions', () => {
    const detail = JSON.parse(transformLiveDetailJson) as { result: Record<string, unknown> };
    const transform = normalizeDataTransforms([detail.result], context).items[0]!;

    expect(transform.inputs).toEqual(['Account_Home__dll']);
    expect(transform.outputs).toEqual(['Account_Cleaned__dll']);
    expect(transform.definition).toContain('AccountTransformDefinition');
    expect(transform.visualDefinition?.nodes).toHaveLength(2);
  });

  it('normalizes streaming type only from explicit values and preserves unknown statuses', () => {
    expect(normalizeTransformType('STREAMING')).toBe('Streaming');
    expect(normalizeTransformType('batch')).toBe('Batch');
    expect(normalizeTransformType('Scheduled_Transform__dtm')).toBeNull();
    expect(normalizeTransformType('scheduled')).toBeNull();

    const result = normalizeDataTransforms([
      { apiName: 'Future_Transform__dtm', status: 'Needs Migration' },
    ], context);
    expect(result.items[0]?.status).toBe('Needs Migration');
    expect(result.items[0]?.type).toBeUndefined();
    expect(result.items[0]?.inputs).toBeNull();
  });

  it('accepts sparse transform records without inventing fields', () => {
    const record = { apiName: 'Sparse_Transform', status: 'Active' };
    const transform = normalizeDataTransforms([record], context).items[0]!;

    expect(transform.label).toBeNull();
    expect(transform.id).toBeNull();
    expect(transform.lastRunStatus).toBeNull();
    expect(transform.schedule).toBeNull();
    expect(transform.raw).toEqual(record);
    expect(dataTransformSchema.safeParse({ apiName: 'Sparse_Transform', provenance: transform.provenance }).success).toBe(true);
    expect(transformBundleSchema.safeParse({
      transform,
      runs: [],
      schedule: null,
      sections: { detail: 'available', runHistory: 'unsupported', schedule: 'unsupported' },
      messages: { detail: null, runHistory: null, schedule: null },
    }).success).toBe(true);
  });

  it('redacts credential-shaped values from transform raw and definition text', () => {
    // The list normalizer keeps the source row as `raw`; like every other
    // family it must not carry secret-shaped values into snapshots/exports,
    // even when the caller bypasses the CLI runner's text redaction.
    const result = normalizeDataTransforms([{
      apiName: 'Leaky_Transform',
      password: 'hunter2-secret',
      nested: { apiKey: 'AKIA1234567890' },
      definition: 'connect with password=hunter2-secret inside',
    }], context);
    const serialized = JSON.stringify(result.items[0]);
    expect(serialized).not.toContain('hunter2-secret');
    expect(serialized).not.toContain('AKIA1234567890');
    expect(result.items[0]?.apiName).toBe('Leaky_Transform');
  });

  it('prefers an exact object match over an earlier substring candidate for inferred edges', () => {
    const result = normalizeDmos([
      { developerName: 'AcctOwner__dlm', label: 'Account Team', fields: [] },
      { developerName: 'Account_DMO__dlm', label: 'Account', fields: [] },
      {
        developerName: 'Order_DMO__dlm',
        label: 'Order',
        fields: [{ developerName: 'AccountId', label: 'Account Id' }],
      },
    ], context);
    const edges = deriveInferredRelationships(result.items, context);
    expect(edges).toContainEqual(expect.objectContaining({
      source: 'Order_DMO__dlm',
      target: 'Account_DMO__dlm',
      label: 'AccountId',
    }));
    expect(edges.some((edge) => edge.target === 'AcctOwner__dlm')).toBe(false);
  });

  it('skips transform records with no identifying api name', () => {
    const result = normalizeDataTransforms([{ label: 'No name' }, 'not a record', { apiName: 'Valid_Transform' }], context);
    expect(result.skipped).toBe(2);
    expect(result.items.map((item) => item.apiName)).toEqual(['Valid_Transform']);
  });

  it('normalizes Calculated Insights from the collection envelope and keeps how the KPI is computed', () => {
    const result = normalizeCalculatedInsights(JSON.parse(calculatedInsightsJson), context);
    expect(result.skipped).toBe(0);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      apiName: 'Account_Engagement_Score',
      label: 'Account Engagement Score',
      dataSpace: 'default',
      status: 'Active',
      calculatedInsightStatus: 'Active',
      lastRunStatus: 'Succeeded',
      lastRunAt: '2026-11-17T03:00:00.000Z',
      // Dimensions then measures, de-duplicated (Account appears in both).
      sources: ['Account_DMO__dlm', 'Contact_DMO__dlm'],
    });
    // The definition is metadata about the calculation, so the SQL is kept.
    expect(result.items[0]!.expression).toBe('SELECT Id, COUNT(*) FROM Account_DMO__dlm GROUP BY Id');
    expect(result.items[0]!.referencedFields).toBeNull();
  });

  it('skips Calculated Insight rows with no identifying api name', () => {
    const result = normalizeCalculatedInsights({
      collection: {
        items: [
          { displayName: 'No name', dimensions: [], measures: [] },
          { apiName: 'Named_Insight', dimensions: [{ dataSource: { sourceApiName: 'Account_DMO__dlm' } }], measures: [] },
          'not a record',
        ],
        total: 3,
      },
    }, context);
    expect(result.skipped).toBe(2);
    expect(result.items.map((item) => item.apiName)).toEqual(['Named_Insight']);
    expect(result.items[0]!.sources).toEqual(['Account_DMO__dlm']);
  });

  it('keeps demo fixtures valid against the shared domain schemas', () => {
    expect(inventorySnapshotSchema.safeParse(demoInventory).success).toBe(true);
    expect(Object.values(demoTransformBundles).every((bundle) => transformBundleSchema.safeParse(bundle).success)).toBe(true);
    expect(demoInventory.capabilities.find((entry) => entry.family === 'data-transforms')?.status).toBe('available');
    expect(demoInventory.warnings).toHaveLength(0);
    expect(demoInventory.dataTransforms.some((transform) => transform.type === 'Streaming')).toBe(true);
  });
});
