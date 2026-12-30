import type { InventorySnapshot } from '@dcat/core';
import type { FocusKind, FocusObject } from '../objectDetail.ts';
import { sameName } from '../inventory.ts';
import { streamRowKey } from '../streamDetail.ts';
import { liveRecordKey } from './live.ts';
import type { LiveRecord } from './live.ts';

/**
 * Evidence references: `kind:apiName`. Tools hand these to the model and the
 * model cites them as `[[kind:apiName]]`. A citation is only shown as a link
 * when it was returned by a tool in this very answer AND still resolves to a
 * record in the snapshot, so the assistant cannot point a user at something it
 * invented.
 */

export const CITABLE_KINDS = [
  'dlo', 'dmo', 'transform', 'insight', 'segment', 'stream', 'data-graph', 'identity-resolution', 'activation',
] as const;

export type CitableKind = (typeof CITABLE_KINDS)[number];

export interface EvidenceRef {
  kind: CitableKind;
  apiName: string;
}

const KIND_SET = new Set<string>(CITABLE_KINDS);

export function formatRef(ref: EvidenceRef): string {
  return `${ref.kind}:${ref.apiName}`;
}

export function parseRef(value: string): EvidenceRef | null {
  const trimmed = value.trim();
  const colon = trimmed.indexOf(':');
  if (colon <= 0) return null;
  const kind = trimmed.slice(0, colon).trim().toLowerCase();
  const apiName = trimmed.slice(colon + 1).trim();
  if (!KIND_SET.has(kind) || !apiName || apiName.length > 200) return null;
  return { kind: kind as CitableKind, apiName };
}

/** The canonical record a reference points at, or null when the snapshot has no such record. */
export function resolveRef(inventory: InventorySnapshot, ref: EvidenceRef): { ref: EvidenceRef; label: string; focus: FocusObject } | null {
  const named = <T extends { apiName: string; label?: string | null }>(rows: readonly T[] | undefined) =>
    (rows ?? []).find((row) => sameName(row.apiName, ref.apiName));
  switch (ref.kind) {
    case 'dlo':
    case 'dmo': {
      const row = named(ref.kind === 'dlo' ? inventory.dlos : inventory.dmos);
      return row ? { ref: { kind: ref.kind, apiName: row.apiName }, label: row.label?.trim() || row.apiName, focus: { kind: ref.kind, apiName: row.apiName } } : null;
    }
    case 'transform': {
      const row = named(inventory.dataTransforms);
      return row ? { ref: { kind: 'transform', apiName: row.apiName }, label: row.label?.trim() || row.apiName, focus: { kind: 'transform', apiName: row.apiName } } : null;
    }
    case 'insight': {
      const row = named(inventory.calculatedInsights);
      return row ? { ref: { kind: 'insight', apiName: row.apiName }, label: row.label?.trim() || row.apiName, focus: { kind: 'insight', apiName: row.apiName } } : null;
    }
    case 'segment': {
      const row = (inventory.segments ?? []).find((segment) => sameName(segment.apiName, ref.apiName));
      return row ? { ref: { kind: 'segment', apiName: row.apiName }, label: row.displayName?.trim() || row.apiName, focus: { kind: 'segment', apiName: row.apiName } } : null;
    }
    case 'stream': {
      const row = inventory.dataStreams.find((stream) => sameName(stream.apiName, ref.apiName));
      return row ? { ref: { kind: 'stream', apiName: row.apiName }, label: row.label?.trim() || row.apiName, focus: { kind: 'stream', apiName: streamRowKey(row) } } : null;
    }
    case 'data-graph': {
      const row = (inventory.dataGraphs ?? []).find((graph) => sameName(graph.developerName, ref.apiName));
      return row ? { ref: { kind: 'data-graph', apiName: row.developerName }, label: row.developerName, focus: { kind: 'data-graph', apiName: row.developerName } } : null;
    }
    case 'identity-resolution': {
      // The search index and Audiences deep links key a ruleset by this same fallback chain.
      const key = (ruleset: { rulesetId?: string | null; id?: string | null; label?: string | null }) => ruleset.rulesetId ?? ruleset.id ?? ruleset.label ?? '';
      const row = (inventory.identityResolutions ?? []).find((ruleset) => sameName(key(ruleset), ref.apiName));
      return row ? { ref: { kind: 'identity-resolution', apiName: key(row) }, label: row.label?.trim() || key(row), focus: { kind: 'identity-resolution', apiName: key(row) } } : null;
    }
    case 'activation': {
      const row = (inventory.activations ?? []).find((activation) =>
        sameName(activation.developerName, ref.apiName) || sameName(activation.name, ref.apiName));
      const apiName = row?.developerName ?? row?.name;
      return row && apiName ? { ref: { kind: 'activation', apiName }, label: row.name?.trim() || apiName, focus: { kind: 'activation', apiName } } : null;
    }
  }
}

