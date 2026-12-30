import type { InventorySnapshot } from '@dcat/core';
import { parseRef, resolveRef } from './citations.ts';
import type { CitableKind } from './citations.ts';
import type { AskResult } from './orchestrator.ts';

const MAX_FOLLOW_UPS = 3;

/** Next questions that fit what a record is. Worded the way the starter questions are. */
const BY_KIND: Partial<Record<CitableKind, (label: string) => string[]>> = {
  transform: (label) => [`Which fields does ${label} produce?`, `What depends on ${label}?`],
  dmo: (label) => [`Where does ${label} get its data?`, `What would break if I change ${label}?`],
  dlo: (label) => [`What uses ${label}?`, `Where does ${label} come from?`],
  insight: (label) => [`What uses ${label}?`],
  segment: (label) => [`Where is ${label} activated?`],
  stream: (label) => [`What depends on ${label}?`],
};

/**
 * Next questions, worked out in code from what the answer actually looked at. No model call: it costs
 * nothing, and it cannot suggest something the org does not have, because every name comes from a record
 * that resolves in the snapshot. A question already asked in this conversation is not offered again.
 */
export function suggestFollowUps(result: AskResult, inventory: InventorySnapshot | null, alreadyAsked: readonly string[] = []): string[] {
  if (!inventory || !result.grounded || result.stoppedBy === 'refusal') return [];
  const asked = new Set([...alreadyAsked, result.question].map((text) => text.trim().toLowerCase()));
  const suggestions: string[] = [];
  const offer = (text: string) => {
    const key = text.toLowerCase();
    if (!asked.has(key) && !suggestions.some((entry) => entry.toLowerCase() === key)) suggestions.push(text);
  };

  const used = new Set(result.trace.filter((entry) => !entry.isError).map((entry) => entry.name));
  // A broad look leads to the narrower ones.
  if (used.has('org_overview') && !used.has('health_check')) offer('What looks broken, stale or unused?');
  if (used.has('health_check') && !used.has('analyze_impact')) offer('Which of these matters most?');

  const seen = new Set<string>();
  for (const entry of result.trace) {
    if (entry.isError) continue;
    for (const evidence of entry.evidence) {
      const ref = parseRef(evidence);
      if (!ref || seen.has(evidence.toLowerCase())) continue;
      seen.add(evidence.toLowerCase());
      const resolved = resolveRef(inventory, ref);
      const make = BY_KIND[ref.kind];
      if (!resolved || !make) continue;
      for (const text of make(resolved.label)) offer(text);
    }
    if (suggestions.length >= MAX_FOLLOW_UPS * 2) break;
  }
  // The first record looked at is usually what the question was about, so its questions come first.
  return suggestions.slice(0, MAX_FOLLOW_UPS);
}
