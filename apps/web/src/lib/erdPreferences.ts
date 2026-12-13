import type { ErdCertaintyFilter, ErdLayoutDirection } from '@dcat/exporters';
import type { ErdCardinalityFilter, ErdObjectType, ErdPosition, ErdSortMode, ErdTraceMode } from './erdGraph.ts';

export interface ErdViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface ErdViewState {
  filter: ErdCertaintyFilter;
  cardinality: ErdCardinalityFilter;
  objectType: ErdObjectType;
  traceMode: ErdTraceMode;
  direction: ErdLayoutDirection;
  sortMode: ErdSortMode;
  grid: boolean;
  minimap: boolean;
  positions: Record<string, ErdPosition>;
  viewport: ErdViewport | null;
}

const STORAGE_PREFIX = 'dcat.erd.v1.';

export function defaultErdViewState(): ErdViewState {
  return {
    filter: 'all',
    cardinality: 'all',
    objectType: 'dmo',
    traceMode: 'off',
    direction: 'LR',
    sortMode: 'connected',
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

function readPositions(value: unknown): Record<string, ErdPosition> {
  if (!isRecord(value)) return {};
  const positions: Record<string, ErdPosition> = {};
  for (const [id, candidate] of Object.entries(value)) {
    if (!isRecord(candidate)) continue;
    const x = candidate.x;
    const y = candidate.y;
    if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
      positions[id] = { x, y };
    }
  }
  return positions;
}

function readViewport(value: unknown): ErdViewport | null {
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

/** Per-context layout and viewport preferences; all storage failures are non-fatal. */
export function loadErdViewState(contextId: string): ErdViewState {
  const fallback = defaultErdViewState();
  if (!contextId) return fallback;
  try {
    const raw = getStorage()?.getItem(`${STORAGE_PREFIX}${contextId}`);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return fallback;
    const filter = parsed.filter;
    const cardinality = parsed.cardinality;
    const objectType = parsed.objectType;
    const traceMode = parsed.traceMode;
    const direction = parsed.direction;
    const sortMode = parsed.sortMode;
    return {
      filter: filter === 'all' || filter === 'confirmed' || filter === 'inferred' ? filter : fallback.filter,
      cardinality: cardinality === 'all' || cardinality === '1:1' || cardinality === '1:N'
        || cardinality === 'N:1' || cardinality === 'M:N' || cardinality === 'none'
        ? cardinality
        : fallback.cardinality,
      objectType: objectType === 'dmo' || objectType === 'dlo' || objectType === 'both'
        ? objectType
        : fallback.objectType,
      traceMode: traceMode === 'full' || traceMode === 'upstream' || traceMode === 'downstream'
        ? traceMode
        : fallback.traceMode,
      direction: direction === 'LR' || direction === 'TB' ? direction : fallback.direction,
      sortMode: sortMode === 'connected' || sortMode === 'alphabetical' ? sortMode : fallback.sortMode,
      grid: typeof parsed.grid === 'boolean' ? parsed.grid : fallback.grid,
      minimap: typeof parsed.minimap === 'boolean' ? parsed.minimap : fallback.minimap,
      positions: readPositions(parsed.positions),
      viewport: readViewport(parsed.viewport),
    };
  } catch {
    return fallback;
  }
}

export function saveErdViewState(contextId: string, state: ErdViewState): void {
  if (!contextId) return;
  try {
    getStorage()?.setItem(`${STORAGE_PREFIX}${contextId}`, JSON.stringify(state));
  } catch {
    // Locked-down storage must not break the canvas.
  }
}

export function clearErdViewState(contextId: string): void {
  if (!contextId) return;
  try {
    getStorage()?.removeItem(`${STORAGE_PREFIX}${contextId}`);
  } catch {
    // Nothing else to do.
  }
}
