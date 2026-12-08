import { describe, expect, it } from 'vitest';
import { CliError } from '@dcat/salesforce-cli';
import { relayOperationSchema, RESOURCE_FAMILIES } from '@dcat/core';
import {
  buildActivationPath,
  buildActivationTargetPath,
  buildDataActionPath,
  buildDataActionTargetPath,
  buildDataGraphMetadataPath,
  buildIdentityResolutionPath,
  buildConnectorCatalogPath,
  buildConnectorConnectionsPath,
  buildDataTransformPath,
  buildDmoPath,
  buildDmoRelationshipsPath,
  buildExpectedCountPath,
  buildFamilyPath,
  buildMappingPath,
  buildSegmentPath,
  buildTransformDetailPath,
  CALCULATED_INSIGHT_PAGE_LADDER,
  CALCULATED_INSIGHT_PAGE_SIZE,
  DATA_SPACE_PAGE_LADDER,
  DATA_SPACE_PAGE_SIZE,
  DATA_STREAM_PAGE_LADDER,
  DATA_STREAM_PAGE_SIZE,
  ACTIVATION_PAGE_LADDER,
  ACTIVATION_PAGE_SIZE,
  ACTIVATION_TARGET_PAGE_LADDER,
  ACTIVATION_TARGET_PAGE_SIZE,
  DATA_GRAPH_MAX_OUTPUT_BYTES,
  DATA_TRANSFORM_PAGE_LADDER,
  DLO_PAGE_LADDER,
  DLO_PAGE_SIZE,
  DMO_PAGE_LADDER,
  DMO_PAGE_SIZE,
  offsetPageSizeFor,
  pageSizeForPath,
  DATA360_ENDPOINT_REGISTRY,
  RELATIONSHIP_PAGE_LADDER,
  RELATIONSHIP_REQUEST_PAGE_SIZE,
  SEGMENT_PAGE_LADDER,
  SEGMENT_PAGE_SIZE,
  buildTransformRunHistoryPath,
  buildTransformSchedulePath,
  buildTransformSubresourcePath,
  validateTransformId,
} from './endpoints.ts';

const base = 'services/data/v65.0/ssot/data-transforms';

describe('measured page sizes and shrink ladders (Phase A)', () => {
  it('uses the measured sweet-spot sizes', () => {
    expect(DATA_SPACE_PAGE_SIZE).toBe(100);
    expect(DLO_PAGE_SIZE).toBe(20);
    expect(DMO_PAGE_SIZE).toBe(25);
    expect(DATA_STREAM_PAGE_SIZE).toBe(10);
    expect(RELATIONSHIP_REQUEST_PAGE_SIZE).toBe(200);
  });

  it('builds Calculated Insights batchSize paths and count probes', () => {
    expect(buildFamilyPath('calculated-insights', '65.0')).toBe(
      'services/data/v65.0/ssot/calculated-insights?batchSize=50&offset=0',
    );
    expect(buildExpectedCountPath('calculated-insights', '65.0')).toBe(
      'services/data/v65.0/ssot/calculated-insights?batchSize=1&offset=0',
    );
    expect(CALCULATED_INSIGHT_PAGE_LADDER).toEqual([50, 25, 10, 1]);
    expect(CALCULATED_INSIGHT_PAGE_SIZE).toBe(50);
  });

  it('uses the measured deferred-family sizes, ladders, and graph output cap', () => {
    expect(SEGMENT_PAGE_SIZE).toBe(50);
    expect(ACTIVATION_PAGE_SIZE).toBe(50);
    expect(ACTIVATION_TARGET_PAGE_SIZE).toBe(50);
    expect(SEGMENT_PAGE_LADDER).toEqual([50, 25, 10, 5, 1]);
    expect(ACTIVATION_PAGE_LADDER).toEqual([50, 25, 10, 1]);
    expect(ACTIVATION_TARGET_PAGE_LADDER).toEqual([50, 25, 10, 1]);
    expect(DATA_GRAPH_MAX_OUTPUT_BYTES).toBe(8_000_000);
  });

  it('defines the shrink ladders from the plan table', () => {
    expect(DATA_SPACE_PAGE_LADDER).toEqual([100, 25, 5]);
    expect(DLO_PAGE_LADDER).toEqual([20, 10, 5, 2, 1]);
    expect(DMO_PAGE_LADDER).toEqual([25, 10, 5, 1]);
    expect(DATA_STREAM_PAGE_LADDER).toEqual([10, 5, 2, 1]);
    expect(DATA_TRANSFORM_PAGE_LADDER).toEqual([5, 2, 1]);
    expect(RELATIONSHIP_PAGE_LADDER).toEqual([200, 100, 50, 25, 10]);
  });
});

