import { BRIDGE_PROBE_MAX_TIMEOUT_MS } from '@dcat/core';
import type { BridgeStatus } from '@dcat/core';
import { api } from './api.ts';
import { isHosted } from './hosted.ts';
import { formatUpdatedAt, safeDateText } from './inventory.ts';

/**
 * Hosted liveness checks and local passive reads share one cadence. An explicit
 * Refresh status writes a fresh snapshot, so the next poll is measured from that
 * result rather than from a second observer's older timer.
 */
export function bridgeStatusPollIntervalMs(status: BridgeStatus | undefined): number {
  if (!status?.paired || status.relay === 'working') return 5_000;
  if (status.cli.installed && status.relay === 'connected') return 60_000;
  return 10_000;
}

/** A last-check-in label explains a non-connected state without contradicting a healthy one. */
export function bridgeLastSeenText(status: BridgeStatus | undefined, now = Date.now()): string | null {
  if (!status?.paired || !status.lastSeenAt || status.relay === 'connected') return null;
  return `Last check-in ${formatUpdatedAt(status.lastSeenAt, now)}`;
}

export function bridgeLastSeenTitle(status: BridgeStatus | undefined): string | undefined {
  if (!status?.paired || !status.lastSeenAt || status.relay === 'connected') return undefined;
  return `Connection last checked in ${safeDateText(status.lastSeenAt)}`;
}

/**
 * The one explicit "Refresh status" behaviour for both builds: hosted wakes
 * the bridge with the two-probe liveness check, local re-runs the installed
 * CLI probe and reads the fresh snapshot. Callers write the result to the
 * shared cache identically either way.
 */
export async function refreshBridgeDiagnostics(signal?: AbortSignal): Promise<BridgeStatus> {
  if (isHosted()) return checkBridgeStatusWithWake({ signal });
  const cli = await api.refreshCli({ signal });
  return { ...(await api.bridgeStatus({ signal })), cli };
}

/** A paired bridge that is not known to be alive needs an explicit wake-up. */
function needsWakeRetry(status: BridgeStatus): boolean {
  return status.paired && status.relay !== 'connected' && status.relay !== 'working';
}

/**
 * An explicit Refresh status first wakes the bridge with the default probe,
 * then retries once with the full probe window. Two failed attempts are the
 * first point at which replacing the pairing is a fair suggestion.
 */
export async function checkBridgeStatusWithWake(
  options: { signal?: AbortSignal } = {},
): Promise<BridgeStatus> {
  const first = await api.checkBridgeStatus(options);
  if (!needsWakeRetry(first)) return first;

  const second = await api.checkBridgeStatus({
    ...options,
    timeoutMs: BRIDGE_PROBE_MAX_TIMEOUT_MS,
  });
  if (!needsWakeRetry(second)) return second;
  // Two failed wake checks are proof the bridge is not answering. A bridge
  // that has never checked in still gets its normal first-check-in grace.
  if (second.relay === 'stale' || second.relay === 'unavailable') {
    return { ...second, canRepairPairing: true };
  }
  return second;
}

/**
 * Background reads must not erase a repair confirmed by an explicit wake check.
 * A live bridge clears it; a still-paired offline bridge keeps offering recovery.
 */
export function preserveBridgeRepairFlag(
  previous: BridgeStatus | undefined,
  next: BridgeStatus,
): BridgeStatus {
  if (!previous?.canRepairPairing || !next.paired) return next;
  if (next.relay === 'connected' || next.relay === 'working') return next;
  return { ...next, canRepairPairing: true };
}
