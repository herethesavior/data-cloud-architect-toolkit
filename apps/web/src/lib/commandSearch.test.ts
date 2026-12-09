import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  COMMAND_RESULT_LIMIT,
  buildCommandResults,
  filterCommandResults,
} from './commandSearch.ts';

const results = buildCommandResults(demoInventory);

describe('global command search', () => {
  it('indexes every searchable family from the active inventory only', () => {
    expect(results).toHaveLength(
      demoInventory.dataSpaces.length
      + demoInventory.dlos.length
      + demoInventory.dmos.length
      + demoInventory.dataStreams.length
      + demoInventory.mappings.length
      + demoInventory.dataTransforms.length
      + demoInventory.calculatedInsights.length
      + demoInventory.segments.length
      + demoInventory.activations.length
      + demoInventory.activationTargets.length
      + demoInventory.identityResolutions.length
      + demoInventory.dataGraphs.length
      + demoInventory.dataActions.length
      + demoInventory.dataActionTargets.length,
    );
    expect([...new Set(results.map((result) => result.kind))]).toEqual([
      'data-space',
      'dlo',
      'dmo',
      'stream',
      'mapping',
      'transform',
      'insight',
      'segment',
      'activation',
      'activation-target',
      'identity-resolution',
      'data-graph',
      'data-action',
      'data-action-target',
    ]);

    const account = results.find((result) => result.apiName === 'Account_DLO__dll');
    expect(account).toMatchObject({
      kind: 'dlo',
      typeLabel: 'DLO',
      label: 'Account DLO',
      dataSpace: 'default',
      icon: 'database',
    });
  });

  it('filters by label, API name, type, and data space', () => {
    expect(filterCommandResults(results, 'normalize').map((result) => result.label)).toEqual(['Normalize Contacts']);

    const apiMatches = filterCommandResults(results, 'account_dlo__dll');
    expect(apiMatches.map((result) => result.id)).toContain('dlo:Account_DLO__dll');
    expect(apiMatches.every((result) =>
      `${result.label} ${result.apiName} ${result.searchText ?? ''}`.toLowerCase().includes('account_dlo__dll'))).toBe(true);

    expect(filterCommandResults(results, 'data stream').map((result) => result.id)).toContain('stream:Accounts_Stream');
    expect(filterCommandResults(results, 'Demo Salesforce Org').map((result) => result.id)).toContain('stream:Accounts_Stream');
    const spaceMatches = filterCommandResults(results, 'sales_space');
    expect(spaceMatches.map((result) => result.id)).toContain('space:sales_space');
    expect(spaceMatches.some((result) => result.dataSpace === 'sales_space')).toBe(true);
    expect(filterCommandResults(results, 'not-in-this-inventory')).toEqual([]);
  });

  it('caps result lists', () => {
    expect(filterCommandResults([...results, ...results], '')).toHaveLength(COMMAND_RESULT_LIMIT);
  });
});