describe('allowlisted transform paths', () => {
  it('builds per-data-space segment offset paths and rejects unsafe input', () => {
    expect(buildFamilyPath('segments', '65.0')).toBe(
      'services/data/v65.0/ssot/segments?batchSize=50&offset=0',
    );
    expect(buildSegmentPath('65.0', 'default')).toBe(
      'services/data/v65.0/ssot/segments?batchSize=50&offset=0&dataspace=default',
    );
    expect(buildSegmentPath('65.0', 'sales_space', 100, 25)).toBe(
      'services/data/v65.0/ssot/segments?batchSize=25&offset=100&dataspace=sales_space',
    );
    expect(buildSegmentPath('65.0')).toBe('services/data/v65.0/ssot/segments?batchSize=50&offset=0');
    expect(() => buildSegmentPath('65.0', 'bad space')).toThrow(CliError);
    expect(() => buildSegmentPath('65.0', 'default', -1)).toThrow(CliError);
    expect(() => buildSegmentPath('65.0', 'default', 0, 0)).toThrow(CliError);
    expect(() => buildSegmentPath('65.0', 'default', 0, 201)).toThrow(CliError);
    expect(() => buildSegmentPath('latest', 'default')).toThrow(CliError);
  });

  it('builds activation list paths only — never the record-data subresource', () => {
    expect(buildFamilyPath('activations', '65.0')).toBe(
      'services/data/v65.0/ssot/activations?batchSize=50&offset=0',
    );
    expect(buildActivationPath('65.0')).toBe('services/data/v65.0/ssot/activations?batchSize=50&offset=0');
    expect(buildActivationPath('65.0', 'sales_space', 50)).toBe(
      'services/data/v65.0/ssot/activations?batchSize=50&offset=50&dataspace=sales_space',
    );
    expect(buildActivationTargetPath('65.0', 50)).toBe(
      'services/data/v65.0/ssot/activation-targets?batchSize=50&offset=50',
    );
    for (const path of [buildActivationPath('65.0'), buildActivationTargetPath('65.0')]) {
      const afterSsot = path.slice(path.indexOf('/ssot/'));
      expect(afterSsot).not.toMatch(/\/(data|members)(\?|$|\/)/);
      expect(afterSsot.startsWith('/ssot/activations/')).toBe(false);
    }
    expect(() => buildActivationPath('65.0', 'bad space')).toThrow(CliError);
    expect(() => buildActivationTargetPath('65.0', -1)).toThrow(CliError);
    expect(() => buildActivationTargetPath('65.0', 0, 201)).toThrow(CliError);
  });

  it('builds identity resolution paths with no paging parameters', () => {
    expect(buildFamilyPath('identity-resolutions', '65.0')).toBe(
      'services/data/v65.0/ssot/identity-resolutions',
    );
    expect(buildIdentityResolutionPath('65.0', 'sales_space')).toBe(
      'services/data/v65.0/ssot/identity-resolutions?dataspace=sales_space',
    );
    expect(() => buildIdentityResolutionPath('65.0', 'bad space')).toThrow(CliError);
    expect(offsetPageSizeFor('identity-resolutions')).toBeNull();
  });

  it('builds per-space data-graph metadata paths and never a data subresource', () => {
    expect(buildFamilyPath('data-graphs', '65.0')).toBe(
      'services/data/v65.0/ssot/data-graphs/metadata',
    );
    expect(buildDataGraphMetadataPath('65.0', 'sales_space')).toBe(
      'services/data/v65.0/ssot/data-graphs/metadata?dataspace=sales_space',
    );
    expect(buildDataGraphMetadataPath('65.0')).toBe(
      'services/data/v65.0/ssot/data-graphs/metadata',
    );
    expect(() => buildDataGraphMetadataPath('65.0', 'bad space')).toThrow(CliError);
  });

  it('builds bare data-action list paths with no paging parameters or single-target path', () => {
    expect(buildFamilyPath('data-actions', '65.0')).toBe('services/data/v65.0/ssot/data-actions');
    expect(buildFamilyPath('data-action-targets', '65.0')).toBe('services/data/v65.0/ssot/data-action-targets');
    expect(buildDataActionPath('65.0', 'sales_space')).toBe(
      'services/data/v65.0/ssot/data-actions?dataspace=sales_space',
    );
    expect(buildDataActionTargetPath('65.0')).toBe('services/data/v65.0/ssot/data-action-targets');
    for (const path of [buildDataActionPath('65.0', 'default'), buildDataActionTargetPath('65.0')]) {
      expect(path).not.toContain('batchSize');
      expect(path).not.toContain('offset=');
      expect(path.slice(path.indexOf('/ssot/'))).not.toMatch(/^\/ssot\/data-action-targets\//);
    }
    expect(offsetPageSizeFor('data-actions')).toBeNull();
    expect(offsetPageSizeFor('data-action-targets')).toBeNull();
    expect(() => buildDataActionPath('65.0', 'bad space')).toThrow(CliError);
  });

  it('builds the three documented GET paths from the registry', () => {
    expect(buildTransformDetailPath('Normalize_Contacts', '65.0')).toBe(`${base}/Normalize_Contacts?filterGroup=Big`);
    expect(buildTransformDetailPath('Normalize_Contacts', '65.0', true)).toBe(`${base}/Normalize_Contacts?filterGroup=Small`);
    expect(buildTransformRunHistoryPath('Normalize_Contacts', '65.0')).toBe(`${base}/Normalize_Contacts/run-history`);
    expect(buildTransformSchedulePath('Normalize_Contacts', '65.0')).toBe(`${base}/Normalize_Contacts/schedule`);
  });

  it('accepts conservative Salesforce ids and api names', () => {
    expect(validateTransformId('Account_Transform')).toBe('Account_Transform');
    expect(validateTransformId('ns__Transform__dtm')).toBe('ns__Transform__dtm');
    expect(validateTransformId('0TfDEMO000000001AAA')).toBe('0TfDEMO000000001AAA');
    expect(validateTransformId('Transform-01.v2~beta')).toBe('Transform-01.v2~beta');
    expect(validateTransformId('a'.repeat(128))).toHaveLength(128);
  });

  it('rejects ids that could escape the allowlisted path', () => {
    for (const id of [
      '',
      ' ',
      '/etc/passwd',
      '../data-transforms',
      'a/../b',
      'a?url=https://evil.example',
      'a#fragment',
      'a&b=c',
      'a%2Fb',
      'a%20b',
      'a\\b',
      'a:b',
      'a'.repeat(129),
    ]) {
      expect(() => validateTransformId(id), id).toThrow(CliError);
    }
  });

  it('encodes the validated id exactly once and never accepts a caller path', () => {
    const id = 'Transform-01.v2~beta';
    const path = buildTransformSubresourcePath(id, 'detail', '65.0');
    expect(path).toBe(`${base}/${encodeURIComponent(id)}`);
    expect(path).not.toMatch(/%2f|%3f|%23/i);
    expect(() => buildTransformDetailPath('/services/data/v65.0/other', '65.0')).toThrow(CliError);
  });

  it('rejects invalid api versions and unknown sections', () => {
    for (const version of ['latest', 'v65.0', '65', '65.0/../../evil', '']) {
      expect(() => buildTransformDetailPath('Account_Transform', version), version).toThrow(CliError);
    }
    expect(() => buildTransformSubresourcePath('Account_Transform', 'delete' as never, '65.0')).toThrow(CliError);
  });

  it('builds bounded offset pages for DMOs and Data Transforms and plain paths for other families', () => {
    expect(buildFamilyPath('dmos', '65.0')).toBe(
      'services/data/v65.0/ssot/data-model-objects?limit=25&offset=0',
    );
    expect(buildDmoPath('65.0', 100)).toBe(
      'services/data/v65.0/ssot/data-model-objects?limit=25&offset=100',
    );
    expect(buildFamilyPath('data-transforms', '65.0')).toBe(
      'services/data/v65.0/ssot/data-transforms?filterGroup=Medium&limit=5&offset=0',
    );
    expect(buildDataTransformPath('65.0', 40)).toBe(
      'services/data/v65.0/ssot/data-transforms?filterGroup=Medium&limit=5&offset=40',
    );
    expect(buildExpectedCountPath('data-transforms', '65.0')).toBe(
      'services/data/v65.0/ssot/data-transforms?filterGroup=Small&limit=1&offset=0',
    );
    expect(buildDataTransformPath('65.0', 40, true)).toBe(
      'services/data/v65.0/ssot/data-transforms?filterGroup=Small&limit=1&offset=40',
    );
    expect(pageSizeForPath('data-transforms', buildDataTransformPath('65.0', 40, true))).toBe(1);
    expect(pageSizeForPath('dmos', buildDmoPath('65.0', 20))).toBe(25);
    expect(buildFamilyPath('dlos', '65.0')).toBe(
      'services/data/v65.0/ssot/data-lake-objects?limit=20',
    );
    expect(buildFamilyPath('data-spaces', '65.0')).toBe(
      'services/data/v65.0/ssot/data-spaces?limit=100',
    );
    expect(buildFamilyPath('data-streams', '65.0')).toBe(
      'services/data/v65.0/ssot/data-streams?limit=10',
    );
    expect(buildExpectedCountPath('data-spaces', '65.0')).toBe(
      'services/data/v65.0/ssot/data-spaces?limit=1',
    );
    expect(buildExpectedCountPath('data-streams', '65.0')).toBe(
      'services/data/v65.0/ssot/data-streams?limit=1',
    );
    expect(buildExpectedCountPath('dlos', '65.0')).toBe(
      'services/data/v65.0/ssot/data-lake-objects?limit=1',
    );
    expect(() => buildDmoPath('65.0', -1)).toThrow(CliError);
    expect(() => buildDataTransformPath('65.0', -1)).toThrow(CliError);
  });

  it('builds the required, encoded DMO filter for mapping lookups', () => {
    expect(buildMappingPath('Account_DMO__dlm', '65.0')).toBe(
      'services/data/v65.0/ssot/data-model-object-mappings?dmoDeveloperName=Account_DMO__dlm',
    );
    expect(buildMappingPath('Customer & Partner__dlm', '65.0', 'sales & service')).toBe(
      'services/data/v65.0/ssot/data-model-object-mappings?dataspace=sales%20%26%20service&dmoDeveloperName=Customer%20%26%20Partner__dlm',
    );
    expect(() => buildMappingPath('  ', '65.0')).toThrow(/DMO developer name is required/);
    expect(() => buildMappingPath('Account_DMO__dlm', 'latest')).toThrow(CliError);
  });

  it('builds allowlisted connector lookup paths without treating the catalog as a family', () => {
    expect(buildConnectorCatalogPath('68.0')).toBe('services/data/v68.0/ssot/connectors');
    expect(buildConnectorConnectionsPath('68.0', 'SalesforceDotCom')).toBe(
      'services/data/v68.0/ssot/connections?connectorType=SalesforceDotCom',
    );
    expect(() => buildConnectorConnectionsPath('68.0', '../connections')).toThrow(CliError);
    expect(() => buildConnectorCatalogPath('latest')).toThrow(CliError);
  });

  it('builds only the allowlisted per-DMO relationship subresource', () => {
    expect(buildDmoRelationshipsPath('Account_DMO__dlm', '68.0', 'default')).toBe(
      'services/data/v68.0/ssot/data-model-objects/Account_DMO__dlm/relationships?dataspace=default&limit=200',
    );
    expect(buildDmoRelationshipsPath('Account_DMO__dlm', '68.0')).toBe(
      'services/data/v68.0/ssot/data-model-objects/Account_DMO__dlm/relationships?limit=200',
    );
  });

  it('rejects relationship path injection, unsafe versions, and oversized pages', () => {
    for (const name of ['', '../dmos', 'a/b', 'a?url=https://evil.example', 'a#fragment', 'a%2Fb', 'a b']) {
      expect(() => buildDmoRelationshipsPath(name, '68.0'), name).toThrow(CliError);
    }
    expect(() => buildDmoRelationshipsPath('Account_DMO__dlm', 'latest')).toThrow(CliError);
    expect(() => buildDmoRelationshipsPath('Account_DMO__dlm', '68.0', 'sales & service')).toThrow(CliError);
    expect(() => buildDmoRelationshipsPath('Account_DMO__dlm', '68.0', 'default', 501)).toThrow(CliError);
  });
});

/**
 * Record-data and write paths are never allowlisted: segment members,
 * activation data, data-graph data, single action-target reads, publish/run
 * actions, and every non-GET verb stay unreachable through the builders and
 * the relay operation schema. Each new family extends the exact registry.
 */
describe('never-call allowlist', () => {
  const EXPECTED_REGISTRY: Record<string, string> = {
    'data-spaces': '/ssot/data-spaces',
    dlos: '/ssot/data-lake-objects',
    dmos: '/ssot/data-model-objects',
    mappings: '/ssot/data-model-object-mappings',
    'data-streams': '/ssot/data-streams',
    'data-transforms': '/ssot/data-transforms',
    'calculated-insights': '/ssot/calculated-insights',
    segments: '/ssot/segments',
    activations: '/ssot/activations',
    'activation-targets': '/ssot/activation-targets',
    'identity-resolutions': '/ssot/identity-resolutions',
    'data-graphs': '/ssot/data-graphs/metadata',
    'data-actions': '/ssot/data-actions',
    'data-action-targets': '/ssot/data-action-targets',
  };

  it('registers exactly the definition-list endpoints, one per family', () => {
    expect(DATA360_ENDPOINT_REGISTRY).toEqual(EXPECTED_REGISTRY);
    expect(Object.keys(DATA360_ENDPOINT_REGISTRY).sort()).toEqual([...RESOURCE_FAMILIES].sort());
    for (const endpoint of Object.values(DATA360_ENDPOINT_REGISTRY)) {
      expect(endpoint).toMatch(/^\/ssot\/[a-z-]+(\/[a-z-]+)?$/);
      expect(endpoint).not.toContain('/members');
      expect(endpoint).not.toContain('/data/');
    }
  });

  it('builds only list paths for every registered family', () => {
    for (const family of RESOURCE_FAMILIES) {
      const path = buildFamilyPath(family, '65.0');
      expect(path.startsWith(`services/data/v65.0${DATA360_ENDPOINT_REGISTRY[family]}`)).toBe(true);
      const afterRegistry = path.slice(`services/data/v65.0${DATA360_ENDPOINT_REGISTRY[family]}`.length);
      expect(afterRegistry).not.toMatch(/^\/.*(members|publish|activate|run|refresh)(\?|$|\/)/);
      expect(afterRegistry.startsWith('/data/')).toBe(false);
    }
  });

  it('relay schema accepts the additive optional-families opt-out and its absence', () => {
    expect(relayOperationSchema.safeParse({
      operation: 'inventory.start',
      alias: 'demo-uat',
      includeOptionalFamilies: false,
    }).success).toBe(true);
    expect(relayOperationSchema.safeParse({
      operation: 'inventory.start',
      alias: 'demo-uat',
    }).success).toBe(true);
  });

  it('relay schema rejects record, write, and unknown operations', () => {
    for (const operation of [
      'segments.members',
      'activations.data',
      'data-actions.run',
      'data-action-targets.get',
      'inventory.write',
      'ssot.query',
    ]) {
      expect(relayOperationSchema.safeParse({ operation, alias: 'demo-uat' }).success, operation).toBe(false);
    }
    expect(relayOperationSchema.safeParse({
      operation: 'inventory.start',
      alias: 'demo-uat',
      families: ['segments/members'],
    }).success).toBe(false);
  });
});
