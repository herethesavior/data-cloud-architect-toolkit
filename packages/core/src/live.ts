import type {
  CalculatedInsight,
  DataLakeObject,
  DataMapping,
  DataModelObject,
  DataStream,
  RelationshipEdge,
  Segment,
} from './domain.ts';

/**
 * Live metadata lookups: one named Data 360 object read straight from the org
 * while the inventory snapshot is still loading. Every kind is a GET-only
 * metadata read (no records), projected through the same allowlist normalizers
 * as the inventory, so a live row has exactly the shape and masking of a
 * snapshot row.
 */
export const LIVE_KINDS = [
  'dmo',
  'dlo',
  'stream',
  'insight',
  'segment',
  'mappings-for-dmo',
  'relationships',
] as const;

export type LiveKind = (typeof LIVE_KINDS)[number];

export function isLiveKind(value: unknown): value is LiveKind {
  return typeof value === 'string' && (LIVE_KINDS as readonly string[]).includes(value);
}

/**
 * `ok`: found. `not-found`/`forbidden`/`unsupported` are answers about the
 * org, not failures: the object is absent, the user may not read it, or the
 * org does not offer that feature.
 */
export type LiveLookupStatus = 'ok' | 'not-found' | 'forbidden' | 'unsupported';

export type LiveItem = DataModelObject | DataLakeObject | DataStream | CalculatedInsight | Segment;

export interface LiveLookupResponse {
  kind: LiveKind;
  name: string;
  source: 'live';
  status: LiveLookupStatus;
  apiVersion: string | null;
  retrievedAt: string;
  /** The object, for dmo / dlo / stream / insight / segment. */
  item?: LiveItem;
  /** Mappings or relationships of a DMO. */
  items?: DataMapping[] | RelationshipEdge[];
  /** True when fields, mappings or relationships were cut to stay small. */
  truncated: boolean;
  /** One plain sentence for a non-ok status. */
  message?: string;
}

/** Hard caps so one lookup can never become a large payload. */
export const LIVE_LIMITS = {
  fields: 300,
  mappings: 50,
  fieldMappingsPerMapping: 200,
  relationships: 200,
  /** Serialized size ceiling for one response. */
  bytes: 128 * 1024,
} as const;
