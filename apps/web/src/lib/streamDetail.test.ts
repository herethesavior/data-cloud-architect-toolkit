import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  findStreamForFocus,
  streamDataSpace,
  streamDateText,
  streamRowKey,
  streamSearchValues,
  streamTargetKnown,
  streamValue,
} from './streamDetail.ts';

const accounts = demoInventory.dataStreams[0]!;

describe('stream detail helpers', () => {
  it('derives data space only from a target DLO present in the snapshot', () => {
    expect(streamDataSpace(demoInventory, accounts)).toBe(demoInventory.dlos.find((dlo) => dlo.apiName === accounts.targetDlo)?.dataSpace);
    expect(streamTargetKnown(demoInventory, accounts)).toBe(true);

    const orphan = { ...accounts, targetDlo: 'Missing_DLO__dll' };
    expect(streamDataSpace(demoInventory, orphan)).toBeNull();
    expect(streamTargetKnown(demoInventory, orphan)).toBe(false);
    expect(streamDataSpace(demoInventory, { ...accounts, targetDlo: null })).toBeNull();
  });

  it('resolves targets when the stream and DLO casing differs', () => {
    const variant = { ...accounts, targetDlo: accounts.targetDlo?.toUpperCase() ?? null };
    expect(streamTargetKnown(demoInventory, variant)).toBe(true);
    expect(streamDataSpace(demoInventory, variant)).toBe(
      demoInventory.dlos.find((dlo) => dlo.apiName === accounts.targetDlo)?.dataSpace,
    );
  });

  it('shows invalid and missing dates without inventing a timestamp', () => {
    expect(streamDateText(null)).toBe('Not provided');
    expect(streamDateText('not-a-date')).toBe('not-a-date');
    expect(streamDateText('2026-11-18T00:00:00.000Z')).toMatch(/\d/);
  });

  it('keeps blank values out of search and distinguishes colliding API names', () => {
    expect(streamSearchValues(demoInventory, accounts)).toContain('Accounts Stream');
    expect(streamSearchValues(demoInventory, accounts)).toContain('Salesforce CRM');
    expect(streamSearchValues(demoInventory, accounts)).toContain('Demo Salesforce Org');
    expect(streamSearchValues(demoInventory, { ...accounts, label: null })).not.toContain('');

    expect(streamValue('', 'fallback')).toBe('fallback');
    expect(streamRowKey(accounts)).toBe('Accounts_Stream|Salesforce CRM|Account_DLO__dll');
    expect(streamRowKey({ ...accounts, targetDlo: 'Other_DLO__dll' })).not.toBe(streamRowKey(accounts));
  });

  it('uses a caller-resolved data space in search values when one is supplied', () => {
    const dloSpace = demoInventory.dlos.find((dlo) => dlo.apiName === accounts.targetDlo)?.dataSpace;
    expect(streamSearchValues(demoInventory, accounts)).toContain(dloSpace);
    expect(streamSearchValues(demoInventory, accounts, 'resolved_space')).toContain('resolved_space');
    expect(streamSearchValues(demoInventory, accounts, 'resolved_space')).not.toContain(dloSpace);
    expect(streamSearchValues(demoInventory, accounts, null)).not.toContain(dloSpace);
  });

  it('resolves duplicate stream names by focus-key segments without falling back to the wrong stream', () => {
    const other = { ...accounts, label: 'Other Stream', targetDlo: 'Order_Home__dll' };
    const streams = [accounts, other];

    expect(findStreamForFocus(streams, 'Accounts_Stream')).toBe(accounts);
    expect(findStreamForFocus(streams, 'Accounts_Stream||Order_Home__dll')).toBe(other);
    expect(findStreamForFocus(streams, 'Accounts_Stream|Salesforce CRM|')).toBe(accounts);
    expect(findStreamForFocus(streams, 'Accounts_Stream||Missing_DLO__dll')).toBeNull();
    expect(findStreamForFocus(streams, 'Accounts_Stream|Nope|')).toBeNull();
    expect(findStreamForFocus(streams, 'Accounts_Stream||')).toBe(accounts);
  });
});
