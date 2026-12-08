import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  normalizeActivationTargets,
  normalizeActivations,
  normalizeDataGraphs,
  normalizeIdentityResolutions,
  normalizeCalculatedInsights,
  normalizeSegments,
  type NormalizeContext,
} from './normalize.ts';

/**
 * Allowlist projection guard, one test per family: feed a raw row carrying
 * sentinel values in every forbidden field, then prove no sentinel survives
 * into the normalized rows or the demo snapshot. Normalizers must project an
 * allowlist field by field; copying a whole row (or keeping `raw`) fails here.
 */
const context: NormalizeContext = {
  orgId: 'test-org-id',
  orgAlias: 'test-org',
  apiVersion: '65.0',
  endpoint: 'services/data/v65.0/ssot/calculated-insights',
  retrievedAt: '2026-11-17T12:00:00.000Z',
};

describe('normalizer allowlist projection', () => {
  it('calculated-insights: never stores the SQL expression or creator identity', () => {
    const raw = {
      collection: {
        items: [{
          apiName: 'Sentinel_Insight',
          displayName: 'Sentinel Insight',
          dataSpace: 'default',
          definitionStatus: 'Active',
          calculatedInsightStatus: 'Active',
          expression: 'SENTINEL_EXPRESSION',
          includeCriteria: 'SENTINEL_CRITERIA',
          createdBy: { id: 'SENTINEL_USER' },
          lastModifiedBy: 'SENTINEL_MODIFIER',
          dimensions: [{ dataSource: { sourceApiName: 'Account_DMO__dlm' } }],
        }],
        total: 1,
      },
    };

    const normalized = normalizeCalculatedInsights(raw, context);

    expect(normalized.items).toHaveLength(1);
    expect(normalized.items[0]).toMatchObject({ apiName: 'Sentinel_Insight', sources: ['Account_DMO__dlm'] });
    expect(JSON.stringify(normalized)).not.toContain('SENTINEL');
    expect(JSON.stringify(demoInventory)).not.toContain('SENTINEL');
  });

  it('segments: never stores criteria, parameters, counts, or creator identities', () => {
    const raw = {
      segments: [{
        apiName: 'Sentinel_Segment',
        displayName: 'Sentinel Segment',
        description: 'Demo segment',
        dataSpace: 'default',
        segmentOnApiName: 'Account_DMO__dlm',
        segmentStatus: 'Active',
        segmentType: 'Calculated',
        publishStatus: 'Published',
        publishInterval: 'DAILY',
        lookbackPeriod: '90 days',
        lastPublishedEndDateTime: '2026-11-17T02:00:00.000Z',
        segmentMembershipTable: 'Sentinel_Segment__dll',
        marketSegmentId: 'ms-001',
        includeCriteria: 'SENTINEL_CRITERIA',
        parameters: { token: 'SENTINEL_PARAM' },
        createdBy: { id: 'SENTINEL_USER' },
        lastModifiedBy: 'SENTINEL_MODIFIER',
        lastSegmentMemberCount: 987654,
      }],
      totalSize: 1,
    };

    const normalized = normalizeSegments(raw, context);

    expect(normalized.items).toHaveLength(1);
    expect(normalized.items[0]).toMatchObject({
      apiName: 'Sentinel_Segment',
      segmentOnApiName: 'Account_DMO__dlm',
      dataSpace: 'default',
      segmentMembershipTable: 'Sentinel_Segment__dll',
    });
    expect(Object.keys(normalized.items[0]!).sort()).toEqual([
      'apiName', 'dataSpace', 'description', 'displayName', 'lastPublishedEndDateTime',
      'lookbackPeriod', 'marketSegmentId', 'provenance', 'publishInterval', 'publishStatus',
      'segmentMembershipTable', 'segmentOnApiName', 'segmentStatus', 'segmentType',
    ]);
    expect(JSON.stringify(normalized)).not.toContain('SENTINEL');
    expect(JSON.stringify(normalized)).not.toContain('987654');
    expect(JSON.stringify(demoInventory)).not.toContain('SENTINEL');
  });

  it('activations: never stores creator identities or record data', () => {
    const raw = {
      activations: [{
        id: 'act-sentinel',
        name: 'Sentinel Activation',
        developerName: 'Sentinel_Activation',
        status: 'Active',
        dataSpaceName: 'default',
        segmentApiName: 'Sentinel_Segment',
        segmentId: 'seg-001',
        activationTarget: { id: 'target-001', name: 'Sentinel Target' },
        createdBy: { id: 'SENTINEL_USER' },
        lastModifiedBy: 'SENTINEL_MODIFIER',
        data: 'SENTINEL_RECORD_DATA',
      }],
    };

    const normalized = normalizeActivations(raw, context);

    expect(normalized.items).toHaveLength(1);
    expect(normalized.items[0]).toMatchObject({
      developerName: 'Sentinel_Activation',
      segmentApiName: 'Sentinel_Segment',
      activationTargetId: 'target-001',
      activationTargetName: 'Sentinel Target',
    });
    expect(JSON.stringify(normalized)).not.toContain('SENTINEL_USER');
    expect(JSON.stringify(normalized)).not.toContain('SENTINEL_MODIFIER');
    expect(JSON.stringify(normalized)).not.toContain('SENTINEL_RECORD_DATA');
    expect(JSON.stringify(demoInventory)).not.toContain('SENTINEL');
  });

  it('activation-targets: stores no platform endpoint configuration', () => {
    const raw = {
      activationTargets: [{
        id: 'target-sentinel',
        name: 'Sentinel Target',
        platformName: 'Demo Platform',
        platformType: 'Email',
        status: 'Active',
        config: { endpoint: 'https://SENTINEL.invalid/hook', apiKey: 'SENTINEL_KEY' },
        createdBy: 'SENTINEL_USER',
      }],
    };

    const normalized = normalizeActivationTargets(raw, context);

    expect(normalized.items).toHaveLength(1);
    expect(normalized.items[0]).toMatchObject({ name: 'Sentinel Target', platformName: 'Demo Platform' });
    expect('config' in normalized.items[0]!).toBe(false);
    expect(JSON.stringify(normalized)).not.toContain('SENTINEL');
  });

  it('identity-resolutions: never stores profile counts, rates, or filters', () => {
    const raw = {
      identityResolutions: [{
        id: 'ir-sentinel',
        rulesetId: 'rs-sentinel',
        label: 'Sentinel Matching',
        dataSpaceName: 'default',
        objectApiName: 'Account_DLO__dll',
        secondaryDmo: 'Contact_DMO__dlm',
        totalUnifiedProfiles: 987654,
        matchedSourceProfiles: 876543,
        knownUnifiedProfiles: 765432,
        anonymousUnifiedProfiles: 654321,
        consolidationRate: 99,
        sourceProfiles: 'SENTINEL_PROFILES',
        filters: 'SENTINEL_FILTERS',
        matchRules: [{
          label: 'Exact email',
          criteria: [{ entityName: 'Contact_DLO__dll', fieldName: 'Email', matchMethodType: 'Exact', score: 'SENTINEL_SCORE' }],
        }],
        reconciliationRules: [{
          entityName: 'Account_DLO__dll',
          ruleType: 'Merge',
          unifiedDmoName: 'Unified_DMO__dlm',
          fields: [{ name: 'Id' }, 'Name'],
          sources: [{ name: 'Account_DLO__dll' }],
        }],
      }],
    };

    const normalized = normalizeIdentityResolutions(raw, context);

    expect(normalized.items).toHaveLength(1);
    expect(normalized.items[0]).toMatchObject({
      rulesetId: 'rs-sentinel',
      objectApiName: 'Account_DLO__dll',
      matchRules: [{ label: 'Exact email', criteria: [{ entityName: 'Contact_DLO__dll', fieldName: 'Email', matchMethodType: 'Exact' }] }],
      reconciliationRules: [{
        unifiedDmoName: 'Unified_DMO__dlm',
        fieldNames: ['Id', 'Name'],
        sourceNames: ['Account_DLO__dll'],
      }],
    });
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain('SENTINEL');
    expect(serialized).not.toContain('987654');
    expect(serialized).not.toContain('876543');
    expect(JSON.stringify(demoInventory)).not.toContain('SENTINEL');
  });

  it('data-graphs: discards fields, criteria, and extended properties immediately', () => {
    const raw = {
      dataGraphMetadata: [{
        developerName: 'Sentinel_Graph',
        description: 'Sentinel graph',
        dataspaceName: 'default',
        status: 'Active',
        version: 2,
        primaryObjectName: 'Account_DMO__dlm',
        primaryObjectType: 'DataModelObject',
        idDmoName: 'Sentinel_Ids__dll',
        valuesDmoName: 'Sentinel_Values__dll',
        filterCriteria: 'SENTINEL_FILTER',
        recencyCriteria: 'SENTINEL_RECENCY',
        extendedProperties: { note: 'SENTINEL_EXTENDED' },
        dgObject: {
          memberDmoName: 'Account_DMO__dlm',
          relatedObjects: [
            { developerName: 'Contact_DMO__dlm' },
            { objectName: 'Order_DMO__dlm' },
            'Case_DMO__dlm',
            { unrelated: 'SENTINEL_RELATED' },
          ],
          fields: [{ name: 'SENTINEL_FIELD' }],
        },
        idsDmo: { fields: [{ name: 'SENTINEL_ID_FIELD' }] },
        valuesDmo: { fields: [{ name: 'SENTINEL_VALUE_FIELD' }] },
      }],
    };

    const normalized = normalizeDataGraphs(raw, context);

    expect(normalized.items).toHaveLength(1);
    expect(normalized.items[0]).toMatchObject({
      developerName: 'Sentinel_Graph',
      version: '2',
      primaryObjectName: 'Account_DMO__dlm',
      memberDmoName: 'Account_DMO__dlm',
      relatedObjectNames: ['Contact_DMO__dlm', 'Order_DMO__dlm', 'Case_DMO__dlm'],
      idDmoName: 'Sentinel_Ids__dll',
      valuesDmoName: 'Sentinel_Values__dll',
    });
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain('SENTINEL_FILTER');
    expect(serialized).not.toContain('SENTINEL_RECENCY');
    expect(serialized).not.toContain('SENTINEL_EXTENDED');
    expect(serialized).not.toContain('SENTINEL_FIELD');
    expect(serialized).not.toContain('SENTINEL_ID_FIELD');
    expect(serialized).not.toContain('SENTINEL_VALUE_FIELD');
    expect(serialized).not.toContain('SENTINEL_RELATED');
    expect(JSON.stringify(demoInventory)).not.toContain('SENTINEL');
  });
});
