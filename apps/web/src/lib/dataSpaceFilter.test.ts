// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';
import {
  buildDataActionTargetSpaceMap,
  canonicalDataSpace,
  dataActionTargetDataSpaces,
  dataSpaceOptions,
  dataSpaceStorageKey,
  loadDataSpacePreference,
  mappingDataSpace,
  matchesDataSpace,
  saveDataSpacePreference,
  spaceByObjectApiName,
} from './dataSpaceFilter.ts';

afterEach(() => {
  localStorage.clear();
});

describe('data space preference storage', () => {
  it('round-trips per workspace and keeps workspaces apart', () => {
    saveDataSpacePreference('live:prod-org:001', 'sales_space');
    saveDataSpacePreference('demo:demo-uat', 'default');
    expect(loadDataSpacePreference('live:prod-org:001')).toBe('sales_space');
    expect(loadDataSpacePreference('demo:demo-uat')).toBe('default');
    expect(loadDataSpacePreference('live:other-org:002')).toBeNull();
    expect(loadDataSpacePreference(null)).toBeNull();
    expect(dataSpaceStorageKey('demo:demo-uat')).toBe('dcat.dataSpace.v1.demo:demo-uat');
  });

  it('treats blank and the all sentinel as no choice', () => {
    saveDataSpacePreference('demo:demo-uat', 'sales_space');
    saveDataSpacePreference('demo:demo-uat', 'all');
    expect(loadDataSpacePreference('demo:demo-uat')).toBeNull();
    localStorage.setItem(dataSpaceStorageKey('demo:demo-uat'), '   ');
    expect(loadDataSpacePreference('demo:demo-uat')).toBeNull();
    saveDataSpacePreference('demo:demo-uat', ' sales_space ');
    expect(loadDataSpacePreference('demo:demo-uat')).toBe('sales_space');
    saveDataSpacePreference('demo:demo-uat', null);
    expect(localStorage.getItem(dataSpaceStorageKey('demo:demo-uat'))).toBeNull();
  });
});

describe('dataSpaceOptions and canonicalDataSpace', () => {
  it('unions org spaces with item spaces, de-duplicated case-insensitively', () => {
    const options = dataSpaceOptions(demoInventory, ['SALES_SPACE', 'extra_space', null, 'DEFAULT']);
    expect(options).toEqual(['default', 'extra_space', 'sales_space']);
  });

  it('falls back to item spaces when the org list is missing', () => {
    expect(dataSpaceOptions(undefined, ['b_space', 'A_Space', 'a_space'])).toEqual(['A_Space', 'b_space']);
    expect(dataSpaceOptions({ dataSpaces: [] } as Pick<InventorySnapshot, 'dataSpaces'>)).toEqual([]);
  });

  it('resolves a stored choice to the canonical option casing', () => {
    const options = dataSpaceOptions(demoInventory);
    expect(canonicalDataSpace(options, 'SALES_SPACE')).toBe('sales_space');
    expect(canonicalDataSpace(options, 'missing_space')).toBeNull();
    expect(canonicalDataSpace(options, null)).toBeNull();
    expect(canonicalDataSpace(options, '  ')).toBeNull();
  });
});

describe('matchesDataSpace', () => {
  it('is strict when a space is active and open when none is', () => {
    expect(matchesDataSpace('sales_space', null)).toBe(true);
    expect(matchesDataSpace(null, null)).toBe(true);
    expect(matchesDataSpace('SALES_SPACE', 'sales_space')).toBe(true);
    expect(matchesDataSpace('default', 'sales_space')).toBe(false);
    expect(matchesDataSpace(null, 'sales_space')).toBe(false);
    expect(matchesDataSpace('—', 'sales_space')).toBe(false);
  });
});

describe('mapping data space derivation', () => {
  it('prefers the target DMO space, then falls back to the source DLO', () => {
    const dmoSpaces = spaceByObjectApiName([
      { apiName: 'Account_DMO__dlm', dataSpace: 'sales_space' },
      { apiName: 'Order_DMO__dlm', dataSpace: null },
    ]);
    const dloSpaces = spaceByObjectApiName([
      { apiName: 'Account__dll', dataSpace: 'default' },
      { apiName: 'Order__dll', dataSpace: 'sales_space' },
    ]);
    expect(mappingDataSpace({ sourceObject: 'Account__dll', targetObject: 'account_dmo__dlm' }, dmoSpaces, dloSpaces))
      .toBe('sales_space');
    expect(mappingDataSpace({ sourceObject: 'Order__dll', targetObject: 'Order_DMO__dlm' }, dmoSpaces, dloSpaces))
      .toBe('sales_space');
    expect(mappingDataSpace({ sourceObject: 'Missing__dll', targetObject: 'Missing_DMO__dlm' }, dmoSpaces, dloSpaces))
      .toBeNull();
  });

  it('derives demo mapping spaces for both demo spaces', () => {
    const dmoSpaces = spaceByObjectApiName(demoInventory.dmos);
    const dloSpaces = spaceByObjectApiName(demoInventory.dlos);
    const derived = demoInventory.mappings.map((mapping) => mappingDataSpace(mapping, dmoSpaces, dloSpaces));
    expect(derived.filter(Boolean).length).toBe(demoInventory.mappings.length);
    expect(new Set(derived)).toEqual(new Set(['default', 'sales_space']));
  });
});

describe('data action target space derivation', () => {
  it('collects the distinct spaces of actions naming each target', () => {
    const spaces = buildDataActionTargetSpaceMap(demoInventory);
    const referenced = demoInventory.dataActions.flatMap((action) => action.targetNames);
    for (const name of referenced) {
      expect(spaces.get(name.trim().toLowerCase())?.length).toBeGreaterThan(0);
    }
    const [firstTarget] = demoInventory.dataActionTargets;
    expect(dataActionTargetDataSpaces(demoInventory, firstTarget!))
      .toEqual(spaces.get(firstTarget!.apiName.trim().toLowerCase()) ?? []);
    expect(dataActionTargetDataSpaces(demoInventory, { apiName: 'Unreferenced_Target__drt' })).toEqual([]);
  });
});
