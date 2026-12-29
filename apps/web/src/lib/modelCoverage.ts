import type { InventorySnapshot } from '@dcat/core';

export interface DmoCoverage {
  apiName: string;
  label: string;
  /** Fields on the model object that at least one mapping writes to. */
  mapped: number;
  total: number;
  /** 0 to 1. */
  share: number;
}

export interface ModelCoverage {
  rows: DmoCoverage[];
  mapped: number;
  total: number;
  /** Model objects that have fields but no mapping at all (their data may arrive another way). */
  withoutMapping: number;
}

const lower = (value: string | null | undefined) => (value ?? '').toLowerCase();

/**
 * How much of each model object is fed by a mapping. Only objects with at
 * least one mapping are scored, because Data Cloud skips mapping lookups for
 * unused standard objects, so "no mappings" there means "not looked at", not
 * "empty". The least covered objects come first.
 */
export function computeModelCoverage(inventory: InventorySnapshot): ModelCoverage {
  const mappedFields = new Map<string, Set<string>>();
  for (const mapping of inventory.mappings) {
    const key = lower(mapping.targetObject);
    const set = mappedFields.get(key) ?? new Set<string>();
    for (const link of mapping.fieldMappings) set.add(lower(link.targetField));
    mappedFields.set(key, set);
  }

  const rows: DmoCoverage[] = [];
  let withoutMapping = 0;
  for (const dmo of inventory.dmos) {
    if (dmo.fields.length === 0) continue;
    const targets = mappedFields.get(lower(dmo.apiName));
    if (!targets) {
      withoutMapping += 1;
      continue;
    }
    const mapped = dmo.fields.filter((field) => targets.has(lower(field.apiName))).length;
    rows.push({
      apiName: dmo.apiName,
      label: dmo.label?.trim() || dmo.apiName,
      mapped,
      total: dmo.fields.length,
      share: mapped / dmo.fields.length,
    });
  }
  rows.sort((a, b) => a.share - b.share || b.total - a.total || a.label.localeCompare(b.label));
  return {
    rows,
    mapped: rows.reduce((sum, row) => sum + row.mapped, 0),
    total: rows.reduce((sum, row) => sum + row.total, 0),
    withoutMapping,
  };
}
