import type { LiveItem, LiveKind, LiveLookupStatus } from '@dcat/core';
import { safeErrorMessage } from '@dcat/salesforce-cli';
import { classifyRestFailure, extractHttpStatus } from './capabilities.ts';
import type { NormalizeContext, NormalizedCollection } from './normalize.ts';
import {
  isRecord,
  normalizeCalculatedInsights,
  normalizeDataStreams,
  normalizeDlos,
  normalizeDmos,
  normalizeSegments,
} from './normalize.ts';

/** The kinds that read one named object (the other two kinds read lists for a DMO). */
export type SingleObjectKind = Extract<LiveKind, 'dmo' | 'dlo' | 'stream' | 'insight' | 'segment'>;

const NAME_KEYS = ['apiName', 'name', 'developerName', 'objectName'] as const;

function hasOwnName(raw: Record<string, unknown>): boolean {
  return NAME_KEYS.some((key) => typeof raw[key] === 'string' && raw[key].trim().length > 0);
}

/**
 * A single-object GET comes back in one of two shapes, verified against a real
 * org: the object itself (DMO, stream, insight) or a one-item collection
 * (DLO `{dataLakeObjects:[…]}`, segment `{segments:[…]}`).
 *
 * The object itself must be wrapped as `[raw]` before it reaches a collection
 * normalizer. `extractCollection` would otherwise read an array *inside* the
 * object (a DMO's `relationships`, say) as the collection and return those
 * rows as if they were DMOs.
 */
export function asNormalizerInput(raw: unknown): unknown {
  return isRecord(raw) && hasOwnName(raw) ? [raw] : raw;
}

function normalizerFor(
  kind: SingleObjectKind,
): (raw: unknown, context: NormalizeContext) => NormalizedCollection<LiveItem> {
  switch (kind) {
    case 'dmo': return normalizeDmos;
    case 'dlo': return normalizeDlos;
    case 'stream': return normalizeDataStreams;
    case 'insight': return normalizeCalculatedInsights;
    case 'segment': return normalizeSegments;
  }
}

/**
 * Project one object through the same allowlist normalizer the inventory uses,
 * so a live row has exactly the shape and masking of a snapshot row. Returns
 * null when the response holds no object with the requested name: a server
 * that answers with some other object must never be passed off as the one the
 * caller asked for.
 */
export function normalizeSingleObject(
  kind: SingleObjectKind,
  raw: unknown,
  context: NormalizeContext,
  name: string,
): LiveItem | null {
  const wanted = name.trim().toLowerCase();
  const { items } = normalizerFor(kind)(asNormalizerInput(raw), context);
  return items.find((item) => item.apiName.toLowerCase() === wanted) ?? null;
}

/**
 * Turn a failed read into an answer about the org. A named object that the
 * endpoint cannot find is `not-found` (it does not exist, or is not visible),
 * which is different from a feature that is switched off for the whole org.
 */
export function classifyLiveFailure(error: unknown): { status: Exclude<LiveLookupStatus, 'ok'> | 'error'; message: string } {
  const message = safeErrorMessage(error);
  const failure = classifyRestFailure(extractHttpStatus(message), message);
  if (failure.status === 'forbidden') return { status: 'forbidden', message: failure.message };
  if (failure.status === 'unsupported') {
    const featureOff = /FUNCTIONALITY_NOT_ENABLED|not\s+(?:currently\s+)?enabled|unknown endpoint/i.test(message);
    return featureOff
      ? { status: 'unsupported', message: failure.message }
      : { status: 'not-found', message: 'The org did not return an object with that name. It may not exist, may sit in a data space this lookup does not search, or may not be visible to this user.' };
  }
  return { status: 'error', message: failure.message };
}
