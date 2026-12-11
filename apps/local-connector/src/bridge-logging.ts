import { RESOURCE_FAMILIES } from '@dcat/core';
import type { DiscoveryActivity, DiscoveryProgress, ResourceFamily } from '@dcat/core';

export type BridgeLogLevel = 'quiet' | 'info' | 'debug';
export type BridgeLogSeverity = 'debug' | 'info' | 'warn' | 'error';
export type BridgeLogFields = Record<string, string | number | boolean | null | undefined>;

export interface BridgeLogger {
  debug(message: string, fields?: BridgeLogFields): void;
  info(message: string, fields?: BridgeLogFields): void;
  warn(message: string, fields?: BridgeLogFields): void;
  error(message: string, fields?: BridgeLogFields): void;
}

const SEVERITY_WIDTH = 5;
const SCOPE_WIDTH = 9;

function oneLine(value: string): string {
  // Control characters (including ESC) become spaces so relay/CLI output
  // quoted in a message cannot inject terminal sequences into the log.
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface BridgeLineOptions {
  /** Wrap the timestamp, level, source, and context labels in ANSI color. Plain by default. */
  color?: boolean;
}

const ANSI_RESET = '\u001b[0m';
const DIM = '2';
// Loudness follows severity: INFO stays calm, WARN/ERROR keep the bold so an
// exception rises above a day-long scroll of normal lines instead of matching it.
const SEVERITY_COLORS: Record<BridgeLogSeverity, string> = {
  debug: DIM,
  info: '32',
  warn: '1;33',
  error: '1;31',
};
const SCOPE_COLOR = '36';

function paint(code: string, text: string): string {
  return `\u001b[${code}m${text}${ANSI_RESET}`;
}

/** One line per event: timestamp, severity, source, message, then key=value context. */
export function formatBridgeLine(
  severity: BridgeLogSeverity,
  scope: string,
  message: string,
  fields: BridgeLogFields = {},
  at: Date = new Date(),
  options: BridgeLineOptions = {},
): string {
  const color = options.color === true;
  const context = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => {
      const label = oneLine(key);
      return `${color ? paint(DIM, label) : label}=${oneLine(String(value))}`;
    })
    .join(' ');
  const stamp = at.toISOString();
  const level = severity.toUpperCase().padEnd(SEVERITY_WIDTH);
  const source = oneLine(scope).padEnd(SCOPE_WIDTH);
  const text = oneLine(message);
  // Only the metadata is painted; the message keeps the terminal's default
  // color so it stays readable on light and dark themes alike. DEBUG is the
  // exception: its message dims too, so verbose chatter recedes behind INFO.
  return [
    color ? paint(DIM, stamp) : stamp,
    color ? paint(SEVERITY_COLORS[severity], level) : level,
    color ? paint(SCOPE_COLOR, source) : source,
    color && severity === 'debug' && text ? paint(DIM, text) : text,
    context,
  ].filter(Boolean).join(' ');
}

function isVisible(severity: BridgeLogSeverity, level: BridgeLogLevel): boolean {
  if (severity === 'warn' || severity === 'error') return true;
  if (severity === 'debug') return level === 'debug';
  return level !== 'quiet';
}

/** `quiet` still keeps warnings and errors visible: a silent always-on agent is hard to diagnose. */
export function createBridgeLogger(
  sink: (line: string) => void,
  level: BridgeLogLevel,
  scope = 'bridge',
  now: () => Date = () => new Date(),
  options: BridgeLineOptions = {},
): BridgeLogger {
  const emit = (severity: BridgeLogSeverity, message: string, fields?: BridgeLogFields) => {
    if (isVisible(severity, level)) sink(formatBridgeLine(severity, scope, message, fields, now(), options));
  };
  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}

