import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  normalizeActivationTargets,
  normalizeActivations,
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
});
