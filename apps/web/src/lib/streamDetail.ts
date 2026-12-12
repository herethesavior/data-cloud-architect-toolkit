import type { DataStream, InventorySnapshot } from '@dcat/core';
import { sameName, safeDateText } from './inventory.ts';

/** Stream payloads are free-form; never render a blank as if it were data. */
export function streamValue(value: string | null | undefined, fallback = 'Not provided'): string {
  return value && value.trim() ? value : fallback;
}

/** Invalid source timestamps are shown verbatim instead of "Invalid Date". */
export function streamDateText(value: string | null | undefined): string {
  return safeDateText(value);
}

/**
 * Prefer a data space returned with the stream itself. Older payloads omit it,
 * so fall back to the named target DLO only when it is in the same snapshot.
 */
export function streamDataSpace(inventory: InventorySnapshot, stream: DataStream): string | null {
  const direct = stream.dataSpace?.trim();
  if (direct) return direct;
  if (!stream.targetDlo) return null;
  return inventory.dlos.find((dlo) => sameName(dlo.apiName, stream.targetDlo))
    ?.dataSpace ?? null;
}

export function streamTargetKnown(inventory: InventorySnapshot, stream: DataStream): boolean {
  return Boolean(stream.targetDlo && inventory.dlos.some(
    (dlo) => sameName(dlo.apiName, stream.targetDlo),
  ));
}

/**
 * Search includes only fields present on the stream or joined from inventory.
 * `resolvedDataSpace` lets bulk callers pass a value resolved from a
 * prebuilt DLO-space map instead of paying a linear `find` per stream;
 * omitted, it is resolved exactly as before.
 */
export function streamSearchValues(
  inventory: InventorySnapshot,
  stream: DataStream,
  resolvedDataSpace?: string | null,
): string[] {
  return [
    streamValue(stream.label, ''),
    stream.apiName,
    streamValue(stream.sourceConnector, ''),
    streamValue(stream.sourceConnectorLabel, ''),
    streamValue(stream.sourceConnectionLabel, ''),
    streamValue(stream.sourceConnectionName, ''),
    streamValue(stream.targetDlo, ''),
    streamValue(stream.status, ''),
    streamValue(stream.refreshMetadata, ''),
    (resolvedDataSpace !== undefined ? resolvedDataSpace : streamDataSpace(inventory, stream)) ?? '',
    stream.provenance.sourceEndpoint,
    stream.provenance.apiVersion,
    stream.provenance.confidence,
  ].filter(Boolean);
}

/** A stable row key that still distinguishes duplicate API names from different sources. */
export function streamRowKey(stream: DataStream): string {
  return [stream.apiName, stream.sourceConnector ?? '', stream.targetDlo ?? ''].join('|');
}

/**
 * Resolve a stream focus value, which may be a plain API name or a
 * `apiName|connector|target` key with empty segments for unknown parts
 * (link producers recover whichever segments their edge carried). When a
 * key carries connector/target segments but nothing matches them, return
 * null rather than opening a same-named stream the link did not name.
 */
export function findStreamForFocus(streams: readonly DataStream[], focusApiName: string): DataStream | null {
  if (!focusApiName.includes('|')) {
    return streams.find((stream) => sameName(stream.apiName, focusApiName)) ?? null;
  }
  const [apiName = '', connector = '', target = ''] = focusApiName.split('|');
  const exact = streams.find((stream) => sameName(stream.apiName, apiName)
    && (!connector || sameName(stream.sourceConnector, connector))
    && (!target || sameName(stream.targetDlo, target)));
  if (exact) return exact;
  if (connector || target) return null;
  return streams.find((stream) => sameName(stream.apiName, apiName)) ?? null;
}
