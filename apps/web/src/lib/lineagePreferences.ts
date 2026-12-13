import {
  ALL_LINEAGE_CONFIDENCES,
  ALL_LINEAGE_NODE_KINDS,
} from '@dcat/exporters';
import type { LineageConfidence, LineageLayoutDirection, LineageNodeKind, LineageTraceMode } from '@dcat/exporters';
import type { LineagePosition } from './lineageGraph.ts';

export interface LineageViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface LineageViewState {
  kinds: LineageNodeKind[];
  /** 'auto' derives visible kinds from the graph size; 'custom' stores the user's toggles. */
  kindsMode: 'auto' | 'custom';
  confidences: LineageConfidence[];
  dataSpace: string | null;
  direction: LineageLayoutDirection;
  traceMode: LineageTraceMode;
  grid: boolean;
  minimap: boolean;
  positions: Record<string, LineagePosition>;
  viewport: LineageViewport | null;
}

const STORAGE_PREFIX = 'dcat.lineage.v1.';

const NODE_KINDS = new Set<string>(ALL_LINEAGE_NODE_KINDS);
const CONFIDENCES = new Set<string>(ALL_LINEAGE_CONFIDENCES);

export function defaultLineageViewState(): LineageViewState {
  return {
    kinds: [...ALL_LINEAGE_NODE_KINDS],
    kindsMode: 'auto',
    confidences: [...ALL_LINEAGE_CONFIDENCES],
    dataSpace: null,
    direction: 'LR',
    traceMode: 'off',
    grid: true,
    minimap: true,
    positions: {},
    viewport: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Kinds that existed before Calculated Insights joined the lineage graph. */
const LEGACY_NODE_KINDS: readonly LineageNodeKind[] = [
  'connector', 'stream', 'dlo', 'transform', 'dmo', 'external',
];

/** The full kind set before the deferred families joined: a save holding exactly it was the default, not a custom choice. */
const PREVIOUS_DEFAULT_NODE_KINDS: readonly LineageNodeKind[] = [
  'connector', 'stream', 'dlo', 'transform', 'dmo', 'insight', 'external',
];

function sameKindSet(kinds: readonly LineageNodeKind[], expected: readonly LineageNodeKind[]): boolean {
  return kinds.length === expected.length && expected.every((kind) => kinds.includes(kind));
}

function readKindsMode(value: unknown, kinds: readonly LineageNodeKind[]): LineageViewState['kindsMode'] {
  if (value === 'custom' || value === 'auto') return value;
  // Saves written before kindsMode existed: an upgraded full set means the
  // user never customised kinds; anything narrower was deliberate.
  return sameKindSet(kinds, ALL_LINEAGE_NODE_KINDS) ? 'auto' : 'custom';
}

function readKinds(value: unknown): LineageNodeKind[] {
  if (!Array.isArray(value)) return [...ALL_LINEAGE_NODE_KINDS];
  const kinds = value.filter((entry): entry is LineageNodeKind => typeof entry === 'string' && NODE_KINDS.has(entry));
  const unique = [...new Set(kinds)];
  if (unique.length === 0) return [...ALL_LINEAGE_NODE_KINDS];
  // A save holding exactly an old default set gains the new kinds rather
  // than hiding them forever; deliberate custom subsets round-trip.
  const isLegacyDefault = sameKindSet(unique, LEGACY_NODE_KINDS) || sameKindSet(unique, PREVIOUS_DEFAULT_NODE_KINDS);
  return isLegacyDefault ? [...ALL_LINEAGE_NODE_KINDS] : unique;
}

function readConfidences(value: unknown): LineageConfidence[] {
  if (!Array.isArray(value)) return [...ALL_LINEAGE_CONFIDENCES];
  const confidences = value.filter((entry): entry is LineageConfidence =>
    typeof entry === 'string' && CONFIDENCES.has(entry));
  const unique = [...new Set(confidences)];
  return unique.length > 0 ? unique : [...ALL_LINEAGE_CONFIDENCES];
}

function readPositions(value: unknown): Record<string, LineagePosition> {
  if (!isRecord(value)) return {};
  const positions: Record<string, LineagePosition> = {};
  for (const [id, candidate] of Object.entries(value)) {
    if (!isRecord(candidate)) continue;
    const { x, y } = candidate;
    if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
      positions[id] = { x, y };
    }
  }
  return positions;
}

function readViewport(value: unknown): LineageViewport | null {
  if (!isRecord(value)) return null;
  const zoom = finite(value.zoom, 0);
  if (zoom <= 0) return null;
  return { x: finite(value.x, 0), y: finite(value.y, 0), zoom };
}

function getStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    // Blocked storage (sandboxed/opaque-origin iframe): the getter itself
    // throws SecurityError, so even `typeof localStorage` is unsafe here.
    return null;
  }
}

/** Per-context canvas preferences; all storage failures are non-fatal. */
export function loadLineageViewState(contextId: string): LineageViewState {
  const fallback = defaultLineageViewState();
  if (!contextId) return fallback;
  try {
    const raw = getStorage()?.getItem(`${STORAGE_PREFIX}${contextId}`);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return fallback;
    const direction = parsed.direction;
    const traceMode = parsed.traceMode;
    const kinds = readKinds(parsed.kinds);
    return {
      kinds,
      kindsMode: readKindsMode(parsed.kindsMode, kinds),
      confidences: readConfidences(parsed.confidences),
      dataSpace: typeof parsed.dataSpace === 'string' && parsed.dataSpace.trim() ? parsed.dataSpace : null,
      direction: direction === 'LR' || direction === 'TB' ? direction : fallback.direction,
      traceMode: traceMode === 'both' || traceMode === 'upstream' || traceMode === 'downstream'
        ? traceMode
        : 'off',
      grid: typeof parsed.grid === 'boolean' ? parsed.grid : fallback.grid,
      minimap: typeof parsed.minimap === 'boolean' ? parsed.minimap : fallback.minimap,
      positions: readPositions(parsed.positions),
      viewport: readViewport(parsed.viewport),
    };
  } catch {
    return fallback;
  }
}

export function saveLineageViewState(contextId: string, state: LineageViewState): void {
  if (!contextId) return;
  try {
    getStorage()?.setItem(`${STORAGE_PREFIX}${contextId}`, JSON.stringify(state));
  } catch {
    // Locked-down storage must not break the canvas.
  }
}

export function clearLineageViewState(contextId: string): void {
  if (!contextId) return;
  try {
    getStorage()?.removeItem(`${STORAGE_PREFIX}${contextId}`);
  } catch {
    // Nothing else to do.
  }
}
