import { describe, expect, it, vi } from 'vitest';
import { CliError } from '@dcat/salesforce-cli';
import {
  activationsJson,
  activationTargetsJson,
  calculatedInsightsJson,
  connectorCatalogJson,
  connectorConnectionsJson,
  dataSpacesJson,
  dataStreamsJson,
  dataTransformsJson,
  demoOrgs,
  dlosJson,
  dmoRelationshipsJson,
  dmosJson,
  dmosOffsetPage2Json,
  dataActionsJson,
  dataActionTargetsJson,
  dataGraphsJson,
  forbiddenRestOutput,
  identityResolutionsJson,
  malformedApiJson,
  mappingNotFoundOutput,
  mappingsJson,
  paginatedDlosPage1Json,
  paginatedDlosPage2Json,
  segmentsJson,
  unsupportedRestOutput,
  versionsJson,
} from '@dcat/test-fixtures';
import { classifyRestFailure } from './capabilities.ts';
import { discoverInventory, extractHttpStatus, fetchCollection, isTransientRestFailure } from './discover.ts';
import type { RestClient } from './discover.ts';
import {
  buildConnectorCatalogPath,
  buildConnectorConnectionsPath,
  buildDataTransformPath,
  buildDmoRelationshipsPath,
  buildFamilyPath,
  buildIdentityResolutionPath,
  buildActivationPath,
  buildActivationTargetPath,
  buildDataActionPath,
  buildDataActionTargetPath,
  buildDataGraphMetadataPath,
  buildMappingPath,
  buildSegmentPath,
  DATA_SPACE_PAGE_SIZE,
  DATA_STREAM_PAGE_SIZE,
  DLO_PAGE_SIZE,
  DMO_PAGE_SIZE,
  RELATIONSHIP_REQUEST_PAGE_SIZE,
  SEGMENT_PAGE_SIZE,
} from './endpoints.ts';

const org = demoOrgs[0]!;
const base = 'services/data/v65.0/ssot';
const dmoPath = `${base}/data-model-objects?limit=25&offset=0`;
const dmoApiNames = ['Account_DMO__dlm', 'Contact_DMO__dlm', 'Order_DMO__dlm'];
const dmoSpaces: Record<string, string> = {
  Account_DMO__dlm: 'default',
  Contact_DMO__dlm: 'default',
  Order_DMO__dlm: 'sales_space',
};
const mappingPaths = dmoApiNames.map((name) => buildMappingPath(name, '65.0', dmoSpaces[name]));
const functionalityNotEnabled = JSON.stringify([{
  message: 'This feature is not currently enabled for this user type or org: [CdpDataSpace]',
  errorCode: 'FUNCTIONALITY_NOT_ENABLED',
}]);

function fakeCliAtVersion(
  version: string,
  overrides: Record<string, string | Error | Array<string | Error>> = {},
): RestClient {
  const versionBase = `services/data/v${version}/ssot`;
  const versionDmoPath = `${versionBase}/data-model-objects?limit=25&offset=0`;
  const paths: Record<string, string | Error | Array<string | Error>> = {
    'services/data/': versionsJson,
    [`${versionBase}/data-spaces?limit=100`]: dataSpacesJson,
    [`${versionBase}/data-lake-objects?limit=20`]: dlosJson,
    [versionDmoPath]: dmosJson,
    [`${versionBase}/data-model-objects?limit=25&offset=100`]: dmosOffsetPage2Json,
    [`${versionBase}/data-model-object-mappings`]: mappingsJson,
    ...Object.fromEntries(dmoApiNames.map((name) => [
      buildMappingPath(name, version, dmoSpaces[name]), mappingsJson,
    ])),
    [`${versionBase}/data-streams?limit=10`]: dataStreamsJson,
    [`${versionBase}/calculated-insights?batchSize=50&offset=0`]: calculatedInsightsJson,
    [buildSegmentPath(version, 'default')]: segmentsJson,
    [buildSegmentPath(version, 'sales_space')]: JSON.stringify({ segments: [], totalSize: 0, batchSize: 50, offset: 0 }),
    [buildActivationPath(version, null)]: activationsJson,
    [buildActivationPath(version, 'sales_space')]: activationsJson,
    [buildActivationTargetPath(version)]: activationTargetsJson,
    [buildIdentityResolutionPath(version, null)]: identityResolutionsJson,
    [buildIdentityResolutionPath(version, 'sales_space')]: identityResolutionsJson,
    [buildDataGraphMetadataPath(version, 'default')]: dataGraphsJson,
    [buildDataGraphMetadataPath(version, 'sales_space')]: JSON.stringify({ dataGraphMetadata: [] }),
    [buildDataActionPath(version, 'default')]: dataActionsJson,
    [buildDataActionPath(version, 'sales_space')]: JSON.stringify({ dataActions: [] }),
    [buildDataActionTargetPath(version)]: dataActionTargetsJson,
    [buildConnectorCatalogPath(version)]: connectorCatalogJson,
    [buildConnectorConnectionsPath(version, 'SalesforceDotCom')]: connectorConnectionsJson,
    [buildFamilyPath('data-transforms', version)]: dataTransformsJson,
    ...overrides,
  };
  const indexes = new Map<string, number>();
  return {
    restGet: vi.fn(async (_alias: string, path: string) => {
      const value = paths[path];
      if (value === undefined && path.includes('/relationships?')) return '';
      if (value === undefined) throw new Error(`Unexpected REST path: ${path}`);
      if (Array.isArray(value)) {
        const index = indexes.get(path) ?? 0;
        indexes.set(path, index + 1);
        const entry = value[Math.min(index, value.length - 1)]!;
        if (typeof entry === 'string') return entry;
        throw entry;
      }
      if (value instanceof Error) throw value;
      return value;
    }),
  };
}

function fakeCli(
  overrides: Record<string, string | Error | Array<string | Error>> = {},
): RestClient {
  return fakeCliAtVersion('65.0', overrides);
}

function pathCalls(cli: RestClient, path: string): number {
  return vi.mocked(cli.restGet).mock.calls.filter(([, requested]) => requested === path).length;
}

