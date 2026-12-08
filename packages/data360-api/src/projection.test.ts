import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import { normalizeCalculatedInsights, type NormalizeContext } from './normalize.ts';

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
});
