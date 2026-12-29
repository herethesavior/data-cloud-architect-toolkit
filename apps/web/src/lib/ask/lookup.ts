import type { InventorySnapshot } from '@dcat/core';
import { buildCommandResults, filterCommandResults } from '../commandSearch.ts';
import type { CommandResult, CommandResultKind } from '../commandSearch.ts';
import { formatRef, resolveRef } from './citations.ts';
import type { CitableKind } from './citations.ts';

/**
 * Name resolution shared by every tool. Models pass what the user said ("order items",
 * "Enrich Order Items", "orderitem_dmo") as often as an exact API name. Resolving that
 * here, and answering a miss with "did you mean", saves the whole round trip a bare
 * "not found" would cost, which is the most expensive thing a tool can do.
 */

const SUFFIXES = /(__dlm|__dll|__dtm|__cio|__c)$/i;

/** Lowercase letters and digits only, without Salesforce object suffixes, so spellings compare equal. */
export function squash(value: string | null | undefined): string {
  return (value ?? '').trim().replace(SUFFIXES, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export const KIND_FOR_RESULT: Partial<Record<CommandResultKind, CitableKind>> = {
  dlo: 'dlo',
  dmo: 'dmo',
  transform: 'transform',
  insight: 'insight',
  segment: 'segment',
  stream: 'stream',
  'data-graph': 'data-graph',
  'identity-resolution': 'identity-resolution',
  activation: 'activation',
};

const indexes = new WeakMap<InventorySnapshot, CommandResult[]>();
/** The search index is built once per snapshot, not once per tool call. */
export function indexFor(inventory: InventorySnapshot): CommandResult[] {
  let index = indexes.get(inventory);
  if (!index) {
    index = buildCommandResults(inventory);
    indexes.set(inventory, index);
  }
  return index;
}

/** Salesforce suffixes appear on nearly every name, so they say nothing about which record is meant. */
const SUFFIX_WORDS = new Set(['dll', 'dlm', 'dtm', 'cio']);

function words(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])].filter((word) => !SUFFIX_WORDS.has(word));
}

/**
 * Ranked matches for a query, optionally limited to some kinds. An exact phrase match wins;
 * otherwise records matching more of the query's words come first, so "order item transform"
 * still finds "Enrich Order Items".
 */
export function searchObjects(inventory: InventorySnapshot, query: string, kinds?: readonly CommandResultKind[], limit = 10): CommandResult[] {
  const pool = kinds ? indexFor(inventory).filter((result) => kinds.includes(result.kind)) : indexFor(inventory);
  const direct = filterCommandResults(pool, query);
  if (direct.length > 0 || !query.trim()) return direct.slice(0, limit);
  const tokens = words(query);
  if (tokens.length < 2) return [];
  return pool
    .map((result) => {
      const haystack = `${result.label} ${result.apiName} ${result.searchText ?? ''}`.toLowerCase();
      return { result, hits: tokens.filter((token) => haystack.includes(token)).length };
    })
    .filter((entry) => entry.hits >= Math.max(1, Math.ceil(tokens.length / 2)))
    .sort((a, b) => b.hits - a.hits || a.result.apiName.localeCompare(b.result.apiName))
    .slice(0, limit)
    .map((entry) => entry.result);
}

export interface Named {
  apiName: string;
  label?: string | null;
}

/**
 * Find one record by API name, label, or a spelling of either. Only an unambiguous match
 * counts: two records that both fit return no match and are offered as alternatives instead.
 */
export function resolveNamed<T extends { apiName: string }>(
  items: readonly T[],
  name: string,
  labelOf: (item: T) => string | null | undefined = (item) => (item as { label?: string | null }).label,
  /** Accept a single partial-word match. Off for fields, where a quiet wrong pick would change the answer. */
  autoPick = true,
): { match: T | null; candidates: T[] } {
  const wanted = name.trim();
  if (!wanted) return { match: null, candidates: [] };
  const lower = wanted.toLowerCase();
  const exact = items.find((item) => item.apiName.toLowerCase() === lower);
  if (exact) return { match: exact, candidates: [] };
  const byLabel = items.filter((item) => (labelOf(item) ?? '').trim().toLowerCase() === lower);
  if (byLabel.length === 1) return { match: byLabel[0]!, candidates: [] };
  const squashed = squash(wanted);
  if (squashed) {
    const same = items.filter((item) => squash(item.apiName) === squashed || squash(labelOf(item)) === squashed);
    if (same.length === 1) return { match: same[0]!, candidates: [] };
    if (same.length > 1) return { match: null, candidates: same.slice(0, 4) };
  }
  if (byLabel.length > 1) return { match: null, candidates: byLabel.slice(0, 4) };
  const tokens = words(wanted);
  const near = tokens.length === 0 ? [] : items.filter((item) => {
    const haystack = `${item.apiName} ${labelOf(item) ?? ''}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
  return near.length === 1 && autoPick ? { match: near[0]!, candidates: [] } : { match: null, candidates: near.slice(0, 4) };
}

/** `ref (label)` entries for the closest records, to put in a miss so the model can retry correctly. */
export function suggestionsFor(inventory: InventorySnapshot, query: string, kinds?: readonly CommandResultKind[], limit = 3): string[] {
  return searchObjects(inventory, query, kinds, limit).flatMap((result) => {
    const kind = KIND_FOR_RESULT[result.kind];
    const resolved = kind ? resolveRef(inventory, { kind, apiName: result.apiName }) : null;
    return resolved ? [`${formatRef(resolved.ref)} (${result.label})`] : [];
  });
}

/** "Nothing named X. Did you mean: ...?", or the plain miss when nothing is close. */
export function missMessage(inventory: InventorySnapshot, what: string, query: string, kinds?: readonly CommandResultKind[], candidates: readonly Named[] = []): string {
  const fromCandidates = candidates.map((candidate) => `${candidate.apiName}${candidate.label ? ` (${candidate.label})` : ''}`);
  const similar = fromCandidates.length > 0 ? fromCandidates : suggestionsFor(inventory, query, kinds);
  return similar.length > 0
    ? `No ${what} named "${query}". Did you mean: ${similar.join('; ')}? Retry with the exact name.`
    : `No ${what} named "${query}" in this snapshot. It may be absent or not loaded.`;
}

/** Field names on an object that resemble a query, for a "did you mean" on a missing field. */
export function similarFields(fields: readonly { apiName: string; label?: string | null }[], query: string, limit = 5): string[] {
  const wanted = squash(query);
  if (!wanted) return [];
  return fields
    .filter((field) => {
      const name = squash(field.apiName);
      const label = squash(field.label);
      return name.includes(wanted) || (name.length >= 4 && wanted.includes(name)) || (label !== '' && label.includes(wanted));
    })
    .slice(0, limit)
    .map((field) => field.apiName);
}
