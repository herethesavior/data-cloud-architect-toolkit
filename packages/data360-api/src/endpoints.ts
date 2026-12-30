import { isValidTransformId, type OptionalFamily, type ResourceFamily } from '@dcat/core';
import { CliError } from '@dcat/salesforce-cli';
import { API_VERSION_PATTERN, VERSIONS_PATH } from './versions.ts';

/** Version-independent path catalog. Candidate families must still be probed per org. */
export const DATA360_ENDPOINT_REGISTRY: Record<ResourceFamily, string> = {
  'data-spaces': '/ssot/data-spaces',
  dlos: '/ssot/data-lake-objects',
  dmos: '/ssot/data-model-objects',
  mappings: '/ssot/data-model-object-mappings',
  'data-streams': '/ssot/data-streams',
  'data-transforms': '/ssot/data-transforms',
  'calculated-insights': '/ssot/calculated-insights',
  segments: '/ssot/segments',
  activations: '/ssot/activations',
  'activation-targets': '/ssot/activation-targets',
  'identity-resolutions': '/ssot/identity-resolutions',
  'data-graphs': '/ssot/data-graphs/metadata',
  'data-actions': '/ssot/data-actions',
  'data-action-targets': '/ssot/data-action-targets',
};

/**
 * Measured page sizes (see BUILD-PLAN Phase A): expected cost stays near the
 * 3.6 s CLI floor, responses stay well below the 2 MB CLI output cap, and a
 * family that still overflows steps down a fixed ladder instead of failing.
 * DMOs have no next-page URL, so DCAT walks bounded offsets instead.
 */
export const DATA_SPACE_PAGE_SIZE = 100;
export const DLO_PAGE_SIZE = 20;
export const DATA_STREAM_PAGE_SIZE = 10;
export const DMO_PAGE_SIZE = 25;

/** Small pages expose transforms individually while staying below the documented maximum of 20. */
export const DATA_TRANSFORM_PAGE_SIZE = 5;

/** Shrink ladders: on OUTPUT_LIMIT (or a timeout where noted) retry the same offset one rung down. */
export const DATA_SPACE_PAGE_LADDER = [100, 25, 5] as const;
export const DLO_PAGE_LADDER = [20, 10, 5, 2, 1] as const;
export const DMO_PAGE_LADDER = [25, 10, 5, 1] as const;
export const DATA_STREAM_PAGE_LADDER = [10, 5, 2, 1] as const;
export const DATA_TRANSFORM_PAGE_LADDER = [5, 2, 1] as const;
export const RELATIONSHIP_PAGE_LADDER = [200, 100, 50, 25, 10] as const;

/** Calculated Insights paginate by `batchSize` (spec max 200); 50 stays well under the output cap. */
export const CALCULATED_INSIGHT_PAGE_SIZE = 50;
export const CALCULATED_INSIGHT_PAGE_LADDER = [50, 25, 10, 1] as const;

/**
 * Deferred-family page sizes, measured against the verified row sizes:
 * segments average 2.7 KB/row (largest 5.5 KB), activations 1.1 KB, targets
 * 0.6 KB, so 50 rows stays far below the 2 MB CLI output cap even on the
 * largest rows. Identity Resolution, Data Graphs, Data Actions, and Data
 * Action Targets have no usable paging (none, or ignored by the server), so
 * they define no page size.
 */
export const SEGMENT_PAGE_SIZE = 50;
export const ACTIVATION_PAGE_SIZE = 50;
export const ACTIVATION_TARGET_PAGE_SIZE = 50;

/** Shrink ladders: on OUTPUT_LIMIT (or a timeout where noted) retry the same offset one rung down. */
export const SEGMENT_PAGE_LADDER = [50, 25, 10, 5, 1] as const;
export const ACTIVATION_PAGE_LADDER = [50, 25, 10, 1] as const;
export const ACTIVATION_TARGET_PAGE_LADDER = [50, 25, 10, 1] as const;

/** Data Graph metadata has no paging; one call per data space may carry ~23 KB per graph. */
export const DATA_GRAPH_MAX_OUTPUT_BYTES = 8_000_000;

/**
 * The list endpoint defaults to the Big filter group, which includes full
 * transform definitions. Medium keeps inventory fields without pulling those
 * potentially multi-megabyte graphs through Salesforce CLI. Orgs whose Medium
 * payloads still exceed the CLI output cap step down the Medium ladder and
 * read a single oversized row once as Small (see DATA_TRANSFORM_PAGE_LADDER).
 */
