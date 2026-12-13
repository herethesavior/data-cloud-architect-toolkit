import { describe, expect, it, vi } from 'vitest';
import { CliError } from '@dcat/salesforce-cli';
import { forbiddenRestOutput, versionsJson } from '@dcat/test-fixtures';
import { describeApiVersionResult, resolveApiVersion, selectApiVersions } from './versions.ts';

describe('API version resolution', () => {
  it('normalizes and sorts the versions an org reports', () => {
    expect(selectApiVersions(versionsJson)).toEqual(['65.0', '64.0']);
    expect(selectApiVersions(JSON.stringify([
      { version: 68 },
      { version: '67.0' },
      { version: '68.0' },
      { version: 'not-a-version' },
    ]))).toEqual(['68.0', '67.0']);
  });

  it('propagates a cancelled probe instead of resolving a pinned version', async () => {
    // A caller abort must never be swallowed as a classified probe failure:
    // pinned modes would otherwise resolve and stamp compatibility state
    // for a discovery start that was cancelled.
    const cancelled = async (): Promise<string> => {
      throw new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.');
    };
    await expect(resolveApiVersion(cancelled, { mode: 'specific', version: '65.0' })).rejects.toThrow(/cancelled/);
    await expect(resolveApiVersion(cancelled)).rejects.toThrow(/cancelled/);
    await expect(resolveApiVersion(cancelled, { mode: 'latest' })).rejects.toThrow(/cancelled/);
    // Any error shape propagates once the caller's signal has aborted.
    const controller = new AbortController();
    controller.abort();
    await expect(resolveApiVersion(
      async () => { throw new Error('socket hang up'); },
      { mode: 'specific', version: '65.0' },
      undefined,
      controller.signal,
    )).rejects.toThrow(/socket hang up/);
  });

  it('follows the highest org version in latest mode', async () => {
    const onResolved = vi.fn();
    const result = await resolveApiVersion(async () => versionsJson, { mode: 'latest' }, onResolved);

    expect(result.apiVersion).toBe('65.0');
    expect(result.probe).toMatchObject({ status: 'available', latest: '65.0', failed: false });
    expect(onResolved).toHaveBeenCalledWith(result);
  });

  it('uses the recommended pin even when the org reports a newer version', async () => {
    // The org offers 67.0 among newer versions too, so the pin stays.
    const newerJson = JSON.stringify([
      { label: "Winter '26", version: '68.0', url: '/services/data/v68.0' },
      { label: "Summer '25", version: '67.0', url: '/services/data/v67.0' },
      { label: "Winter '25", version: '66.0', url: '/services/data/v66.0' },
    ]);
    const result = await resolveApiVersion(async () => newerJson);

    expect(result.apiVersion).toBe('67.0');
    expect(result.selection).toEqual({ mode: 'recommended' });
    expect(result.probe.latest).toBe('68.0');
  });

  it('falls back to the highest offered version when the pin is not offered', async () => {
    // Salesforce only serves versions in the org's list, so requesting the
    // recommended 67.0 from an org capped at 65.0 would fail every family.
    const result = await resolveApiVersion(async () => versionsJson);

    expect(result.apiVersion).toBe('65.0');
    expect(result.selection).toEqual({ mode: 'recommended' });
    expect(result.probe.latest).toBe('65.0');
  });

  it('falls back to the lowest offered version when a specific pin is below the org range', async () => {
    const newerJson = JSON.stringify([
      { label: "Winter '26", version: '68.0', url: '/services/data/v68.0' },
      { label: "Summer '25", version: '67.0', url: '/services/data/v67.0' },
      { label: "Winter '25", version: '66.0', url: '/services/data/v66.0' },
    ]);
    const result = await resolveApiVersion(async () => newerJson, { mode: 'specific', version: '65.0' });

    expect(result.apiVersion).toBe('66.0');
  });

  it('keeps a pinned version when only the diagnostic probe fails', async () => {
    const result = await resolveApiVersion(
      async () => { throw new CliError('COMMAND_FAILED', forbiddenRestOutput); },
      { mode: 'specific', version: '68.0' },
    );

    expect(result.apiVersion).toBe('68.0');
    expect(result.probe).toMatchObject({ status: 'forbidden', failed: true, latest: null });
  });

  it('stays fail-closed in latest mode when the probe fails', async () => {
    const result = await resolveApiVersion(
      async () => { throw new CliError('COMMAND_FAILED', forbiddenRestOutput); },
      { mode: 'latest' },
    );

    expect(result.apiVersion).toBeNull();
    expect(result.probe.failed).toBe(true);
  });

  it('keeps raw CLI output out of user-facing version copy', async () => {
    const result = await resolveApiVersion(
      async () => { throw new CliError('COMMAND_FAILED', forbiddenRestOutput); },
      { mode: 'latest' },
    );

    expect(result.probe.message).not.toContain('ERROR running api request');
    expect(describeApiVersionResult(result).message).not.toContain('ERROR running api request');
  });
});
