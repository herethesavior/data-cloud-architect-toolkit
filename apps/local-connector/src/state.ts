import type { ApiVersionSelection, ApiVersionStatus, CliStatus, InventorySnapshot, OrgSummary } from '@dcat/core';
import { createApiVersionStatus } from '@dcat/core';
import { SalesforceCliAdapter } from '@dcat/salesforce-cli';
import type { ProcessRunner } from '@dcat/salesforce-cli';
import type { ProgressiveDiscoveryState, ResolvedApiVersion } from '@dcat/data360-api';
import { loadApiVersionSelection, saveApiVersionSelection } from './api-compatibility-store.ts';
import type { BridgeLogger } from './bridge-logging.ts';
import type { ConnectorConfig, ConnectorMode } from './config.ts';

/**
 * A live, in-memory discovery run. Cursors and partial rows stay inside the
 * connector process; the browser only sees an opaque session id and snapshots.
 */
export interface DiscoverySessionRecord {
  id: string;
  alias: string;
  generation: string;
  createdAt: number;
  updatedAt: number;
  state: ProgressiveDiscoveryState;
  latest: InventorySnapshot;
  controller: AbortController;
  running: boolean;
}

export interface AppState {
  config: ConnectorConfig;
  cli: SalesforceCliAdapter;
  mode: ConnectorMode;
  cliStatus: CliStatus;
  compatibility: ApiVersionStatus;
  /** Optional operation preview for the terminal that launched `npm start`. */
  logger?: BridgeLogger;
  orgsCache: { at: number; orgs: OrgSummary[] } | null;
  /** A progressive run may publish partial pages; those are not a full inventory. */
  inventoryCache: { at: number; alias: string; inventory: InventorySnapshot; partial?: boolean } | null;
  /** Shared in-flight reads: concurrent cold-cache callers join one CLI run. */
  orgsInFlight: Promise<OrgSummary[]> | null;
  inventoryInFlight: Map<string, Promise<InventorySnapshot>>;
  cliStatusInFlight: Promise<void> | null;
  /** Bumped whenever caches are invalidated; completions from before the bump must not rewrite them. */
  cacheEpoch: number;
  discoverySessions: Map<string, DiscoverySessionRecord>;
  discoveryByAlias: Map<string, string>;
}

/** The terminal preview must never turn a successful operation into a failed request. */
function safeLogger(logger: BridgeLogger): BridgeLogger {
  const guard = (write: BridgeLogger['info']) => (message: string, fields?: Parameters<BridgeLogger['info']>[1]) => {
    try {
      write(message, fields);
    } catch {
      // A closed stdout pipe loses the preview line, not the operation.
    }
  };
  return {
    debug: guard(logger.debug.bind(logger)),
    info: guard(logger.info.bind(logger)),
    warn: guard(logger.warn.bind(logger)),
    error: guard(logger.error.bind(logger)),
  };
}

export function createAppState(config: ConnectorConfig, runner?: ProcessRunner, logger?: BridgeLogger): AppState {
  return {
    config,
    cli: new SalesforceCliAdapter(runner),
    logger: logger ? safeLogger(logger) : undefined,
    mode: config.mode,
    cliStatus: { installed: false, version: null, error: null },
    compatibility: createApiVersionStatus(loadApiVersionSelection(config.compatibilityPath)),
    orgsCache: null,
    inventoryCache: null,
    orgsInFlight: null,
    inventoryInFlight: new Map(),
    cliStatusInFlight: null,
    cacheEpoch: 0,
    discoverySessions: new Map(),
    discoveryByAlias: new Map(),
  };
}

export async function refreshCliStatus(state: AppState, signal?: AbortSignal): Promise<void> {
  if (state.cliStatusInFlight) return state.cliStatusInFlight;
  const run = (async () => {
    state.cliStatus = await state.cli.status(signal ? { signal } : {});
  })();
  state.cliStatusInFlight = run;
  try {
    await run;
  } finally {
    if (state.cliStatusInFlight === run) state.cliStatusInFlight = null;
  }
}

/** Discovery reports the resolved version back to health and relay status. */
export function recordApiVersionResolution(state: AppState): (result: ResolvedApiVersion) => void {
  return (result) => {
    state.compatibility = {
      ...createApiVersionStatus(result.selection),
      used: result.apiVersion,
      latest: result.probe.latest,
      verifiedAt: result.probe.failed ? null : new Date().toISOString(),
      probeStatus: result.probe.status,
    };
  };
}

export function setApiVersionSelection(state: AppState, selection: ApiVersionSelection): ApiVersionStatus {
  saveApiVersionSelection(state.config.compatibilityPath, selection);
  state.compatibility = createApiVersionStatus(selection);
  return state.compatibility;
}