export const DATA_TRANSFORM_FILTER_GROUP = 'Medium';
export const DATA_TRANSFORM_COMPACT_FILTER_GROUP = 'Small';
export const DATA_TRANSFORM_COMPACT_PAGE_SIZE = 1;

/**
 * Verified upper bound for the per-DMO relationship subresource. Relationship
 * latency is flat with page size, so fewer, larger pages are strictly better.
 */
export const RELATIONSHIP_PAGE_SIZE = 500;
export const RELATIONSHIP_REQUEST_PAGE_SIZE = 200;

const DMO_DEVELOPER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;
const DATASPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const CONNECTOR_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

export function isValidDmoDeveloperName(name: string): boolean {
  return DMO_DEVELOPER_NAME_PATTERN.test(name.trim());
}

export function isValidConnectorType(type: string): boolean {
  return CONNECTOR_TYPE_PATTERN.test(type.trim());
}

export function isValidDataspace(dataspace?: string | null): boolean {
  const trimmed = dataspace?.trim();
  return !trimmed || DATASPACE_PATTERN.test(trimmed);
}

/** Guard the developer name before it becomes a path segment. */
export function validateDmoDeveloperName(name: string): string {
  const trimmed = name.trim();
  if (!isValidDmoDeveloperName(trimmed)) {
    throw new CliError('INVALID_ARGUMENT', 'The DMO developer name contains unsupported characters.');
  }
  return trimmed;
}

export function buildData360Path(family: ResourceFamily, apiVersion: string): string {
  if (!API_VERSION_PATTERN.test(apiVersion)) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid API version was supplied by the version adapter.');
  }
  return `services/data/v${apiVersion}${DATA360_ENDPOINT_REGISTRY[family]}`;
}

/** Families whose list endpoints paginate by offset rather than a next-page token. */
export function offsetPageSizeFor(family: ResourceFamily | OptionalFamily): number | null {
  if (family === 'dmos') return DMO_PAGE_SIZE;
  if (family === 'data-transforms') return DATA_TRANSFORM_PAGE_SIZE;
  if (family === 'segments') return SEGMENT_PAGE_SIZE;
  if (family === 'activations') return ACTIVATION_PAGE_SIZE;
  if (family === 'activation-targets') return ACTIVATION_TARGET_PAGE_SIZE;
  return null;
}

/** Derive the real page size from a cursor path so compact pages stay compact. */
export function pageSizeForPath(family: ResourceFamily | OptionalFamily, path: string): number | null {
  const configured = offsetPageSizeFor(family);
  if (configured === null) return null;
  try {
    const params = new URL(path, 'https://dcat.local').searchParams;
    for (const param of ['limit', 'batchSize']) {
      const value = Number(params.get(param));
      if (Number.isSafeInteger(value) && value >= 1) return value;
    }
  } catch {
    // A malformed path keeps the family's configured size.
  }
  return configured;
}

/** First-page sizes for families that follow the server's own continuation URLs. */
const FIRST_PAGE_SIZE: Partial<Record<ResourceFamily, number>> = {
  'data-spaces': DATA_SPACE_PAGE_SIZE,
  dlos: DLO_PAGE_SIZE,
  'data-streams': DATA_STREAM_PAGE_SIZE,
};

/** Initial request path for a family. Offset-paginated families start at page zero. */
export function buildFamilyPath(family: ResourceFamily, apiVersion: string): string {
  if (family === 'dmos') {
    return `${buildData360Path(family, apiVersion)}?limit=${DMO_PAGE_SIZE}&offset=0`;
  }
  if (family === 'data-transforms') return buildDataTransformPath(apiVersion, 0);
  // The spec requires `offset`; later pages follow the server's nextPageUrl,
  // which carries offset plus an opaque pageToken.
  if (family === 'calculated-insights') {
    return `${buildData360Path(family, apiVersion)}?batchSize=${CALCULATED_INSIGHT_PAGE_SIZE}&offset=0`;
  }
  if (family === 'segments') {
    return `${buildData360Path(family, apiVersion)}?batchSize=${SEGMENT_PAGE_SIZE}&offset=0`;
  }
  if (family === 'activations') {
    return `${buildData360Path(family, apiVersion)}?batchSize=${ACTIVATION_PAGE_SIZE}&offset=0`;
  }
  if (family === 'activation-targets') {
    return `${buildData360Path(family, apiVersion)}?batchSize=${ACTIVATION_TARGET_PAGE_SIZE}&offset=0`;
  }
  const firstPageSize = FIRST_PAGE_SIZE[family];
  const base = buildData360Path(family, apiVersion);
  return firstPageSize === undefined ? base : `${base}?limit=${firstPageSize}`;
}

