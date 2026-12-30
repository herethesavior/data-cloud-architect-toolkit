import { describe, expect, it } from 'vitest';
import { CliError } from '@dcat/salesforce-cli';
import { buildObjectDetailPath } from './endpoints.ts';
import { asNormalizerInput, classifyLiveFailure, normalizeSingleObject } from './singleObject.ts';

const context = {
  orgId: 'org-1',
  orgAlias: 'demo',
  apiVersion: '68.0',
  endpoint: 'services/data/v68.0/ssot/x',
  retrievedAt: '2026-12-30T00:00:00.000Z',
};

describe('buildObjectDetailPath', () => {
  it('builds a versioned, encoded path for each family', () => {
    expect(buildObjectDetailPath('dmos', 'Individual__dlm', '68.0'))
      .toBe('services/data/v68.0/ssot/data-model-objects/Individual__dlm');
    expect(buildObjectDetailPath('dlos', 'Order__dll', '68.0'))
      .toBe('services/data/v68.0/ssot/data-lake-objects/Order__dll');
    expect(buildObjectDetailPath('data-streams', 'Orders_Stream', '68.0'))
      .toBe('services/data/v68.0/ssot/data-streams/Orders_Stream');
    expect(buildObjectDetailPath('calculated-insights', 'Lifetime_Value__cio', '68.0'))
      .toBe('services/data/v68.0/ssot/calculated-insights/Lifetime_Value__cio');
    expect(buildObjectDetailPath('segments', 'High_Value', '68.0', 'default'))
      .toBe('services/data/v68.0/ssot/segments/High_Value?dataspace=default');
  });

  it('never lets a name or data space add a path segment, query or traversal', () => {
    for (const name of ['../secrets', 'a/b', 'a?x=1', 'a b', '', '%2e%2e', 'a#b', '--target-org']) {
      expect(() => buildObjectDetailPath('dmos', name, '68.0')).toThrow(CliError);
    }
    expect(() => buildObjectDetailPath('dmos', 'Individual__dlm', '68.0', 'a/b')).toThrow(CliError);
    expect(() => buildObjectDetailPath('dmos', 'Individual__dlm', '68.0; rm')).toThrow(CliError);
  });
});

describe('normalizeSingleObject', () => {
  it('reads a DMO returned as the object itself, not the array inside it', () => {
    // The hazard: extractCollection would take `relationships` as the collection.
    const dmo = {
      name: 'Individual__dlm',
      label: 'Individual',
      category: 'Profile',
      fields: [{ name: 'Id__c', label: 'Id', type: 'Text' }, { name: 'Name__c', label: 'Name', type: 'Text' }],
      relationships: [{ name: 'Other__dlm' }],
    };
    const item = normalizeSingleObject('dmo', dmo, context, 'Individual__dlm');
    expect(item?.apiName).toBe('Individual__dlm');
    expect('fields' in (item ?? {}) && (item as { fields: unknown[] }).fields).toHaveLength(2);
  });

  it('reads a DLO and a segment returned as a one-item collection', () => {
    const dlo = normalizeSingleObject('dlo', { dataLakeObjects: [{ name: 'Order__dll', label: 'Order', fields: [] }] }, context, 'Order__dll');
    expect(dlo?.apiName).toBe('Order__dll');
    const segment = normalizeSingleObject('segment', { segments: [{ apiName: 'High_Value', displayName: 'High value' }] }, context, 'high_value');
    expect(segment?.apiName).toBe('High_Value');
  });

  it('reads a stream and an insight returned as the object itself', () => {
    expect(normalizeSingleObject('stream', { name: 'Orders_Stream', label: 'Orders' }, context, 'Orders_Stream')?.apiName)
      .toBe('Orders_Stream');
    expect(normalizeSingleObject('insight', { apiName: 'Lifetime_Value__cio', displayName: 'LTV', expression: 'SELECT 1' }, context, 'Lifetime_Value__cio')?.apiName)
      .toBe('Lifetime_Value__cio');
  });

  it('never passes off a different object as the one asked for', () => {
    expect(normalizeSingleObject('dmo', { name: 'Other__dlm', fields: [] }, context, 'Individual__dlm')).toBeNull();
    expect(normalizeSingleObject('dlo', { dataLakeObjects: [] }, context, 'Order__dll')).toBeNull();
  });

  it('only wraps a record that names itself', () => {
    expect(asNormalizerInput({ name: 'A' })).toEqual([{ name: 'A' }]);
    const wrapper = { segments: [{ apiName: 'A' }] };
    expect(asNormalizerInput(wrapper)).toBe(wrapper);
    expect(asNormalizerInput([1])).toEqual([1]);
  });
});

describe('classifyLiveFailure', () => {
  it('reports a missing named object as not-found', () => {
    expect(classifyLiveFailure(new CliError('COMMAND_FAILED', 'NOT_FOUND: The requested resource does not exist')).status)
      .toBe('not-found');
    expect(classifyLiveFailure(new CliError('COMMAND_FAILED', 'HTTP status code: 404 Not Found')).status).toBe('not-found');
  });

  it('reports access and feature answers as org answers, not failures', () => {
    expect(classifyLiveFailure(new CliError('COMMAND_FAILED', 'HTTP status code: 403 INSUFFICIENT_ACCESS')).status).toBe('forbidden');
    expect(classifyLiveFailure(new CliError('COMMAND_FAILED', 'FUNCTIONALITY_NOT_ENABLED: Data Cloud is not enabled')).status)
      .toBe('unsupported');
  });

  it('leaves real failures as errors', () => {
    expect(classifyLiveFailure(new CliError('COMMAND_FAILED', 'HTTP status code: 500 Internal Server Error')).status).toBe('error');
  });
});