describe('live Data 360 discovery', () => {
  it('extracts CLI-style status codes and classifies failures conservatively', () => {
    expect(extractHttpStatus('Exited with code 403.')).toBe(403);
    expect(extractHttpStatus('status: 404')).toBe(404);
    expect(extractHttpStatus('no status here')).toBeNull();
    expect(classifyRestFailure(extractHttpStatus('Exited with code 403.'), 'Exited with code 403.').status).toBe('forbidden');
    expect(classifyRestFailure(null, 'user not found for this org').status).toBe('error');
    expect(classifyRestFailure(null, 'endpoint not found').status).toBe('unsupported');
    // Bare Salesforce errorCodes (no numeric status survives the adapter) are
    // still endpoint-level answers, not generic failures.
    expect(classifyRestFailure(null, 'NOT_FOUND: The requested resource does not exist').status).toBe('unsupported');
    expect(classifyRestFailure(null, 'FORBIDDEN: The requested resource is not accessible').status).toBe('forbidden');
    expect(classifyRestFailure(null, 'INSUFFICIENT_ACCESS: Insufficient access').status).toBe('forbidden');
    expect(classifyRestFailure(null, `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`).status)
      .toBe('unsupported');
    // Caller cancellation reuses the TIMEOUT code but is never transient:
    // retrying it would fail families the user simply stopped.
    expect(isTransientRestFailure(new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.'))).toBe(false);
    expect(isTransientRestFailure(new CliError('TIMEOUT', 'Salesforce CLI command timed out after 90000 ms.'))).toBe(true);
  });

  it('builds a complete normalized snapshot with provenance and certainty labels', async () => {
    const cli = fakeCli();
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory).toMatchObject({
      mode: 'live',
      apiVersion: '65.0',
      org: { alias: org.alias },
    });
    expect(inventory.dataSpaces).toHaveLength(2);
    expect(inventory.dlos).toHaveLength(2);
    expect(inventory.dmos).toHaveLength(3);
    expect(inventory.mappings).toHaveLength(2);
    expect(inventory.dataStreams).toHaveLength(1);
    expect(inventory.dataStreams[0]).toMatchObject({
      sourceConnector: 'SalesforceDotCom',
      sourceConnectorLabel: 'Salesforce CRM',
      sourceConnectionName: 'SalesforceDotCom_Home',
      sourceConnectionLabel: 'EPIC OrgFarm',
      sourceConnectionStatus: 'Connected',
      sourceDataSource: 'Salesforce_Home',
    });
    expect(inventory.dataStreams[0]?.connectorLookup?.endpoints).toEqual([
      buildConnectorCatalogPath('65.0'),
      buildConnectorConnectionsPath('65.0', 'SalesforceDotCom'),
    ]);
    expect(inventory.dataTransforms).toHaveLength(1);
    expect(inventory.calculatedInsights).toHaveLength(1);
    expect(inventory.calculatedInsights[0]?.sources).toEqual(['Account_DMO__dlm', 'Contact_DMO__dlm']);
    expect(inventory.segments).toHaveLength(1);
    expect(inventory.segments[0]).toMatchObject({ apiName: 'Engaged_Accounts_Segment', segmentOnApiName: 'Account_DMO__dlm' });
    expect(inventory.activations).toHaveLength(2);
    expect(inventory.activationTargets).toHaveLength(1);
    expect(inventory.identityResolutions).toHaveLength(1);
    expect(inventory.identityResolutions[0]).toMatchObject({
      rulesetId: 'rs-001',
      objectApiName: 'Account_DLO__dll',
      reconciliationRules: [{ unifiedDmoName: 'UnifiedAccountContact_DMO__dlm' }],
    });
    expect(inventory.dataGraphs).toHaveLength(1);
    expect(inventory.dataGraphs[0]).toMatchObject({
      developerName: 'Account_Engagement_Graph',
      memberDmoName: 'Account_DMO__dlm',
      relatedObjectNames: ['Contact_DMO__dlm'],
    });
    expect(inventory.dataActions).toHaveLength(1);
    expect(inventory.dataActions[0]).toMatchObject({
      developerName: 'Account_Engagement_Action',
      sources: [{ objectName: 'Account_DMO__dlm' }],
      targetNames: ['Email_Send_Target'],
      dataGraphNames: ['Account_Engagement_Graph'],
    });
    expect(inventory.dataActionTargets).toHaveLength(1);
    expect(inventory.dataActionTargets[0]).toMatchObject({ apiName: 'Email_Send_Target', type: 'Email' });
    expect('config' in inventory.dataActionTargets[0]!).toBe(false);
    expect(JSON.stringify(inventory.dataActions)).not.toContain('SENTINEL');
    expect(JSON.stringify(inventory.dataActionTargets)).not.toContain('SENTINEL');
    expect(inventory.capabilities.map((capability) => capability.status)).toEqual(Array(15).fill('available'));
    expect(inventory.warnings).toHaveLength(0);
    expect(pathCalls(cli, `${base}/data-model-object-mappings`)).toBe(0);
    for (const path of mappingPaths) expect(pathCalls(cli, path)).toBe(1);
    expect(inventory.dlos[0]?.provenance).toMatchObject({
      orgId: org.orgId,
      orgAlias: org.alias,
      apiVersion: '65.0',
      confidence: 'source',
    });
    expect(inventory.dmos[0]?.fields[0]?.provenance.confidence).toBe('source');
    expect(inventory.relationships.some((edge) => edge.certainty === 'confirmed')).toBe(true);
    expect(inventory.relationships.some((edge) => edge.certainty === 'inferred')).toBe(true);
  });

  it('treats a live org with zero DMOs as an empty result and skips invalid mapping lookups', async () => {
    const cli = fakeCli({
      [dmoPath]: JSON.stringify({ dataModelObject: [] }),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.mode).toBe('live');
    expect(inventory.dmos).toEqual([]);
    expect(inventory.relationships).toEqual([]);
    expect(inventory.capabilities.find((entry) => entry.family === 'dmos')).toMatchObject({
      status: 'available',
      itemCount: 0,
    });
    expect(inventory.capabilities.find((entry) => entry.family === 'mappings')).toMatchObject({
      status: 'not-started',
      itemCount: 0,
      message: /no DMOs were found/,
    });
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'mappings', code: 'MAPPINGS_SKIPPED', severity: 'info' }),
    ]));
    expect(inventory.warnings.some((warning) => warning.severity === 'error')).toBe(false);
    expect(pathCalls(cli, `${base}/data-model-object-mappings`)).toBe(0);
    for (const path of mappingPaths) expect(pathCalls(cli, path)).toBe(0);
  });

  it('queries mappings by encoded DMO developer name and accepts documented envelopes', async () => {
    const dmoName = 'Customer & Partner__dlm';
    const path = buildMappingPath(dmoName, '65.0', 'default');
    const cli = fakeCli({
      [dmoPath]: JSON.stringify({ records: [{ apiName: dmoName }] }),
      [path]: JSON.stringify({
        objectSourceTargetMaps: [{
          developerName: 'Customer_Map__m',
          sourceEntityDeveloperName: 'Customer_DLO__dll',
          targetEntityDeveloperName: dmoName,
          fieldMappings: [{ sourceFieldDeveloperName: 'Id', targetFieldDeveloperName: 'Id' }],
        }],
      }),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(path).toContain('dmoDeveloperName=Customer%20%26%20Partner__dlm');
    expect(pathCalls(cli, path)).toBe(1);
    expect(pathCalls(cli, `${base}/data-model-object-mappings`)).toBe(0);
    expect(inventory.mappings).toHaveLength(1);
    expect(inventory.mappings[0]).toMatchObject({
      apiName: 'Customer_Map__m',
      sourceObject: 'Customer_DLO__dll',
      targetObject: dmoName,
      fieldMappings: [{ sourceField: 'Id', targetField: 'Id' }],
    });
  });

  it('loads per-DMO relationships and preserves source status', async () => {
    const relationshipPath = buildDmoRelationshipsPath('Account_DMO__dlm', '65.0', 'default');
    const cli = fakeCli({ [relationshipPath]: dmoRelationshipsJson });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(pathCalls(cli, relationshipPath)).toBe(1);
    expect(inventory.relationships).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: '0geDEMO000000001AAA',
        source: 'Account_DMO__dlm',
        target: 'Contact_DMO__dlm',
        label: 'ContactId',
        targetField: 'Id',
        cardinality: 'ManyToOne',
        status: 'INACTIVE',
        certainty: 'confirmed',
      }),
    ]));
    expect(inventory.relationships.find((edge) => edge.id === '0geDEMO000000001AAA')?.provenance)
      .toMatchObject({ sourceEndpoint: relationshipPath, confidence: 'source' });
  });

  it('follows DMO offset pages even when the response has no continuation cursor', async () => {
    const fullPage = JSON.stringify({
      dataModelObject: Array.from({ length: 100 }, (_, index) => ({
        name: `Standard_${index}__dlm`,
        dataSpaceName: 'default',
        isEnabled: false,
        fields: [],
      })),
    });
    const nextPath = `${base}/data-model-objects?limit=25&offset=100`;
    const cli = fakeCli({
      [dmoPath]: fullPage,
      [nextPath]: dmosOffsetPage2Json,
      [buildMappingPath('Page2_DMO__dlm', '65.0', 'default')]: mappingsJson,
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dmos).toHaveLength(101);
    expect(pathCalls(cli, nextPath)).toBe(1);
    expect(inventory.capabilities.find((entry) => entry.family === 'dmos')).toMatchObject({
      status: 'available',
      itemCount: 101,
    });
    expect(inventory.warnings).toHaveLength(0);
  });

  it('follows bounded Data Transform offset pages in one-shot discovery', async () => {
    const transformPage1 = JSON.stringify({
      dataTransforms: Array.from({ length: 20 }, (_, index) => ({
        name: `Transform_${String(index + 1).padStart(3, '0')}`,
        label: `Transform ${index + 1}`,
      })),
      totalSize: 21,
    });
    const transformPage2 = JSON.stringify({
      dataTransforms: [{ name: 'Transform_021', label: 'Transform 21' }],
      totalSize: 21,
    });
    const cli = fakeCli({
      [buildFamilyPath('data-transforms', '65.0')]: transformPage1,
      [buildDataTransformPath('65.0', 20)]: transformPage2,
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dataTransforms.map((transform) => transform.apiName)).toEqual([
      ...Array.from({ length: 20 }, (_, index) => `Transform_${String(index + 1).padStart(3, '0')}`),
      'Transform_021',
    ]);
    expect(pathCalls(cli, buildDataTransformPath('65.0', 20))).toBe(1);
    expect(inventory.capabilities.find((entry) => entry.family === 'data-transforms')).toMatchObject({
      status: 'available',
      itemCount: 21,
    });
  });

  it('classifies a CLI output limit as a size gap instead of raw CLI text', async () => {
    // Every rung of the ladder (Medium 5 → 2 → 1, then Small 1) overflows.
    const overflow = () => new CliError(
      'OUTPUT_LIMIT',
      'Salesforce CLI output exceeded the safe size limit.',
    );
    const cli = fakeCli({
      [`${base}/data-transforms?filterGroup=Medium&limit=5&offset=0`]: overflow(),
      [`${base}/data-transforms?filterGroup=Medium&limit=2&offset=0`]: overflow(),
      [`${base}/data-transforms?filterGroup=Medium&limit=1&offset=0`]: overflow(),
      [`${base}/data-transforms?filterGroup=Small&limit=1&offset=0`]: overflow(),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.capabilities.find((entry) => entry.family === 'data-transforms')).toMatchObject({
      status: 'error',
    });
    expect(inventory.capabilities.find((entry) => entry.family === 'data-transforms')?.message)
      .toMatch(/too large.*smaller pages/i);
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        family: 'data-transforms',
        code: 'OUTPUT_LIMIT',
        message: expect.stringMatching(/too large.*smaller pages/i),
      }),
    ]));
  });

  it('steps Data Transform pages down after an output limit in one-shot discovery', async () => {
    const page = (names: string[]) => JSON.stringify({
      dataTransforms: names.map((apiName) => ({ apiName, label: apiName })),
      totalSize: 3,
    });
    const cli = fakeCli({
      [`${base}/data-transforms?filterGroup=Medium&limit=2&offset=0`]: page(['Transform_001', 'Transform_002']),
      [`${base}/data-transforms?filterGroup=Medium&limit=2&offset=2`]: page(['Transform_003']),
      [buildFamilyPath('data-transforms', '65.0')]: new CliError(
        'OUTPUT_LIMIT',
        'Salesforce CLI output exceeded the safe size limit.',
      ),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dataTransforms.map((transform) => transform.apiName)).toEqual([
      'Transform_001', 'Transform_002', 'Transform_003',
    ]);
    expect(inventory.capabilities.find((entry) => entry.family === 'data-transforms')).toMatchObject({
      status: 'available',
      itemCount: 3,
    });
    expect(inventory.warnings.filter((warning) => warning.code === 'PAGE_SIZE_REDUCED')).toHaveLength(1);
    expect(inventory.warnings.some((warning) => warning.code === 'OUTPUT_LIMIT')).toBe(false);
  });

  it('does not follow a continuation into an unrelated REST endpoint', async () => {
    const crossFamilyPath = 'services/data/v65.0/query/01gABC?locator=abc%2B123';
    const cli = fakeCli({
      [`${base}/data-lake-objects?limit=20`]: JSON.stringify({
        records: [{ apiName: 'Only_DLO__dll', fields: [] }],
        nextPageUrl: `/${crossFamilyPath}`,
      }),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(pathCalls(cli, crossFamilyPath)).toBe(0);
    expect(inventory.dlos).toHaveLength(1);
    expect(inventory.warnings.some((warning) => warning.message.includes('different REST endpoint'))).toBe(true);
  });

  it('queries mappings only for source-enabled DMOs and leaves disabled DMOs as explicit gaps', async () => {
    const enabledPath = buildMappingPath('Enabled_DMO__dlm', '65.0', 'default');
    const cli = fakeCli({
      [dmoPath]: JSON.stringify({
        dataModelObject: [
          { name: 'Enabled_DMO__dlm', dataSpaceName: 'default', isEnabled: true, fields: [] },
          { name: 'Disabled_DMO__dlm', dataSpaceName: 'default', isEnabled: false, fields: [] },
        ],
      }),
      [enabledPath]: mappingsJson,
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(pathCalls(cli, enabledPath)).toBe(1);
    for (const path of mappingPaths) expect(pathCalls(cli, path)).toBe(0);
    expect(inventory.warnings.every((warning) => warning.severity !== 'error')).toBe(true);
    expect(inventory.capabilities.find((entry) => entry.family === 'mappings')?.status).toBe('available');
  });

  it('treats a DMO-specific mapping NOT_FOUND as an empty result', async () => {
    const cli = fakeCli({
      [mappingPaths[0]!]: new CliError('COMMAND_FAILED', mappingNotFoundOutput),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.warnings.every((warning) => warning.severity !== 'error')).toBe(true);
    expect(inventory.capabilities.find((entry) => entry.family === 'mappings')).toMatchObject({
      status: 'available',
      itemCount: 2,
    });
  });

  it('keeps real mapping lookup errors visible instead of treating them as empty data', async () => {
    const message = 'Salesforce CLI command failed: INVALID_INPUT: DMO or Source Object (CRM) developer Name is missing';
    const cli = fakeCli(Object.fromEntries(
      mappingPaths.map((path) => [path, new CliError('COMMAND_FAILED', message)]),
    ));
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.capabilities.find((entry) => entry.family === 'mappings')).toMatchObject({
      status: 'error',
      itemCount: 0,
      message,
    });
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'mappings', code: 'ERROR', severity: 'error' }),
    ]));
  });

  it('keeps other families when one endpoint is forbidden', async () => {
    const cli = fakeCli({
      [dmoPath]: new CliError('COMMAND_FAILED', forbiddenRestOutput),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    const dmosCapability = inventory.capabilities.find((capability) => capability.family === 'dmos');

    expect(dmosCapability?.status).toBe('forbidden');
    expect(dmosCapability?.message).toMatch(/Access denied/);
    expect(inventory.dmos).toHaveLength(0);
    expect(inventory.dlos).toHaveLength(2);
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'dmos', severity: 'error' }),
    ]));
    expect(inventory.relationships.some((edge) => edge.certainty === 'confirmed')).toBe(false);
  });

  it('reports a forbidden DMO lookup instead of a skipped mappings capability', async () => {
    const cli = fakeCli({
      [dmoPath]: new CliError('COMMAND_FAILED', forbiddenRestOutput),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    const capability = inventory.capabilities.find((entry) => entry.family === 'mappings');

    expect(capability).toMatchObject({ status: 'forbidden', itemCount: 0 });
    expect(capability?.message).toMatch(/Access denied/);
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'mappings', code: 'FORBIDDEN', severity: 'error' }),
    ]));
  });

  it('keeps raw connector codes when connector lookups fail', async () => {
    const cli = fakeCli({
      [buildConnectorCatalogPath('65.0')]: new CliError('COMMAND_FAILED', 'Status: 500 Server Error'),
      [buildConnectorConnectionsPath('65.0', 'SalesforceDotCom')]: new CliError('COMMAND_FAILED', 'Status: 500 Server Error'),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dataStreams[0]).toMatchObject({
      sourceConnector: 'SalesforceDotCom',
      sourceConnectorLabel: null,
      sourceConnectionLabel: null,
    });
    expect(inventory.capabilities).toHaveLength(15);
    expect(inventory.warnings.filter((warning) => warning.family === 'stream-enrichment')).toHaveLength(2);
  });

  it('treats a 404 as unsupported rather than an empty dataset', async () => {
    const cli = fakeCli(Object.fromEntries(
      mappingPaths.map((path) => [path, new CliError('COMMAND_FAILED', unsupportedRestOutput)]),
    ));
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    const capability = inventory.capabilities.find((entry) => entry.family === 'mappings');

    expect(capability?.status).toBe('unsupported');
    expect(capability?.message).toMatch(/unavailable for this org or API version/);
    expect(inventory.mappings).toHaveLength(0);
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'mappings', severity: 'warning' }),
    ]));
  });

  it('treats FUNCTIONALITY_NOT_ENABLED as a capability gap rather than a failed family', async () => {
    const cli = fakeCli({
      'services/data/': versionsJson,
      [`${base}/data-spaces?limit=100`]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [`${base}/data-lake-objects?limit=20`]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [dmoPath]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      ...Object.fromEntries(mappingPaths.map((path) => [
        path,
        new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      ])),
      [`${base}/data-streams?limit=10`]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [buildFamilyPath('data-transforms', '65.0')]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [`${base}/calculated-insights?batchSize=50&offset=0`]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      // Data Spaces failed too, so segments falls back to one unscoped chain.
      [buildSegmentPath('65.0', null)]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [buildActivationPath('65.0', null)]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [buildActivationTargetPath('65.0')]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [buildIdentityResolutionPath('65.0', null)]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [buildDataGraphMetadataPath('65.0', null)]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [buildDataActionPath('65.0', null)]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
      [buildDataActionTargetPath('65.0')]: new CliError('COMMAND_FAILED', `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.capabilities.slice(1).every((capability) => capability.status === 'unsupported')).toBe(true);
    expect(inventory.capabilities[1]?.message).toMatch(/Data 360 is not enabled for this user or org/);
    // 6 core families + insights + segment/activation/identity/graph/action unscoped chains + both target lists.
    expect(inventory.warnings.filter((warning) => warning.code === 'UNSUPPORTED')).toHaveLength(14);
    expect(inventory.warnings.every((warning) => warning.severity !== 'error')).toBe(true);
    expect(pathCalls(cli, `${base}/data-spaces?limit=100`)).toBe(1);
  });

  it('reports Calculated Insights as unsupported with update guidance on an older bridge', async () => {
    const cli = fakeCli({
      [`${base}/calculated-insights?batchSize=50&offset=0`]: new CliError(
        'COMMAND_FAILED',
        'Unsupported bridge operation: calculated-insights',
      ),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    const insights = inventory.capabilities.find((entry) => entry.family === 'calculated-insights');
    expect(insights).toMatchObject({ status: 'unsupported' });
    expect(insights?.message).toMatch(/bridge is too old to read Calculated Insights/i);
    expect(inventory.calculatedInsights).toEqual([]);
    // Every other family still loads.
    expect(inventory.dmos.length).toBeGreaterThan(0);
    expect(inventory.dataTransforms.length).toBeGreaterThan(0);
    // Optional families are quiet: unsupported on an old bridge is info.
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'calculated-insights', code: 'UNSUPPORTED', severity: 'info' }),
    ]));
  });

  it('issues zero optional requests when optional families are turned off', async () => {
    const cli = fakeCli();
    const inventory = await discoverInventory({
      cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' },
      includeOptionalFamilies: false,
    });

    const calls = vi.mocked(cli.restGet).mock.calls.map(([, path]) => path as string);
    for (const marker of [
      '/calculated-insights', '/segments', '/activations', '/activation-targets',
      '/identity-resolutions', '/data-graphs', '/data-actions', '/data-action-targets',
    ]) {
      expect(calls.some((path) => path.includes(marker)), marker).toBe(false);
    }
    expect(inventory.calculatedInsights).toEqual([]);
    expect(inventory.segments).toEqual([]);
    expect(inventory.activations).toEqual([]);
    expect(inventory.activationTargets).toEqual([]);
    expect(inventory.identityResolutions).toEqual([]);
    expect(inventory.dataGraphs).toEqual([]);
    expect(inventory.dataActions).toEqual([]);
    expect(inventory.dataActionTargets).toEqual([]);
    for (const family of [
      'calculated-insights', 'segments', 'activations', 'activation-targets',
      'identity-resolutions', 'data-graphs', 'data-actions', 'data-action-targets',
    ] as const) {
      const capability = inventory.capabilities.find((entry) => entry.family === family);
      expect(capability, family).toMatchObject({ status: 'not-started', message: 'Turned off in Settings' });
    }
    expect(inventory.dmos.length).toBeGreaterThan(0);
  });

  it('reports malformed responses as errors instead of inventing empty results', async () => {
    const cli = fakeCli({ [`${base}/data-spaces?limit=100`]: malformedApiJson });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    const capability = inventory.capabilities.find((entry) => entry.family === 'data-spaces');

    expect(capability?.status).toBe('error');
    expect(capability?.message).toMatch(/not valid JSON/);
    expect(inventory.dataSpaces).toHaveLength(0);
  });

  it('follows continuation tokens across pages', async () => {
    const cli = fakeCli({
      [`${base}/data-lake-objects?limit=20`]: paginatedDlosPage1Json,
      [`${base}/data-lake-objects?limit=20&nextToken=page-2-token`]: paginatedDlosPage2Json,
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dlos.map((object) => object.apiName)).toEqual(['Page1_DLO__dll', 'Page2_DLO__dll']);
    expect(inventory.capabilities.find((entry) => entry.family === 'dlos')?.status).toBe('available');
    expect(cli.restGet).toHaveBeenCalledWith(org.alias, `${base}/data-lake-objects?limit=20&nextToken=page-2-token`);
  });

  it('marks partial results when the pagination limit is reached', async () => {
    const cli = fakeCli({
      [`${base}/data-lake-objects?limit=20`]: paginatedDlosPage1Json,
      [`${base}/data-lake-objects?limit=20&nextToken=page-2-token`]: paginatedDlosPage2Json,
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, maxPages: 1, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dlos).toHaveLength(1);
    expect(inventory.capabilities.find((entry) => entry.family === 'dlos')?.status).toBe('partial');
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'dlos', code: 'PAGINATION_LIMIT' }),
    ]));
  });

  it('stops when a continuation token repeats instead of paging to the cap', async () => {
    const page2Path = `${base}/data-lake-objects?limit=20&nextToken=abc`;
    const loopingBody = JSON.stringify({
      records: [{ apiName: 'Same_DLO__dll', fields: [] }],
      nextToken: 'abc',
    });
    const cli = fakeCli({
      [`${base}/data-lake-objects?limit=20`]: loopingBody,
      [page2Path]: loopingBody,
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(pathCalls(cli, page2Path)).toBe(1);
    expect(inventory.dlos.map((object) => object.apiName)).toEqual(['Same_DLO__dll']);
    expect(inventory.capabilities.find((entry) => entry.family === 'dlos')?.status).toBe('partial');
  });

  it('keeps fetched pages when a continuation path would exceed the CLI path limit', async () => {
    const longToken = 'x'.repeat(500);
    const page1 = JSON.stringify({
      records: [{ apiName: 'Page1_DLO__dll', fields: [] }],
      nextPageUrl: `/${base}/data-lake-objects?limit=20&pageToken=${longToken}`,
    });
    const cli: RestClient = {
      restGet: vi.fn(async () => page1),
    };
    const fetched = await fetchCollection(cli, org.alias, `${base}/data-lake-objects?limit=20`, 'dlos', 10);

    expect(fetched.entries).toHaveLength(1);
    expect(vi.mocked(cli.restGet)).toHaveBeenCalledTimes(1);
    expect(fetched.warnings.join(' ')).toMatch(/continuation/i);
  });

  it('marks a family partial when the reported total exceeds the rows returned without a continuation', async () => {
    const cli = fakeCli({
      [`${base}/data-lake-objects?limit=20`]: JSON.stringify({
        records: [{ apiName: 'Only_DLO__dll', fields: [] }],
        totalSize: 40,
      }),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dlos.map((object) => object.apiName)).toEqual(['Only_DLO__dll']);
    expect(inventory.capabilities.find((entry) => entry.family === 'dlos')?.status).toBe('partial');
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'dlos', code: 'COUNT_MISMATCH' }),
    ]));
  });

  it('stops a token family after one empty page that still advertises more', async () => {
    const streamsPath = `${base}/data-streams?limit=10`;
    const cli = fakeCli({
      [streamsPath]: JSON.stringify({
        dataStreams: [],
        totalSize: 181,
        nextPageUrl: '/services/data/v65.0/ssot/data-streams?limit=10&offset=10',
      }),
    });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.dataStreams).toHaveLength(0);
    expect(inventory.capabilities.find((entry) => entry.family === 'data-streams')).toMatchObject({ status: 'partial' });
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'data-streams', code: 'EMPTY_PAGE_WITH_MORE' }),
    ]));
    expect(pathCalls(cli, streamsPath)).toBe(1);
  });

  it('loads pinned metadata when only the version-list check fails', async () => {
    const cli = fakeCliAtVersion('67.0', {
      'services/data/': new CliError('COMMAND_FAILED', forbiddenRestOutput),
    });
    const onApiVersionResolved = vi.fn();
    const inventory = await discoverInventory({
      cli,
      alias: org.alias,
      org,
      apiVersionSelection: { mode: 'recommended' },
      onApiVersionResolved,
    });

    expect(inventory.apiVersion).toBe('67.0');
    expect(inventory.dlos).toHaveLength(2);
    expect(inventory.capabilities.every((capability) => capability.status === 'available')).toBe(true);
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'API_VERSION_PROBE_UNAVAILABLE', severity: 'warning' }),
    ]));
    expect(onApiVersionResolved).toHaveBeenCalledWith(expect.objectContaining({
      apiVersion: '67.0',
      probe: expect.objectContaining({ failed: true, status: 'forbidden' }),
    }));
  });

  it('fails cleanly when API version discovery is unavailable', async () => {
    const cli = fakeCli({ 'services/data/': new CliError('COMMAND_FAILED', forbiddenRestOutput) });
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    expect(inventory.apiVersion).toBeNull();
    expect(inventory.capabilities[0]?.status).toBe('forbidden');
    expect(inventory.capabilities.slice(1).every((capability) => capability.status === 'error')).toBe(true);
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'API_VERSION_UNAVAILABLE', severity: 'error' }),
    ]));
    expect(JSON.stringify(inventory.warnings)).not.toContain('ERROR running api request');
    expect(inventory.dlos).toHaveLength(0);
    expect(cli.restGet).toHaveBeenCalledTimes(1);
  });

  it('extracts HTTP statuses defensively from CLI error text', () => {
    expect(extractHttpStatus('ERROR running api request rest: status code 403 Forbidden')).toBe(403);
    expect(extractHttpStatus('ERROR running api request rest: (404) Not Found')).toBe(404);
    expect(extractHttpStatus('ERROR: 500 Server Error')).toBe(500);
    expect(extractHttpStatus('network failure')).toBeNull();
  });

  it('retries a transient family failure once and records that it succeeded', async () => {
    const path = `${base}/data-spaces?limit=100`;
    const cli = fakeCli({
      [path]: [new CliError('COMMAND_FAILED', 'ERROR: 500 Server Error'), dataSpacesJson],
    });

    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    expect(inventory.dataSpaces).toHaveLength(2);
    expect(pathCalls(cli, path)).toBe(2);
    expect(inventory.capabilities.find((entry) => entry.family === 'data-spaces')?.status).toBe('available');
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'data-spaces', code: 'RETRY_SUCCEEDED', severity: 'info' }),
    ]));
  });

  it('does not retry forbidden or unsupported families', async () => {
    for (const [path, error] of [
      [`${base}/data-spaces?limit=100`, new CliError('COMMAND_FAILED', forbiddenRestOutput)],
      [`${base}/data-streams?limit=10`, new CliError('COMMAND_FAILED', unsupportedRestOutput)],
    ] as const) {
      const cli = fakeCli({ [path]: error });
      const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
      expect(pathCalls(cli, path)).toBe(1);
      expect(inventory.warnings.some((warning) => warning.code === 'RETRY_LIMIT' || warning.code === 'RETRY_SUCCEEDED')).toBe(false);
    }
  });

  it('stops after two attempts and warns when a transient failure persists', async () => {
    const path = `${base}/data-spaces?limit=100`;
    const cli = fakeCli({ [path]: new CliError('COMMAND_FAILED', 'ERROR: 503 Service Unavailable') });

    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    expect(pathCalls(cli, path)).toBe(2);
    expect(inventory.capabilities.find((entry) => entry.family === 'data-spaces')?.status).toBe('error');
    expect(inventory.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'data-spaces', code: 'RETRY_LIMIT', severity: 'warning' }),
    ]));
  });

  it('does not retry malformed responses that cannot be transient', async () => {
    const path = `${base}/data-spaces?limit=100`;
    const cli = fakeCli({ [path]: malformedApiJson });

    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    expect(pathCalls(cli, path)).toBe(1);
    expect(inventory.capabilities.find((entry) => entry.family === 'data-spaces')?.status).toBe('error');
  });
});

describe('measured page sizes: request-count table (Phase A6.1)', () => {
  const FAMILIES = [
    { family: 'data-spaces', pageSize: DATA_SPACE_PAGE_SIZE },
    { family: 'dlos', pageSize: DLO_PAGE_SIZE },
    { family: 'data-streams', pageSize: DATA_STREAM_PAGE_SIZE },
  ] as const;

  function syntheticCli(total: number, withTotal: boolean): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 1);
        const records = Array.from(
          { length: Math.max(0, Math.min(limit, total - offset)) },
          (_, index) => ({ apiName: `Row_${offset + index}` }),
        );
        const hasMore = offset + records.length < total;
        return JSON.stringify({
          records,
          ...(withTotal ? { totalSize: total } : {}),
          ...(hasMore
            ? { nextPageUrl: `/services/data/v65.0${url.pathname.replace(/^\/services\/data\/v[\d.]+/, '')}?limit=${limit}&offset=${offset + records.length}` }
            : {}),
        });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000, 10000])('token families: %i rows uses ceil(N/pageSize) requests', async (total) => {
    for (const { family, pageSize } of FAMILIES) {
      const cli = syntheticCli(total, true);
      const fetched = await fetchCollection(cli, org.alias, buildFamilyPath(family, '65.0'), family, 5);
      const apiNames = fetched.entries.map((entry) => (entry as { apiName: string }).apiName);
      expect(apiNames, family).toHaveLength(total);
      expect(new Set(apiNames).size, family).toBe(total);
      expect(cli.calls, family).toHaveLength(Math.max(1, Math.ceil(total / pageSize)));
      expect(fetched.warnings, family).toEqual([]);
    }
  });

  it.each([0, 10, 50, 100, 500, 1000, 10000])('DMOs: %i rows uses floor(N/25)+1 requests (no total, short page ends)', async (total) => {
    const cli = syntheticCli(total, false);
    // DMOs expose no total, so the scaled cap cannot apply; the default
    // 1,000-page floor already covers 401 pages at limit=25.
    const fetched = await fetchCollection(cli, org.alias, buildFamilyPath('dmos', '65.0'), 'dmos', 1000, DMO_PAGE_SIZE);
    const apiNames = fetched.entries.map((entry) => (entry as { apiName: string }).apiName);
    expect(apiNames).toHaveLength(total);
    expect(new Set(apiNames).size).toBe(total);
    expect(cli.calls).toHaveLength(Math.floor(total / DMO_PAGE_SIZE) + 1);
    expect(fetched.warnings).toEqual([]);
  });

  it.each([0, 10, 50, 100, 500, 1000, 10000])('relationships: %i rows uses ceil(N/200) requests', async (total) => {
    const cli = syntheticCli(total, true);
    const path = buildDmoRelationshipsPath('Account_DMO__dlm', '65.0', 'default');
    const fetched = await fetchCollection(cli, org.alias, path, 'relationships', 5, RELATIONSHIP_REQUEST_PAGE_SIZE, true);
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(Math.max(1, Math.ceil(total / RELATIONSHIP_REQUEST_PAGE_SIZE)));
    expect(fetched.warnings).toEqual([]);
  });

  function syntheticSegmentCli(rowsBySpace: Record<string, number>): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const space = url.searchParams.get('dataspace') ?? 'default';
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? SEGMENT_PAGE_SIZE);
        const total = rowsBySpace[space] ?? 0;
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, total - offset)) },
          (_, index) => ({ apiName: `Segment_${space}_${offset + index}`, dataSpace: space }),
        );
        return JSON.stringify({ segments: records, totalSize: total, batchSize, offset });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000, 10000])('segments: %i rows in one space uses max(1, ceil(N/50)) requests', async (total) => {
    const cli = syntheticSegmentCli({ default: total });
    const fetched = await fetchCollection(
      cli, org.alias, buildSegmentPath('65.0', 'default'), 'segments', 1000, SEGMENT_PAGE_SIZE,
    );
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(Math.max(1, Math.ceil(total / SEGMENT_PAGE_SIZE)));
    expect(fetched.warnings).toEqual([]);
  });

  function syntheticOffsetCli(total: number, envelopeKey: string): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? 50);
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, total - offset)) },
          (_, index) => ({ id: `row-${offset + index}`, name: `Row ${offset + index}` }),
        );
        return JSON.stringify({ [envelopeKey]: records, batchSize, offset });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000, 10000])('activations/targets: %i rows uses floor(N/50)+1 requests (no total)', async (total) => {
    const activations = syntheticOffsetCli(total, 'activations');
    const fetchedActivations = await fetchCollection(
      activations, org.alias, buildActivationPath('65.0', null), 'activations', 1000, 50,
    );
    expect(fetchedActivations.entries).toHaveLength(total);
    expect(activations.calls).toHaveLength(Math.floor(total / 50) + 1);

    const targets = syntheticOffsetCli(total, 'activationTargets');
    const fetchedTargets = await fetchCollection(
      targets, org.alias, buildActivationTargetPath('65.0'), 'activation-targets', 1000, 50,
    );
    expect(fetchedTargets.entries).toHaveLength(total);
    expect(targets.calls).toHaveLength(Math.floor(total / 50) + 1);
  });

  it('segments: OUTPUT_LIMIT above 10 rows steps the ladder down, retries the same offset, and loses no rows', async () => {
    const total = 38;
    const calls: string[] = [];
    const cli: RestClient = {
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? SEGMENT_PAGE_SIZE);
        if (batchSize > 10) {
          throw new CliError('COMMAND_FAILED', 'Salesforce CLI output exceeded the safe size limit');
        }
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, total - offset)) },
          (_, index) => ({ apiName: `Segment_L${offset + index}`, dataSpace: 'default' }),
        );
        return JSON.stringify({ segments: records, totalSize: total, batchSize, offset });
      },
    };

    const fetched = await fetchCollection(
      cli, org.alias, buildSegmentPath('65.0', 'default'), 'segments', 1000, SEGMENT_PAGE_SIZE,
    );
    expect(fetched.entries).toHaveLength(total);
    expect(new Set(fetched.entries.map((entry) => (entry as { apiName: string }).apiName)).size).toBe(total);
    // Exactly one reduction notice for the whole family.
    expect(fetched.warnings).toEqual([
      'Page size was reduced after a response was too large or timed out; loading continues with smaller pages.',
    ]);
    // 50 and 25 overflowed at offset 0; 10 succeeded there and beyond.
    const sizes = calls.map((path) => new URL(path, 'https://dcat.local').searchParams.get('batchSize'));
    const offsets = calls.map((path) => new URL(path, 'https://dcat.local').searchParams.get('offset'));
    expect(sizes.slice(0, 3)).toEqual(['50', '25', '10']);
    expect(offsets.slice(0, 3)).toEqual(['0', '0', '0']);
  });

  it('segments: reports 38 but returns 37 rows across pages (count-gap scenario)', async () => {
    const cli: RestClient = {
      restGet: async (_alias, path) => {
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? SEGMENT_PAGE_SIZE);
        // 37 records exist; the envelope reports 38.
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, 37 - offset)) },
          (_, index) => ({ apiName: `Seg_G${offset + index}`, dataSpace: 'default' }),
        );
        return JSON.stringify({ segments: records, totalSize: 38, batchSize, offset });
      },
    };
    const fetched = await fetchCollection(
      cli, org.alias, buildSegmentPath('65.0', 'default'), 'segments', 1000, SEGMENT_PAGE_SIZE,
    );
    expect(fetched.entries).toHaveLength(37);
  });

  it('segments: a three-space org walks every space exactly once', async () => {
    const cli = syntheticSegmentCli({ default: 10, sales_space: 60, support_space: 5 });
    const merged: unknown[] = [];
    for (const space of ['default', 'sales_space', 'support_space']) {
      const fetched = await fetchCollection(
        cli, org.alias, buildSegmentPath('65.0', space), 'segments', 1000, SEGMENT_PAGE_SIZE,
      );
      merged.push(...fetched.entries);
    }
    expect(merged).toHaveLength(75);
    // 10 -> 1 page, 60 -> 2 pages, 5 -> 1 page.
    expect(cli.calls).toHaveLength(4);
  });

  it('segments: a two-space org walks each space once and merges every row', async () => {
    const cli = syntheticSegmentCli({ default: 30, sales_space: 70 });
    const merged: unknown[] = [];
    for (const space of ['default', 'sales_space']) {
      const fetched = await fetchCollection(
        cli, org.alias, buildSegmentPath('65.0', space), 'segments', 1000, SEGMENT_PAGE_SIZE,
      );
      merged.push(...fetched.entries);
    }
    expect(merged).toHaveLength(100);
    // 30 rows fit one page; 70 rows need two. No chain is replayed.
    expect(cli.calls).toHaveLength(3);
  });

  function syntheticActionCli(total: number, serverPageSize: number | null): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const take = serverPageSize === null ? total : Math.min(serverPageSize, Math.max(0, total - offset));
        const rows = Array.from(
          { length: Math.max(0, take) },
          (_, index) => ({ developerName: `Action_${offset + index}`, dataActionStatus: 'Active' }),
        );
        const hasMore = serverPageSize !== null && offset + rows.length < total;
        return JSON.stringify({
          dataActions: rows,
          currentPageUrl: path,
          ...(hasMore
            ? { nextPageUrl: `/services/data/v65.0/ssot/data-actions?offset=${offset + rows.length}` }
            : {}),
        });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000])('data actions (non-paging server): %i rows uses exactly 1 request', async (total) => {
    const cli = syntheticActionCli(total, null);
    const fetched = await fetchCollection(cli, org.alias, buildDataActionPath('65.0', null), 'data-actions', 1000);
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(1);
    expect(fetched.warnings).toEqual([]);
  });

  it.each([0, 10, 50, 100, 500, 1000])('data actions (server paging at 20): %i rows uses ceil(N/20) requests', async (total) => {
    const cli = syntheticActionCli(total, 20);
    const fetched = await fetchCollection(cli, org.alias, buildDataActionPath('65.0', null), 'data-actions', 1000);
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(Math.max(1, Math.ceil(total / 20)));
  });

  it('data actions: an empty first response carrying nextPageUrl stops after one request', async () => {
    const calls: string[] = [];
    const cli: RestClient = {
      restGet: async (_alias, path) => {
        calls.push(path);
        return JSON.stringify({
          dataActions: [],
          nextPageUrl: '/services/data/v65.0/ssot/data-actions?offset=20',
        });
      },
    };
    const fetched = await fetchCollection(cli, org.alias, buildDataActionPath('65.0', null), 'data-actions', 1000);
    expect(fetched.entries).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(fetched.warnings.some((warning) => warning.startsWith('Salesforce returned an empty page'))).toBe(true);
  });

  it('completes a 10,000-row family past the old 1,000-page cap when the page size shrank', async () => {
    // With limit=1 pages a 10,000-row token family needs 10,000 pages; the
    // scaled cap (ceil(10000/1)+10) must not cut it off at the floor of 5.
    const cli = syntheticCli(500, true);
    const fetched = await fetchCollection(
      cli, org.alias, `${base}/data-lake-objects?limit=1`, 'dlos', 5,
    );
    expect(fetched.entries).toHaveLength(500);
    expect(cli.calls.length).toBeGreaterThan(100);
  });

  it('loads optional families concurrently instead of one family at a time', async () => {
    const inner = fakeCliAtVersion('65.0');
    const optionalMarkers = [
      '/calculated-insights', '/segments', '/activations', '/activation-targets',
      '/identity-resolutions', '/data-graphs', '/data-actions', '/data-action-targets',
    ];
    let inFlight = 0;
    let maxInFlight = 0;
    const optionalCalls: string[] = [];
    const cli: RestClient = {
      restGet: async (alias, path, options) => {
        const optional = optionalMarkers.some((marker) => path.includes(marker));
        if (optional) {
          optionalCalls.push(path);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
        }
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return inner.restGet(alias, path, options);
        } finally {
          if (optional) inFlight -= 1;
        }
      },
    };
    const inventory = await discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });

    // One-family-at-a-time loading could never overlap optional reads.
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(inventory.calculatedInsights).toHaveLength(1);
    expect(inventory.segments).toHaveLength(1);
    expect(inventory.dataActions).toHaveLength(1);
    expect(optionalCalls.filter((path) => path === buildSegmentPath('65.0', 'default'))).toHaveLength(1);
    expect(optionalCalls.filter((path) => path === buildSegmentPath('65.0', 'sales_space'))).toHaveLength(1);
    expect(optionalCalls.filter((path) => path === buildDataActionPath('65.0', 'default'))).toHaveLength(1);
    expect(inventory.warnings).toEqual([]);
  });

  it('starts the next mapping lookup as soon as a lane frees, not at a batch barrier', async () => {
    const names = Array.from({ length: 5 }, (_, index) => `Refill_${index}__dlm`);
    const mappingPaths = names.map((name) => buildMappingPath(name, '65.0', 'default'));
    const overrides: Record<string, string> = {
      [dmoPath]: JSON.stringify({
        records: names.map((apiName) => ({
          apiName, label: apiName, isCustom: true, dataSpace: 'default', fields: [],
        })),
      }),
    };
    for (const path of mappingPaths) overrides[path] = mappingsJson;
    const inner = fakeCliAtVersion('65.0', overrides);
    let release!: (value: string) => void;
    const blocked = new Promise<string>((resolve) => { release = resolve; });
    const started: string[] = [];
    const cli: RestClient = {
      restGet: async (alias, path, options) => {
        if (mappingPaths.includes(path)) started.push(path);
        if (path === mappingPaths[0]) return blocked;
        return inner.restGet(alias, path, options);
      },
    };
    const pending = discoverInventory({ cli, alias: org.alias, org, apiVersionSelection: { mode: 'latest' } });
    // The fourth lookup may only start after the blocked first one finishes
    // under batch-of-three scheduling; lane refill starts it immediately.
    await vi.waitFor(() => expect(started).toContain(mappingPaths[3]));
    release(mappingsJson);
    const inventory = await pending;

    for (const path of mappingPaths) {
      expect(started.filter((candidate) => candidate === path)).toHaveLength(1);
    }
    expect(inventory.mappings).toHaveLength(2);
    expect(inventory.capabilities.find((capability) => capability.family === 'mappings'))
      .toMatchObject({ status: 'available' });
  });
});