/**
 * Minimal count probe for families whose verified REST responses expose a
 * global `totalSize`. DMOs have no envelope total, and mapping/relationship
 * lookups are per-DMO calls with no global count endpoint.
 */
export function buildExpectedCountPath(family: ResourceFamily, apiVersion: string): string | null {
  if (family === 'dmos' || family === 'mappings') return null;
  if (family === 'calculated-insights') {
    return `${buildData360Path(family, apiVersion)}?batchSize=1&offset=0`;
  }
  if (family === 'segments') {
    return `${buildData360Path(family, apiVersion)}?batchSize=1&offset=0`;
  }
  if (family === 'activations' || family === 'activation-targets') {
    return `${buildData360Path(family, apiVersion)}?batchSize=1&offset=0`;
  }
  // No-paging families have no safe count probe: sending limit/batchSize
  // would send a parameter their contract must never receive.
  if (family === 'identity-resolutions' || family === 'data-graphs'
    || family === 'data-actions' || family === 'data-action-targets') {
    return null;
  }
  // A count probe contains no rows, but a Medium transform can still be large
  // enough to trip the CLI output cap. Small is sufficient for `totalSize`.
  if (family === 'data-transforms') return buildDataTransformPath(apiVersion, 0, true);
  const path = buildFamilyPath(family, apiVersion);
  try {
    const url = new URL(path, 'https://dcat.local');
    url.searchParams.set('limit', '1');
    return `${url.pathname.replace(/^\//, '')}${url.search}`;
  } catch {
    return `${path}${path.includes('?') ? '&' : '?'}limit=1`;
  }
}

export function buildDmoPath(apiVersion: string, offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid DMO offset was supplied.');
  }
  return `${buildData360Path('dmos', apiVersion)}?limit=${DMO_PAGE_SIZE}&offset=${offset}`;
}

export function buildDataTransformPath(apiVersion: string, offset = 0, compact = false): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid Data Transform offset was supplied.');
  }
  const filterGroup = compact ? DATA_TRANSFORM_COMPACT_FILTER_GROUP : DATA_TRANSFORM_FILTER_GROUP;
  const limit = compact ? DATA_TRANSFORM_COMPACT_PAGE_SIZE : DATA_TRANSFORM_PAGE_SIZE;
  return `${buildData360Path('data-transforms', apiVersion)}`
    + `?filterGroup=${filterGroup}&limit=${limit}&offset=${offset}`;
}

/**
 * Segment definitions are scoped per data space: an unscoped call returns
 * only the default space, so every named space gets its own offset walk.
 */
export function buildSegmentPath(
  apiVersion: string,
  dataspace?: string | null,
  offset = 0,
  batchSize = SEGMENT_PAGE_SIZE,
): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid segment offset was supplied.');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid segment batch size was supplied.');
  }
  const trimmedSpace = dataspace?.trim();
  if (trimmedSpace && !isValidDataspace(trimmedSpace)) {
    throw new CliError('INVALID_ARGUMENT', 'The data space contains unsupported characters.');
  }
  const base = `${buildData360Path('segments', apiVersion)}?batchSize=${batchSize}&offset=${offset}`;
  return trimmedSpace ? `${base}&dataspace=${encodeURIComponent(trimmedSpace)}` : base;
}

/**
 * Activations are read unscoped (the default space) plus once per extra data
 * space: the endpoint documents no `dataspace` parameter, so scoping is
 * unverified and rows are deduped by identity across chains. Record data
 * (`/activations/{id}/data`) is never requested.
 */
export function buildActivationPath(
  apiVersion: string,
  dataspace?: string | null,
  offset = 0,
  batchSize = ACTIVATION_PAGE_SIZE,
): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid activation offset was supplied.');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid activation batch size was supplied.');
  }
  const trimmedSpace = dataspace?.trim();
  if (trimmedSpace && !isValidDataspace(trimmedSpace)) {
    throw new CliError('INVALID_ARGUMENT', 'The data space contains unsupported characters.');
  }
  const base = `${buildData360Path('activations', apiVersion)}?batchSize=${batchSize}&offset=${offset}`;
  return trimmedSpace ? `${base}&dataspace=${encodeURIComponent(trimmedSpace)}` : base;
}

/** Activation Targets are org-wide: one unscoped offset walk. */
export function buildActivationTargetPath(
  apiVersion: string,
  offset = 0,
  batchSize = ACTIVATION_TARGET_PAGE_SIZE,
): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid activation target offset was supplied.');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid activation target batch size was supplied.');
  }
  return `${buildData360Path('activation-targets', apiVersion)}?batchSize=${batchSize}&offset=${offset}`;
}