export function formatDuration(ms: number): string {
  const elapsed = Math.max(0, ms);
  if (elapsed < 1_000) return `${Math.round(elapsed)}ms`;
  if (elapsed < 10_000) {
    const seconds = elapsed / 1_000;
    return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(2)}s`;
  }
  if (elapsed < 60_000) {
    const seconds = elapsed / 1_000;
    return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
  }
  return `${Math.round(elapsed / 1_000)}s`;
}

const FAILURE_REPEAT_WINDOW_MS = 5 * 60_000;

export interface FailureReport {
  /** Stable identity for one failure mode; context such as request id stays in fields. */
  key: string;
  message: string;
  fields?: BridgeLogFields;
}

export interface FailureReporter {
  /** Log a failure once, then at most once per window while it keeps repeating. */
  report(report: FailureReport): void;
  success(): void;
}

export function createFailureReporter(logger: BridgeLogger, now: () => number = Date.now): FailureReporter {
  let active: FailureReport | null = null;
  let unreported = 0;
  let failuresSinceRecovery = 0;
  let reportedAt = 0;
  let lastFailureAt: number | null = null;
  let announcedRecovery = false;

  const emitSummary = () => {
    if (active && unreported > 0) logger.warn(active.message, { repeated: unreported });
  };

  return {
    report(report) {
      const at = now();
      if (lastFailureAt !== null && at - lastFailureAt > FAILURE_REPEAT_WINDOW_MS) {
        emitSummary();
        active = null;
        unreported = 0;
        failuresSinceRecovery = 0;
        announcedRecovery = false;
      }
      lastFailureAt = at;

      if (active?.key === report.key) {
        unreported += 1;
        failuresSinceRecovery += 1;
        // A flapping relay must not print a line on every failure.
        if (at - reportedAt >= FAILURE_REPEAT_WINDOW_MS) {
          emitSummary();
          unreported = 0;
          reportedAt = at;
        }
        return;
      }

      emitSummary();
      active = { ...report };
      unreported = 0;
      failuresSinceRecovery += 1;
      reportedAt = at;
      announcedRecovery = false;
      logger.warn(report.message, report.fields);
    },
    success() {
      if (!active || failuresSinceRecovery === 0 || announcedRecovery) return;
      const noun = failuresSinceRecovery === 1 ? 'failure' : 'failures';
      logger.info(`normal operation resumed after ${failuresSinceRecovery} ${noun}`);
      unreported = 0;
      announcedRecovery = true;
    },
  };
}

export function resolveBridgeLogLevel(argv: readonly string[], env: NodeJS.ProcessEnv): BridgeLogLevel {
  const configured = env.DCAT_BRIDGE_LOG_LEVEL?.trim().toLowerCase();
  if (argv.includes('--quiet') || configured === 'quiet') return 'quiet';
  if (argv.includes('--verbose') || configured === 'debug' || configured === 'verbose') return 'debug';
  return 'info';
}

export interface BridgeColorStream {
  isTTY?: boolean;
}

/**
 * Whether this run should emit ANSI color, following the conventions Node's
 * own color detection uses: explicit `--color`/`--no-color` flags win, then
 * `FORCE_COLOR`, then `NO_COLOR`/`NODE_DISABLE_COLORS`/`TERM=dumb`, and
 * finally the stream must be an interactive terminal. Piped or redirected
 * output (files, `tee`, service managers) therefore stays plain text.
 */
export function resolveBridgeColor(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  stream?: BridgeColorStream,
): boolean {
  if (argv.includes('--no-color') || argv.includes('--color=false') || argv.includes('--color=never')) return false;
  if (argv.includes('--color') || argv.includes('--color=true') || argv.includes('--color=always')) return true;
  if (env.FORCE_COLOR !== undefined) {
    const forced = env.FORCE_COLOR.toLowerCase();
    return forced === '' || forced === 'true' || forced === '1' || forced === '2' || forced === '3';
  }
  if ((env.NO_COLOR !== undefined && env.NO_COLOR !== '')
    || (env.NODE_DISABLE_COLORS !== undefined && env.NODE_DISABLE_COLORS !== '')
    || env.TERM === 'dumb') {
    return false;
  }
  return stream?.isTTY === true;
}

const FAMILY_LABELS: Record<ResourceFamily, string> = {
  'data-spaces': 'data spaces',
  dlos: 'DLOs',
  dmos: 'DMOs',
  mappings: 'mappings',
  'data-streams': 'data streams',
  'data-transforms': 'data transforms',
  'calculated-insights': 'calculated insights',
  segments: 'segments',
  activations: 'activations',
  'activation-targets': 'activation targets',
  'identity-resolutions': 'identity resolution',
  'data-graphs': 'data graphs',
  'data-actions': 'data actions',
  'data-action-targets': 'data action targets',
};

export function familyScope(families: readonly ResourceFamily[] | undefined): string {
  if (!families?.length || (families.length === RESOURCE_FAMILIES.length
    && RESOURCE_FAMILIES.every((family) => families.includes(family)))) return 'all';
  return families.map((family) => FAMILY_LABELS[family]).join(',');
}

export function inventoryProgress(result: unknown): DiscoveryProgress | null {
  if (typeof result !== 'object' || result === null) return null;
  if ('snapshot' in result) {
    const snapshot = (result as { snapshot?: { progress?: DiscoveryProgress } }).snapshot;
    return snapshot?.progress ?? null;
  }
  if ('progress' in result) return (result as { progress?: DiscoveryProgress }).progress ?? null;
  return null;
}

function loadingFamilies(progress: DiscoveryProgress): string[] {
  return progress.families
    .filter((family) => family.hasMore || family.status === 'running')
    .map((family) => FAMILY_LABELS[family.family]);
}

export const INVENTORY_HEARTBEAT_MS = 60_000;
const MAX_TRACKED_INVENTORY_GENERATIONS = 64;

interface InventoryPhase {
  activeKey: string;
  startedAt: number;
  lastHeartbeatAt: number;
  lastActivity: DiscoveryActivity | null;
  lastActivityAt: number;
}

function activeInventoryActivity(progress: DiscoveryProgress): DiscoveryActivity | null {
  return progress.families.find((family) => family.hasMore && family.activity)?.activity ?? null;
}

function activityFields(activity: DiscoveryActivity | null, now: number) {
  if (!activity) return {};
  const startedAt = Date.parse(activity.startedAt);
  return {
    phase: activity.phase,
    completed: activity.completed,
    pending: activity.pending,
    failed: activity.failed,
    total: activity.total,
    ...(Number.isFinite(startedAt) ? { phaseElapsed: formatDuration(now - startedAt) } : {}),
  };
}

function phaseDurationFields(activity: DiscoveryActivity | null, endedAt: number) {
  if (!activity) return {};
  const startedAt = Date.parse(activity.startedAt);
  if (!Number.isFinite(startedAt)) return { lastPhase: activity.phase };
  return {
    lastPhase: activity.phase,
    phaseDuration: formatDuration(endedAt - startedAt),
  };
}

/** Family transitions alone can stay silent through a long per-DMO tail. */
export function createInventoryProgressReporter(
  logger: BridgeLogger,
  now: () => number = Date.now,
  heartbeatMs = INVENTORY_HEARTBEAT_MS,
): (request: string, result: unknown, startedAt: number) => void {
  const phases = new Map<string, InventoryPhase>();
  const finished = new Set<string>();
  const rememberPhase = (key: string, value: InventoryPhase) => {
    phases.delete(key);
    if (phases.size >= MAX_TRACKED_INVENTORY_GENERATIONS) {
      const oldest = phases.keys().next().value;
      if (oldest !== undefined) phases.delete(oldest);
    }
    phases.set(key, value);
  };

  return (request, result, startedAt) => {
    const progress = inventoryProgress(result);
    if (!progress) return;
    const sessionId = progress.sessionId || request;
    // A scoped refresh keeps the session id but starts a new generation; its
    // lifecycle must not inherit the previous attempt's heartbeat state.
    const key = `${sessionId}:${progress.generation || ''}`;
    const active = loadingFamilies(progress);
    const activeKey = [...active].sort().join('|');
    const activity = activeInventoryActivity(progress);
    const phase = phases.get(key);
    const time = now();

    if (progress.state === 'running') {
      finished.delete(key);
      const firstObservation = !phase;
      rememberPhase(key, phase ?? {
        activeKey,
        startedAt,
        lastHeartbeatAt: time,
        lastActivity: null,
        lastActivityAt: time,
      });
      const current = phases.get(key)!;
      if (activity) {
        current.lastActivity = activity;
        current.lastActivityAt = time;
      }
      const fields = {
        request,
        session: sessionId.slice(0, 8),
        loaded: progress.loaded,
        ...activityFields(activity, time),
      };
      if (active.length > 0 && (firstObservation || current.activeKey !== activeKey)) {
        current.activeKey = activeKey;
        current.lastHeartbeatAt = time;
        logger.info(`inventory loading family=${active.join(',')}`, fields);
        return;
      }
      if (active.length > 0 && time - current.lastHeartbeatAt >= heartbeatMs) {
        current.lastHeartbeatAt = time;
        logger.info('inventory loading still working', {
          ...fields,
          family: active.join(','),
          elapsed: formatDuration(time - current.startedAt),
        });
      }
      return;
    }

    if (finished.has(key)) return;
    logger.info(`inventory loading finished state=${progress.state}`, {
      request,
      session: sessionId.slice(0, 8),
      loaded: progress.loaded,
      duration: formatDuration(time - (phase?.startedAt ?? startedAt)),
      ...phaseDurationFields(phase?.lastActivity ?? null, phase?.lastActivityAt ?? time),
    });
    if (finished.size >= MAX_TRACKED_INVENTORY_GENERATIONS) {
      const oldest = finished.values().next().value;
      if (oldest !== undefined) finished.delete(oldest);
    }
    finished.add(key);
    phases.delete(key);
  };
}
