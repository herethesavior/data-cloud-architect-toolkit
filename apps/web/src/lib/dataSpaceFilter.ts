import { useCallback, useEffect, useState } from 'react';
import type { DataMapping, InventorySnapshot } from '@dcat/core';
import { sameName } from './inventory.ts';
import type { WorkspaceContext } from './workspace.ts';

const STORAGE_PREFIX = 'dcat.dataSpace.v1.';

/**
 * The one Data Space choice shared by every inventory explorer for a
 * workspace (mode + org). Investigating a single space means hopping
 * between explorers, so the choice is stored once per context — never
 * per page — and every explorer's select reads and writes this value.
 */
export function dataSpaceStorageKey(contextId: string): string {
  return `${STORAGE_PREFIX}${contextId}`;
}

function getStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** All data spaces (null) is the absence of a stored choice, mirroring the other preferences. */
export function loadDataSpacePreference(contextId: string | null | undefined): string | null {
  if (!contextId) return null;
  try {
    const value = getStorage()?.getItem(dataSpaceStorageKey(contextId))?.trim();
    return value && value !== 'all' ? value : null;
  } catch {
    return null;
  }
}

export function saveDataSpacePreference(
  contextId: string | null | undefined,
  value: string | null | undefined,
): void {
  if (!contextId) return;
  try {
    const storage = getStorage();
    if (!storage) return;
    const trimmed = value?.trim();
    if (!trimmed || trimmed === 'all') storage.removeItem(dataSpaceStorageKey(contextId));
    else storage.setItem(dataSpaceStorageKey(contextId), trimmed);
  } catch {
    // Storage full/readonly: keep the in-memory choice only.
  }
}

/**
 * Reads and writes the shared choice for a workspace. `legacyFallback`
 * seeds the choice once when no shared value exists yet (the Lineage
 * page's older per-page preference); it is only consulted on mount and
 * when the workspace changes, never after the user clears the choice.
 */
export function useDataSpacePreference(
  context: WorkspaceContext | null,
  legacyFallback?: string | null,
): readonly [string | null, (value: string | null) => void] {
  const contextId = context?.contextId ?? null;
  const fallback = legacyFallback?.trim() ? legacyFallback.trim() : null;
  const [value, setValue] = useState<string | null>(
    () => loadDataSpacePreference(contextId) ?? fallback,
  );

  useEffect(() => {
    const loaded = loadDataSpacePreference(contextId);
    if (loaded) {
      setValue(loaded);
      return;
    }
    if (fallback) {
      setValue(fallback);
      saveDataSpacePreference(contextId, fallback);
      return;
    }
    setValue(null);
  }, [contextId, fallback]);

  const setPreference = useCallback((next: string | null) => {
    const trimmed = next?.trim();
    setValue(trimmed && trimmed !== 'all' ? trimmed : null);
    saveDataSpacePreference(contextId, next);
  }, [contextId]);

  return [value, setPreference] as const;
}

/**
 * Select options for a family: the org's Data Spaces first (canonical
 * casing and order source), then any extra spaces the family's own rows
 * carry, de-duplicated case-insensitively and sorted. The stored choice
 * therefore stays selectable on every page, even where a family has no
 * rows in that space yet.
 */
export function dataSpaceOptions(
  inventory: Pick<InventorySnapshot, 'dataSpaces'> | null | undefined,
  itemSpaces?: Iterable<string | null | undefined>,
): string[] {
  const byLowercase = new Map<string, string>();
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !byLowercase.has(trimmed.toLowerCase())) {
      byLowercase.set(trimmed.toLowerCase(), trimmed);
    }
  };
  for (const space of inventory?.dataSpaces ?? []) add(space.apiName);
  if (itemSpaces) for (const value of itemSpaces) add(value);
  return [...byLowercase.values()].sort((left, right) => left.localeCompare(right));
}

/** The option matching a stored choice (case-insensitive), or null for "all". */
export function canonicalDataSpace(
  options: readonly string[],
  value: string | null | undefined,
): string | null {
  if (!value?.trim()) return null;
  return options.find((option) => sameName(option, value)) ?? null;
}

/** List-page rule (strict): a chosen space shows only rows attributed to it. */
export function matchesDataSpace(
  itemSpace: string | null | undefined,
  active: string | null | undefined,
): boolean {
  if (!active) return true;
  return sameName(itemSpace, active);
}

/** Lowercase API-name -> Data Space map for one object family; first object wins. */
export function spaceByObjectApiName(
  objects: readonly { apiName: string; dataSpace?: string | null }[],
): Map<string, string | null> {
  const spaces = new Map<string, string | null>();
  for (const object of objects) {
    const key = object.apiName.trim().toLowerCase();
    if (!spaces.has(key)) spaces.set(key, object.dataSpace?.trim() || null);
  }
  return spaces;
}

/**
 * A mapping's Data Space, derived like a stream's: Salesforce fetches
 * mappings per target DMO, so the target's space wins; the source DLO's
 * space is the fallback when the target is absent or unattributed.
 */
export function mappingDataSpace(
  mapping: Pick<DataMapping, 'sourceObject' | 'targetObject'>,
  dmoSpaces: ReadonlyMap<string, string | null>,
  dloSpaces: ReadonlyMap<string, string | null>,
): string | null {
  return dmoSpaces.get(mapping.targetObject.trim().toLowerCase())
    ?? dloSpaces.get(mapping.sourceObject.trim().toLowerCase())
    ?? null;
}

/**
 * Data Action Targets are org-wide in the API (they carry no Data Space),
 * so their spaces are derived from the data actions that name them:
 * target (lowercase) -> the distinct spaces of referencing actions.
 */
export function buildDataActionTargetSpaceMap(
  inventory: Pick<InventorySnapshot, 'dataActions'>,
): Map<string, string[]> {
  const spacesByTarget = new Map<string, string[]>();
  for (const action of inventory.dataActions ?? []) {
    const space = action.dataSpace?.trim();
    if (!space) continue;
    for (const targetName of action.targetNames ?? []) {
      const key = targetName.trim().toLowerCase();
      if (!key) continue;
      const spaces = spacesByTarget.get(key) ?? [];
      if (!spaces.some((entry) => sameName(entry, space))) spaces.push(space);
      spacesByTarget.set(key, spaces);
    }
  }
  return spacesByTarget;
}

export function dataActionTargetDataSpaces(
  inventory: Pick<InventorySnapshot, 'dataActions'>,
  target: { apiName: string },
): string[] {
  return buildDataActionTargetSpaceMap(inventory).get(target.apiName.trim().toLowerCase()) ?? [];
}