/** Non-default space names: every space except the default (or the first, when none is flagged). */
export function extraDataSpaceNames(spaces: readonly { apiName: string; isDefault: boolean }[]): string[] {
  if (spaces.length === 0) return [];
  const defaultName = spaces.find((space) => space.isDefault)?.apiName ?? spaces[0]!.apiName;
  return spaces.map((space) => space.apiName).filter((name) => name !== defaultName);
}

/**
 * Identity Resolution returns every ruleset in one response (paging
 * parameters are ignored). Read unscoped plus once per extra data space —
 * the endpoint documents no `dataspace`, so scoping is unverified — and
 * dedupe by id across chains.
 */
export function buildIdentityResolutionPath(
  apiVersion: string,
  dataspace?: string | null,
): string {
  const trimmedSpace = dataspace?.trim();
  if (trimmedSpace && !isValidDataspace(trimmedSpace)) {
    throw new CliError('INVALID_ARGUMENT', 'The data space contains unsupported characters.');
  }
  const base = buildData360Path('identity-resolutions', apiVersion);
  return trimmedSpace ? `${base}?dataspace=${encodeURIComponent(trimmedSpace)}` : base;
}

/**
 * Data Graph metadata has no paging and no names-only list: one call per
 * data space with the raised output cap (DATA_GRAPH_MAX_OUTPUT_BYTES). An
 * unscoped call returns only the default space.
 */
export function buildDataGraphMetadataPath(
  apiVersion: string,
  dataspace?: string | null,
): string {
  const trimmedSpace = dataspace?.trim();
  if (trimmedSpace && !isValidDataspace(trimmedSpace)) {
    throw new CliError('INVALID_ARGUMENT', 'The data space contains unsupported characters.');
  }
  const base = buildData360Path('data-graphs', apiVersion);
  return trimmedSpace ? `${base}?dataspace=${encodeURIComponent(trimmedSpace)}` : base;
}

/**
 * Data Actions ignore paging parameters, so DCAT sends none: one call per
 * data space, following the server's `nextPageUrl` only if one appears.
 * The single-target GET (`/data-action-targets/{apiName}`) is never built.
 */
export function buildDataActionPath(
  apiVersion: string,
  dataspace?: string | null,
): string {
  const trimmedSpace = dataspace?.trim();
  if (trimmedSpace && !isValidDataspace(trimmedSpace)) {
    throw new CliError('INVALID_ARGUMENT', 'The data space contains unsupported characters.');
  }
  const base = buildData360Path('data-actions', apiVersion);
  return trimmedSpace ? `${base}?dataspace=${encodeURIComponent(trimmedSpace)}` : base;
}

/** Data Action Targets are org-wide and unpaged: one bare list call. */
export function buildDataActionTargetPath(apiVersion: string): string {
  return buildData360Path('data-action-targets', apiVersion);
}

/** Salesforce rejects unfiltered mapping lookups, so an empty name is never sent. */
export function buildMappingPath(dmoApiName: string, apiVersion: string, dataspace?: string | null): string {
  const name = dmoApiName.trim();
  if (!name) {
    throw new CliError('INVALID_ARGUMENT', 'A DMO developer name is required for mapping lookup.');
  }
  const base = buildData360Path('mappings', apiVersion);
  const parameters: string[] = [];
  if (dataspace?.trim()) parameters.push(`dataspace=${encodeURIComponent(dataspace.trim())}`);
  parameters.push(`dmoDeveloperName=${encodeURIComponent(name)}`);
  return `${base}?${parameters.join('&')}`;
}

/**
 * Salesforce v68 exposes DMO relationships only as this per-DMO subresource.
 * The queried DMO may be either side, so rows are deduplicated by the caller.
 */
export function buildDmoRelationshipsPath(
  dmoApiName: string,
  apiVersion: string,
  dataspace?: string | null,
  limit = RELATIONSHIP_REQUEST_PAGE_SIZE,
): string {
  const safeName = validateDmoDeveloperName(dmoApiName);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > RELATIONSHIP_PAGE_SIZE) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid relationship page size was supplied.');
  }
  const trimmedSpace = dataspace?.trim();
  if (!isValidDataspace(trimmedSpace)) {
    throw new CliError('INVALID_ARGUMENT', 'The data space contains unsupported characters.');
  }
  const parameters = [
    ...(trimmedSpace ? [`dataspace=${encodeURIComponent(trimmedSpace)}`] : []),
    `limit=${limit}`,
  ];
  return `${buildData360Path('dmos', apiVersion)}/${encodeURIComponent(safeName)}/relationships?${parameters.join('&')}`;
}