export interface AnswerSegment {
  type: 'text' | 'citation' | 'unverified';
  text: string;
  /** Present for a verified citation the snapshot can open. */
  focus?: FocusObject;
  /**
   * A verified citation to a record that was read live from the org and is not
   * in the snapshot yet, so there is no page to open until loading catches up.
   */
  live?: boolean;
  /** The record a live citation points at, so the page can open it once the snapshot has caught up. */
  liveRef?: EvidenceRef;
}

export interface CitationReport {
  segments: AnswerSegment[];
  verified: number;
  /** Cited references that were not evidence from this answer or do not exist. They stay visible, marked unverified. */
  rejected: string[];
}

const CITATION = /\[\[([^\]\n]{1,260})\]\]/g;

/**
 * Split an answer into text and citations. A citation that cannot be verified is
 * never shown as a link; it stays in the text, visibly marked unverified, so the
 * sentence is not silently rewritten and the reader can see the claim has no
 * backing record.
 */
export function verifyCitations(
  answer: string,
  inventory: InventorySnapshot,
  evidence: ReadonlySet<string>,
  live?: ReadonlyMap<string, LiveRecord>,
): CitationReport {
  const segments: AnswerSegment[] = [];
  const rejected: string[] = [];
  let verified = 0;
  let cursor = 0;

  for (const match of answer.matchAll(CITATION)) {
    const index = match.index ?? 0;
    if (index > cursor) segments.push({ type: 'text', text: answer.slice(cursor, index) });
    cursor = index + match[0].length;

    const ref = parseRef(match[1]!);
    const resolved = ref ? resolveRef(inventory, ref) : null;
    const wasEvidence = resolved ? evidence.has(formatRef(resolved.ref).toLowerCase()) : false;
    // A record read live is not in the snapshot yet. It is still real, but only when a tool in this
    // very answer returned it: the live map and the evidence set must both know it.
    const liveRecord = !resolved && ref ? live?.get(liveRecordKey(ref.kind, ref.apiName)) : undefined;
    if (resolved && wasEvidence) {
      verified += 1;
      segments.push({ type: 'citation', text: resolved.label, focus: resolved.focus });
    } else if (liveRecord && evidence.has(evidenceKey(liveRecord))) {
      verified += 1;
      segments.push({ type: 'citation', text: liveRecord.label, live: true, liveRef: { kind: liveRecord.kind, apiName: liveRecord.apiName } });
    } else {
      rejected.push(match[1]!.trim());
      segments.push({ type: 'unverified', text: match[1]!.trim() });
    }
  }
  if (cursor < answer.length) segments.push({ type: 'text', text: answer.slice(cursor) });
  return { segments, verified, rejected };
}

/** Evidence sets compare case-insensitively on the canonical `kind:apiName`. */
export function evidenceKey(ref: EvidenceRef): string {
  return formatRef(ref).toLowerCase();
}

export type { FocusKind };
