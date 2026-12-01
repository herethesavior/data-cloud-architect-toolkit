import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_PROBE_MAX_TIMEOUT_MS } from '@dcat/core';
import type { BridgeStatus } from '@dcat/core';
import { api } from './api.ts';
import {
  bridgeLastSeenText,
  bridgeLastSeenTitle,
  bridgeStatusPollIntervalMs,
  checkBridgeStatusWithWake,
  preserveBridgeRepairFlag,
} from './bridgeStatus.ts';

function status(overrides: Partial<BridgeStatus> = {}): BridgeStatus {
  return {
    paired: true,
    mode: 'live',
    version: '0.1.0',
    cli: { installed: true, version: '2.116.6', error: null },
    lastSeenAt: '2026-11-27T12:00:00.000Z',
    relay: 'connected',
    working: false,
    canRepairPairing: false,
    pairing: null,
    agentVersion: '0.2.2',
    latestVersion: null,
    updateAvailable: false,
    selfUpdateSupported: true,
    compatibility: null,
    ...overrides,
  };
}

describe('bridge status display helpers', () => {
  afterEach(() => vi.restoreAllMocks());

  it('polls quickly before pairing and while working, slowly when healthy', () => {
    expect(bridgeStatusPollIntervalMs(undefined)).toBe(5_000);
    expect(bridgeStatusPollIntervalMs(status({ paired: false }))).toBe(5_000);
    expect(bridgeStatusPollIntervalMs(status({ relay: 'working', working: true }))).toBe(5_000);
    expect(bridgeStatusPollIntervalMs(status())).toBe(60_000);
    expect(bridgeStatusPollIntervalMs(status({ cli: { installed: false, version: null, error: null } }))).toBe(10_000);
  });

  it('labels the last check-in only when the state needs explaining', () => {
    const now = Date.parse('2026-11-27T12:02:00.000Z');
    expect(bridgeLastSeenText(status(), now)).toBeNull();
    expect(bridgeLastSeenText(status({ paired: false }), now)).toBeNull();
    const stale = status({ relay: 'stale' });
    expect(bridgeLastSeenText(stale, now)).toBe('Last check-in 2 min ago');
    expect(bridgeLastSeenTitle(stale)).toContain('2026');
  });
});

describe('explicit bridge wake checks', () => {
  it('does not retry when a check already proves the bridge is alive', async () => {
    const check = vi.spyOn(api, 'checkBridgeStatus').mockResolvedValue(status());

    await expect(checkBridgeStatusWithWake()).resolves.toMatchObject({ relay: 'connected' });
    expect(check).toHaveBeenCalledOnce();
  });

  it('retries a missed wake with the full probe window', async () => {
    const check = vi.spyOn(api, 'checkBridgeStatus')
      .mockResolvedValueOnce(status({ relay: 'stale' }))
      .mockResolvedValueOnce(status({ relay: 'connected' }));

    await expect(checkBridgeStatusWithWake()).resolves.toMatchObject({ relay: 'connected' });
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith({ timeoutMs: BRIDGE_PROBE_MAX_TIMEOUT_MS });
  });

  it('confirms repair only after two failed wake checks', async () => {
    vi.spyOn(api, 'checkBridgeStatus')
      .mockResolvedValueOnce(status({ relay: 'unavailable' }))
      .mockResolvedValueOnce(status({ relay: 'unavailable' }));

    await expect(checkBridgeStatusWithWake()).resolves.toMatchObject({
      relay: 'unavailable',
      canRepairPairing: true,
    });
  });

  it('keeps the first-check-in grace when both checks find a waiting bridge', async () => {
    vi.spyOn(api, 'checkBridgeStatus')
      .mockResolvedValueOnce(status({ relay: 'waiting', lastSeenAt: null }))
      .mockResolvedValueOnce(status({ relay: 'waiting', lastSeenAt: null }));

    await expect(checkBridgeStatusWithWake()).resolves.toMatchObject({
      relay: 'waiting',
      canRepairPairing: false,
    });
  });

  it('preserves a confirmed repair until the bridge is live or unpaired', () => {
    const confirmed = status({ relay: 'stale', canRepairPairing: true });
    expect(preserveBridgeRepairFlag(confirmed, status({ relay: 'unavailable' })).canRepairPairing).toBe(true);
    expect(preserveBridgeRepairFlag(confirmed, status({ relay: 'connected' })).canRepairPairing).toBe(false);
    expect(preserveBridgeRepairFlag(confirmed, status({ paired: false })).canRepairPairing).toBe(false);
  });
});