/** Families that expose a documented `GET <family>/{name}` read of one object. */
export type ObjectDetailFamily = 'dmos' | 'dlos' | 'data-streams' | 'calculated-insights' | 'segments';

/**
 * Path for one named object (a live lookup while the inventory is loading).
 * The name becomes a path segment, so it is validated and encoded here and a
 * caller can never smuggle another path or query through it.
 */
export function buildObjectDetailPath(
  family: ObjectDetailFamily,
  name: string,
  apiVersion: string,
  dataspace?: string | null,
): string {
  const safeName = validateDmoDeveloperName(name);
  const trimmedSpace = dataspace?.trim();
  if (!isValidDataspace(trimmedSpace)) {
    throw new CliError('INVALID_ARGUMENT', 'The data space contains unsupported characters.');
  }
  const base = `${buildData360Path(family, apiVersion)}/${encodeURIComponent(safeName)}`;
  return trimmedSpace ? `${base}?dataspace=${encodeURIComponent(trimmedSpace)}` : base;
}

export function buildVersionsPath(): string {
  return VERSIONS_PATH;
}

function buildConnectorBasePath(apiVersion: string): string {
  if (!API_VERSION_PATTERN.test(apiVersion)) {
    throw new CliError('INVALID_ARGUMENT', 'An invalid API version was supplied by the version adapter.');
  }
  return `services/data/v${apiVersion}/ssot`;
}

/** Connector catalog lookup. This is reference data, not an inventory family. */
export function buildConnectorCatalogPath(apiVersion: string): string {
  return `${buildConnectorBasePath(apiVersion)}/connectors`;
}

/** Query only the connector types that actually appear in discovered streams. */
export function buildConnectorConnectionsPath(apiVersion: string, connectorType: string): string {
  const trimmed = connectorType.trim();
  if (!isValidConnectorType(trimmed)) {
    throw new CliError('INVALID_ARGUMENT', 'The connector type contains unsupported characters.');
  }
  return `${buildConnectorBasePath(apiVersion)}/connections?connectorType=${encodeURIComponent(trimmed)}`;
}

export const TRANSFORM_SUBRESOURCE_SUFFIXES = {
  detail: '',
  runHistory: '/run-history',
  schedule: '/schedule',
} as const;

/**
 * The detail endpoint defaults to Big on Salesforce v68, but requesting it
 * explicitly keeps the UI graph stable if the org changes that default.
 */
export const TRANSFORM_DETAIL_FILTER_GROUP = 'Big';
/** Fallback for definitions too large for the CLI output cap. */
export const TRANSFORM_DETAIL_COMPACT_FILTER_GROUP = 'Small';

export type TransformSubresource = keyof typeof TRANSFORM_SUBRESOURCE_SUFFIXES;

/** Guard the id before it is ever placed in a REST path; callers cannot supply URLs. */
export function validateTransformId(id: string): string {
  if (!isValidTransformId(id)) {
    throw new CliError('INVALID_ARGUMENT', 'The transform id contains unsupported characters.');
  }
  return id;
}

export function buildTransformSubresourcePath(
  id: string,
  section: TransformSubresource,
  apiVersion: string,
): string {
  const suffix = TRANSFORM_SUBRESOURCE_SUFFIXES[section];
  if (suffix === undefined) {
    throw new CliError('INVALID_ARGUMENT', 'The transform section is not an allowed read-only resource.');
  }
  const safeId = validateTransformId(id);
  // apiVersion is validated by the shared path builder. Encoding the already
  // allowlisted id keeps the segment intact even if the charset ever widens.
  return `${buildData360Path('data-transforms', apiVersion)}/${encodeURIComponent(safeId)}${suffix}`;
}

export function buildTransformDetailPath(id: string, apiVersion: string, compact = false): string {
  const filterGroup = compact ? TRANSFORM_DETAIL_COMPACT_FILTER_GROUP : TRANSFORM_DETAIL_FILTER_GROUP;
  return `${buildTransformSubresourcePath(id, 'detail', apiVersion)}?filterGroup=${filterGroup}`;
}

export function buildTransformRunHistoryPath(id: string, apiVersion: string): string {
  return buildTransformSubresourcePath(id, 'runHistory', apiVersion);
}

export function buildTransformSchedulePath(id: string, apiVersion: string): string {
  return buildTransformSubresourcePath(id, 'schedule', apiVersion);
}
