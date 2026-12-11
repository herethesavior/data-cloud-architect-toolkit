import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  COMMAND_RESULT_LIMIT,
  buildCommandResults,
  filterCommandResults,
} from './commandSearch.ts';

const results = buildCommandResults(demoInventory);

describe('global command search', () => {
  it('keeps unnamed duplicate-endpoint mappings distinct', () => {
    const inventory = structuredClone(demoInventory);
    const base = inventory.mappings[0]!;
    inventory.mappings = [
      { ...base, apiName: null, fieldMappings: [{ sourceField: 'Id', targetField: 'Id', transformation: null }] },
      { ...base, apiName: null, fieldMappings: [{ sourceField: 'Name', targetField: 'Name', transformation: null }] },
    ] as never;
    const mappingResults = buildCommandResults(inventory).filter((result) => result.kind === 'mapping');
    expect(mappingResults).toHaveLength(2);
    expect(new Set(mappingResults.map((result) => result.id)).size).toBe(2);
  });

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

    expect(filterCommandResults(results, 'data stream').map((result) => result.id)).toContain('stream:Accounts_Stream|Salesforce CRM|Account_DLO__dll');
    expect(filterCommandResults(results, 'Demo Salesforce Org').map((result) => result.id)).toContain('stream:Accounts_Stream|Salesforce CRM|Account_DLO__dll');
    const spaceMatches = filterCommandResults(results, 'sales_space');
    expect(spaceMatches.map((result) => result.id)).toContain('space:sales_space');
    expect(spaceMatches.some((result) => result.dataSpace === 'sales_space')).toBe(true);
    expect(filterCommandResults(results, 'not-in-this-inventory')).toEqual([]);
  });

  it('gives duplicate-name streams distinct result ids from their row keys', () => {
    const first = demoInventory.dataStreams[0]!;
    const second = {
      ...first,
      sourceConnector: 'S3',
      targetDlo: 'Order_DLO__dll',
    };
    const inventory = { ...demoInventory, dataStreams: [first, second] };
    const streamResults = buildCommandResults(inventory).filter((result) => result.kind === 'stream');

    expect(streamResults).toHaveLength(2);
    expect(new Set(streamResults.map((result) => result.id)).size).toBe(2);
  });

  it('ranks exact API-name matches first so they survive the result cap', () => {
    // Twenty-one DLOs match "acct" and precede DMOs in build order; an exact
    // DMO named "Acct" must still surface (first) instead of being capped out.
    const inventory = structuredClone(demoInventory);
    inventory.dlos = Array.from({ length: 21 }, (_, index) => ({
      ...structuredClone(demoInventory.dlos[0]!),
      apiName: `Acct_DLO_${index}__dll`,
      label: `Acct DLO ${index}`,
    }));
    inventory.dmos = [{
      ...structuredClone(demoInventory.dmos[0]!),
      apiName: 'Acct',
      label: 'Acct',
    }];

    const ranked = filterCommandResults(buildCommandResults(inventory), 'acct');
    expect(ranked[0]).toMatchObject({ kind: 'dmo', apiName: 'Acct' });
    expect(ranked).toHaveLength(COMMAND_RESULT_LIMIT);
  });

  it('caps result lists', () => {
    expect(filterCommandResults([...results, ...results], '')).toHaveLength(COMMAND_RESULT_LIMIT);
  });
});
