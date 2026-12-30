import type {
  Activation,
  ActivationTarget,
  CalculatedInsight,
  DataAction,
  DataActionTarget,
  DataGraph,
  Segment,
  DataField,
  DataLakeObject,
  DataMapping,
  IdentityResolution,
  DataModelObject,
  DataSpace,
  DataStream,
  DataTransform,
  RelationshipEdge,
  ResourceProvenance,
  TransformFieldFlow,
} from '@dcat/core';
import { describeInsightDefinition, describeSegmentCriteria, explainTransform } from '@dcat/core';
import { CliError, redactSensitive } from '@dcat/salesforce-cli';
import { extractTransformLineage, parseTransformVisualDefinition } from './transformVisual.ts';

export interface NormalizeContext {
  orgId: string;
  orgAlias: string;
  apiVersion: string;
  endpoint: string;
  retrievedAt: string;
}

export interface NormalizedCollection<T> {
  items: T[];
  skipped: number;
}

export interface NormalizedDmos extends NormalizedCollection<DataModelObject> {
  relationships: RelationshipEdge[];
}

type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonResponse(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new CliError('UNEXPECTED_RESPONSE', `The ${label} response was not valid JSON.`);
  }
}

const ENVELOPE_KEYS = ['records', 'items', 'results', 'entities', 'values', 'dataSpaces', 'spaces', 'dlos', 'dataLakeObjects', 'dmos', 'dataModelObject', 'dataModelObjects', 'relationships', 'mappings', 'dataModelObjectMappings', 'objectSourceTargetMaps', 'dataStreams', 'streams', 'dataTransforms', 'transforms', 'runs', 'runHistory', 'transformRuns', 'executions', 'segments', 'activations', 'activationTargets', 'identityResolutions', 'dataGraphMetadata', 'dataActions', 'dataActionTargets', 'connectorInfoList', 'connections'];
const CONTAINER_KEYS = ['result', 'data', 'response', 'payload', 'collection'];

/**
 * Accept the common documented envelopes without assuming any of them.
 * A response we cannot recognize is an error, never an empty dataset.
 */
export function extractCollection(raw: unknown, label: string, extraEnvelopeKeys: readonly string[] = []): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!isRecord(raw)) {
    throw new CliError('UNEXPECTED_RESPONSE', `The ${label} response was not a JSON object or array.`);
  }

  const envelopes = [...ENVELOPE_KEYS, ...extraEnvelopeKeys];
  const containers = [raw];
  for (const key of CONTAINER_KEYS) {
    const nested = raw[key];
    if (isRecord(nested)) containers.push(nested);
  }

  let firstArray: unknown[] | null = null;
  for (const container of containers) {
    for (const key of envelopes) {
      const value = container[key];
      if (!Array.isArray(value)) continue;
      firstArray ??= value;
      // Prefer a populated envelope. Returning the first empty array could
      // silently discard real records under another alias.
      if (value.length > 0) return value;
    }
  }
  if (firstArray) return firstArray;

  throw new CliError('UNEXPECTED_RESPONSE', `The ${label} response did not contain a recognizable collection.`);
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function asBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (/^(true|yes|1)$/i.test(value.trim())) return true;
    if (/^(false|no|0)$/i.test(value.trim())) return false;
  }
  return null;
}

function firstString(record: JsonRecord, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value) return value;
  }
  return null;
}

function firstBoolean(record: JsonRecord, keys: readonly string[]): boolean | null {
  for (const key of keys) {
    const value = asBoolean(record[key]);
    if (value !== null) return value;
  }
  return null;
}

/** Follow a small, fixed object path without inventing values from unrelated fields. */
function nestedString(record: JsonRecord, path: readonly string[]): string | null {
  let current: unknown = record;
  for (let index = 0; index < path.length; index += 1) {
    const key = path[index]!;
    if (Array.isArray(current)) {
      for (const entry of current) {
        if (isRecord(entry)) {
          const found = nestedString(entry, path.slice(index));
          if (found) return found;
        }
      }
      return null;
    }
    if (!isRecord(current)) return null;
    current = current[key];
  }
  return asString(current);
}

/**
 * The one precedence both sides of the Data Space join use — the Data Space
 * card key and each object's membership value MUST resolve through the same
 * field order or assigned objects count as belonging to no space. Developer
 * names first: `name` can carry the display label ("Sales Space") while the
 * join key is the developer name ("sales_space"). `label` is never a key:
 * a label-only info object must not shadow a real membership read from
 * another shape (e.g. a stream's target DLO).
 */
const DATA_SPACE_KEY_FIELDS = ['developerName', 'apiName', 'spaceName', 'name', 'Name', 'id'] as const;

/**
 * Salesforce Data 360 returns data spaces as `dataSpaceInfo`, sometimes as a
 * single object and sometimes as a one-item array.
 */
function dataSpaceName(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = dataSpaceName(entry);
      if (found) return found;
    }
    return null;
  }
  if (isRecord(value)) {
    return firstString(value, DATA_SPACE_KEY_FIELDS);
  }
  return asString(value);
}

/**
 * One entry's Data Space membership, across every spelling Salesforce uses:
 * a direct `dataSpace`/`dataSpaceName` string (plus the lowercase
 * `dataspace`/`dataspaceName` DTO variants), or nested `dataSpaceInfo` /
 * `dataspaceInfo`. Missing any spelling silently zeroes that object's
 * Data Space counts, so all of them are read here and nowhere else.
 */
function entryDataSpace(entry: JsonRecord): string | null {
  return firstString(entry, ['dataSpace', 'dataSpaceName', 'dataspace', 'dataspaceName', 'space', 'DataSpace'])
    ?? dataSpaceName(entry.dataSpaceInfo)
    ?? dataSpaceName(entry.dataspaceInfo);
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(/[\s,]/g, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function firstNumber(record: JsonRecord, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = asNumber(record[key]);
    if (value !== null) return value;
  }
  return null;
}

/** Accept a returned array or a comma-separated list; never synthesize names. */
function asStringArray(record: JsonRecord, keys: readonly string[]): string[] | null {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value.map((entry) => asString(entry)).filter((entry): entry is string => entry !== null);
    }
    const text = asString(value);
    if (text) {
      const parts = text.split(',').map((part) => part.trim()).filter(Boolean);
      if (parts.length > 0) return parts;
    }
  }
  return null;
}

/** Only an explicit batch/streaming value is normalized; api names are never inferred. */
export function normalizeTransformType(value: unknown): 'Batch' | 'Streaming' | null {
  const text = asString(value);
  if (/^batch$/i.test(text ?? '')) return 'Batch';
  if (/^streaming$/i.test(text ?? '')) return 'Streaming';
  return null;
}

/** Redact credential-shaped values anywhere in a kept source row before it enters a snapshot. */
function redactSourceRow(entry: JsonRecord): JsonRecord {
  try {
    return JSON.parse(redactSensitive(JSON.stringify(entry))) as JsonRecord;
  } catch {
    // Fail closed: an unredactable row never enters a snapshot unredacted.
    return {};
  }
}

/** Keep returned definitions readable without rewriting their contents. */
export function toDefinitionText(value: unknown): string | null {
  if (typeof value === 'string') return asString(value);
  if (Array.isArray(value) || isRecord(value)) {
    try {
      return JSON.stringify(value);
    } catch {
      return null;
    }
  }
  return null;
}

export function firstStringValue(record: JsonRecord, keys: readonly string[]): string | null {
  return firstString(record, keys);
}

export function firstNumberValue(record: JsonRecord, keys: readonly string[]): number | null {
  return firstNumber(record, keys);
}

export function firstBooleanValue(record: JsonRecord, keys: readonly string[]): boolean | null {
  return firstBoolean(record, keys);
}

export function stringArrayValue(record: JsonRecord, keys: readonly string[]): string[] | null {
  return asStringArray(record, keys);
}

export function makeProvenance(context: NormalizeContext, confidence: ResourceProvenance['confidence'] = 'source'): ResourceProvenance {
  return {
    orgId: context.orgId,
    orgAlias: context.orgAlias,
    sourceEndpoint: context.endpoint,
    apiVersion: context.apiVersion,
    retrievedAt: context.retrievedAt,
    confidence,
  };
}

function fieldSource(entry: JsonRecord): unknown {
  if (entry.fields !== undefined) return entry.fields;
  if (entry.fieldDefinitions !== undefined) return entry.fieldDefinitions;
  if (entry.dataLakeFieldInfoRepresentation !== undefined) return entry.dataLakeFieldInfoRepresentation;
  if (isRecord(entry.schema)) return entry.schema.fields ?? entry.schema.fieldDefinitions;
  if (isRecord(entry.attributes)) return entry.attributes.fields;
  return undefined;
}

function normalizeFields(value: unknown, context: NormalizeContext): DataField[] {
  if (!Array.isArray(value)) return [];
  const fields: DataField[] = [];

  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const apiName = firstString(entry, ['apiName', 'name', 'fieldName', 'developerName', 'Name', 'FieldName']);
    if (!apiName) continue;

    const required = firstBoolean(entry, ['isRequired', 'required']);
    const nullable = firstBoolean(entry, ['isNullable', 'nullable']);
    fields.push({
      apiName,
      label: firstString(entry, ['label', 'displayName', 'fieldLabel', 'Label']),
      dataType: firstString(entry, ['dataType', 'fieldType', 'type', 'DataType', 'Type']),
      description: firstString(entry, ['description', 'desc', 'Description']),
      isPrimaryKey: firstBoolean(entry, ['isPrimaryKey', 'primaryKey', 'isPrimary']) ?? false,
      isNullable: nullable ?? (required === null ? null : !required),
      provenance: makeProvenance(context),
    });
  }

  return fields;
}

export function normalizeDataSpaces(raw: unknown, context: NormalizeContext): NormalizedCollection<DataSpace> {
  const entries = extractCollection(raw, 'Data Spaces');
  const items: DataSpace[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    // Same precedence as the object-side join key (DATA_SPACE_KEY_FIELDS):
    // divergent orders would zero every count when both identifiers exist.
    const apiName = firstString(entry, DATA_SPACE_KEY_FIELDS);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    const explicitDefault = firstBoolean(entry, ['isDefault', 'default', 'isDefaultSpace']);
    const spaceType = firstString(entry, ['dataSpaceType', 'spaceType', 'type']);
    items.push({
      id: firstString(entry, ['id', 'spaceId', 'Id']),
      apiName,
      label: firstString(entry, ['label', 'displayName', 'Label', 'name']),
      description: firstString(entry, ['description', 'desc', 'Description']),
      isDefault: explicitDefault ?? (spaceType ? /^default$/i.test(spaceType) : null),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

export function normalizeDlos(raw: unknown, context: NormalizeContext): NormalizedCollection<DataLakeObject> {
  const entries = extractCollection(raw, 'Data Lake Objects');
  const items: DataLakeObject[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const apiName = firstString(entry, ['apiName', 'name', 'developerName', 'objectName', 'Name']);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    items.push({
      apiName,
      label: firstString(entry, ['label', 'displayName', 'Label']),
      category: firstString(entry, ['category', 'objectCategory', 'Category']),
      dataSpace: entryDataSpace(entry),
      source: firstString(entry, ['source', 'sourceName', 'sourceObject', 'connector']),
      fields: normalizeFields(fieldSource(entry), context),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

export function normalizeDmos(raw: unknown, context: NormalizeContext): NormalizedDmos {
  const entries = extractCollection(raw, 'Data Model Objects');
  const items: DataModelObject[] = [];
  const relationships: RelationshipEdge[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const apiName = firstString(entry, ['apiName', 'name', 'developerName', 'objectName', 'Name']);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    const creationType = firstString(entry, ['creationType', 'objectCreationType']);
    items.push({
      apiName,
      label: firstString(entry, ['label', 'displayName', 'Label']),
      category: firstString(entry, ['category', 'objectCategory', 'Category']),
      dataSpace: entryDataSpace(entry),
      isCustom: firstBoolean(entry, ['isCustom', 'custom', 'isCustomObject'])
        ?? (creationType ? /^custom$/i.test(creationType) : null),
      isEnabled: firstBoolean(entry, ['isEnabled', 'enabled']),
      hasExternalDataLakeObjectMappings: firstBoolean(entry, [
        'hasExternalDataLakeObjectMappings',
        'hasDataLakeObjectMappings',
      ]),
      fields: normalizeFields(fieldSource(entry), context),
      provenance: makeProvenance(context),
    });

    const sourceRelationships = entry.relationships;
    if (!Array.isArray(sourceRelationships)) continue;
    for (const relation of sourceRelationships) {
      if (!isRecord(relation)) continue;
      // Never fall back to the relation's own apiName/name: those describe the
      // join field, not the target object, and would fabricate a confirmed edge.
      const target = firstString(relation, [
        'targetObject', 'targetObjectApiName', 'referenceTo', 'relatedTo',
        'targetDmo', 'targetDmoApiName', 'target', 'targetApiName', 'targetName',
        'relatedObject', 'relatedObjectApiName',
      ]);
      if (!target) continue;
      relationships.push({
        id: `source:${apiName}:${target}:${firstString(relation, ['joinField', 'sourceField', 'field']) ?? 'relationship'}`,
        source: apiName,
        target,
        label: firstString(relation, ['joinField', 'field', 'label', 'sourceField']),
        cardinality: firstString(relation, ['cardinality', 'relationshipType', 'type']),
        status: firstString(relation, ['status', 'relationshipStatus']),
        targetField: firstString(relation, ['targetField', 'targetFieldName']),
        certainty: 'confirmed',
        provenance: makeProvenance(context),
      });
    }
  }

  return { items, skipped, relationships };
}

function nestedName(value: unknown, keys: readonly string[]): string | null {
  if (isRecord(value)) return firstString(value, keys);
  return asString(value);
}

/**
 * Normalize the v68 per-DMO relationship subresource. Rows are self-describing:
 * the queried DMO can be either endpoint, so no direction is assumed here.
 */
export function normalizeDmoRelationships(raw: unknown, context: NormalizeContext): NormalizedCollection<RelationshipEdge> {
  const entries = extractCollection(raw, 'Relationships');
  const items: RelationshipEdge[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const source = nestedName(entry.sourceObject, ['name', 'apiName', 'developerName', 'objectName'])
      ?? firstString(entry, ['sourceObjectName', 'sourceObjectApiName', 'source']);
    const target = nestedName(entry.targetObject, ['name', 'apiName', 'developerName', 'objectName'])
      ?? firstString(entry, ['targetObjectName', 'targetObjectApiName', 'target']);
    if (!source || !target) {
      skipped += 1;
      continue;
    }

    const joinField = nestedName(entry.sourceField, ['name', 'apiName', 'developerName', 'fieldName'])
      ?? firstString(entry, ['joinField', 'field', 'sourceFieldName']);
    const targetField = nestedName(entry.targetField, ['name', 'apiName', 'developerName', 'fieldName'])
      ?? firstString(entry, ['targetFieldName']);
    const sourceId = firstString(entry, ['id', 'Id']);
    items.push({
      id: sourceId ?? `source:${source}:${target}:${joinField ?? firstString(entry, ['name']) ?? 'relationship'}`,
      source,
      target,
      label: joinField ?? firstString(entry, ['sourceFieldLabel', 'label']),
      cardinality: firstString(entry, ['cardinality', 'relationshipType', 'type']),
      status: firstString(entry, ['status', 'relationshipStatus']),
      targetField,
      certainty: 'confirmed',
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

/**
 * Salesforce returns many disabled standard DMOs with no object-source-target
 * maps. Only look up mappings for DMOs the source explicitly marks as usable;
 * when a payload lacks that metadata, keep the conservative all-DMO behavior.
 */
export function mappingCandidateDmos(dmos: DataModelObject[]): DataModelObject[] {
  const isEligible = (dmo: DataModelObject): boolean =>
    dmo.isEnabled === true || dmo.isCustom === true || dmo.hasExternalDataLakeObjectMappings === true;
  const isClassified = (dmo: DataModelObject): boolean =>
    dmo.isEnabled !== null && dmo.isEnabled !== undefined || isEligible(dmo);
  if (!dmos.every(isClassified)) return dmos;
  return dmos.filter(isEligible);
}

export function normalizeMappings(raw: unknown, context: NormalizeContext): NormalizedCollection<DataMapping> {
  const entries = extractCollection(raw, 'Mappings');
  const items: DataMapping[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const sourceObject = firstString(entry, [
      'sourceObject', 'sourceObjectName', 'sourceObjectApiName', 'sourceEntityDeveloperName',
      'sourceObjectDeveloperName', 'source', 'from',
    ]);
    const targetObject = firstString(entry, [
      'targetObject', 'targetObjectName', 'targetObjectApiName', 'targetEntityDeveloperName',
      'targetDmoDeveloperName', 'target', 'to',
    ]);
    if (!sourceObject || !targetObject) {
      skipped += 1;
      continue;
    }

    const rawFields = entry.fieldMappings ?? entry.fieldMapping ?? entry.fields;
    const fieldMappings: DataMapping['fieldMappings'] = [];
    if (Array.isArray(rawFields)) {
      for (const field of rawFields) {
        if (!isRecord(field)) continue;
        const sourceField = firstString(field, [
          'sourceField', 'sourceFieldName', 'sourceFieldDeveloperName', 'source', 'from',
        ]);
        const targetField = firstString(field, [
          'targetField', 'targetFieldName', 'targetFieldDeveloperName', 'target', 'to',
        ]);
        if (!sourceField || !targetField) continue;
        fieldMappings.push({
          sourceField,
          targetField,
          transformation: firstString(field, ['transformation', 'transform', 'transformType']),
        });
      }
    }

    items.push({
      apiName: firstString(entry, ['apiName', 'name', 'developerName', 'mappingName']),
      sourceObject,
      targetObject,
      fieldMappings,
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

export function normalizeDataStreams(raw: unknown, context: NormalizeContext): NormalizedCollection<DataStream> {
  const entries = extractCollection(raw, 'Data Streams');
  const items: DataStream[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const apiName = firstString(entry, ['apiName', 'name', 'developerName', 'streamName', 'Name']);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    const dloInfo = isRecord(entry.dataLakeObjectInfo) ? entry.dataLakeObjectInfo : null;
    items.push({
      apiName,
      label: firstString(entry, ['label', 'displayName', 'Label']),
      sourceConnector: firstString(entry, ['sourceConnector', 'connector', 'sourceName', 'source'])
        ?? nestedString(entry, ['connectorInfo', 'connectorDetails', 'type'])
        ?? firstString(entry, ['dataSource']),
      sourceConnectorLabel: firstString(entry, ['sourceConnectorLabel', 'connectorLabel'])
        ?? nestedString(entry, ['connectorInfo', 'connectorDetails', 'label']),
      sourceConnectionName: firstString(entry, ['sourceConnectionName', 'connectionName'])
        ?? nestedString(entry, ['connectorInfo', 'connectorDetails', 'name']),
      sourceConnectionLabel: firstString(entry, ['sourceConnectionLabel', 'connectionLabel']),
      sourceConnectionStatus: firstString(entry, ['sourceConnectionStatus', 'connectionStatus']),
      sourceDataSource: firstString(entry, ['dataSource']),
      // Live streams embed the DLO under `dataLakeObjectInfo`; that name is the
      // only reliable join key for Data Space card counts.
      targetDlo: firstString(entry, ['targetDlo', 'targetDloName', 'targetObject', 'dlo', 'target'])
        ?? (dloInfo ? firstString(dloInfo, ['name', 'apiName', 'developerName', 'objectName']) : null),
      dataSpace: entryDataSpace(entry) ?? (dloInfo ? entryDataSpace(dloInfo) : null),
      status: firstString(entry, ['status', 'streamStatus', 'ingestionStatus', 'Status'])
        ?? firstString(entry, ['lastRunStatus']),
      refreshMetadata: firstString(entry, ['refreshMetadata', 'refreshRate', 'lastRefreshed', 'lastRun'])
        ?? firstString(entry, ['lastRefreshDate']),
      lastRunStatus: firstString(entry, ['lastRunStatus']),
      lastRefreshAt: firstString(entry, ['lastRefreshDate', 'lastRefreshedAt']),
      streamType: firstString(entry, ['dataStreamType', 'streamType']),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

const MAX_SNAPSHOT_FIELD_FLOW = 1500;

/**
 * Bounded source-field -> output-field links for lineage. The full step-by-step
 * explanation is built lazily with the transform bundle, so the inventory
 * snapshot (which must stay relay-sized) only carries these links.
 */
function snapshotFieldFlow(entry: JsonRecord): TransformFieldFlow[] | undefined {
  const explanation = explainTransform(entry);
  if (!explanation.supported || explanation.fieldFlow.length === 0) return undefined;
  return explanation.fieldFlow.slice(0, MAX_SNAPSHOT_FIELD_FLOW).map((flow) => ({
    ...flow,
    via: flow.via ? redactSensitive(flow.via) : null,
  }));
}

export function normalizeDataTransforms(raw: unknown, context: NormalizeContext): NormalizedCollection<DataTransform> {
  const entries = extractCollection(raw, 'Data Transforms');
  const items: DataTransform[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const apiName = firstString(entry, ['apiName', 'name', 'developerName', 'transformName', 'Name']);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    const lineage = extractTransformLineage(entry);
    items.push({
      apiName,
      label: firstString(entry, ['label', 'displayName', 'Label']),
      // Transform Status and Last Run Status are separate concepts.
      status: firstString(entry, ['status', 'transformStatus', 'Status']),
      description: firstString(entry, ['description', 'desc', 'Description']),
      id: firstString(entry, ['id', 'transformId', 'dataTransformId', 'Id']),
      type: normalizeTransformType(
        entry.type ?? entry.transformType ?? entry.Type ?? entry.kind,
      ) ?? undefined,
      inputs: stringArrayValue(entry, ['inputs', 'inputObjects', 'sourceObjects', 'inputObject', 'sourceObject', 'InputObjects']) ?? lineage.inputs,
      outputs: stringArrayValue(entry, ['outputs', 'outputObjects', 'targetObjects', 'outputObject', 'targetObject', 'OutputObjects']) ?? lineage.outputs,
      lastRunStatus: firstString(entry, ['lastRunStatus', 'lastRunState', 'mostRecentRunStatus', 'LastRunStatus']),
      lastRunAt: firstString(entry, ['lastRunAt', 'lastRunDate', 'lastRunTimestamp', 'lastRunTime', 'LastRunAt']),
      schedule: toDefinitionText(
        entry.schedule ?? entry.scheduleSummary ?? entry.cadence ?? entry.scheduleDescription ?? entry.frequency,
      ),
      definition: (() => {
        const text = toDefinitionText(
          entry.definition ?? entry.transformDefinition ?? entry.sql ?? entry.sqlExpression ?? entry.pipeline ?? entry.pipelineDefinition ?? entry.definitions,
        );
        return text ? redactSensitive(text) : text;
      })(),
      visualDefinition: parseTransformVisualDefinition(entry),
      fieldFlow: snapshotFieldFlow(entry),
      dataSpace: entryDataSpace(entry),
      createdAt: firstString(entry, ['createdAt', 'createdDate', 'createdOn', 'CreatedDate']),
      modifiedAt: firstString(entry, ['modifiedAt', 'lastModifiedAt', 'modifiedDate', 'LastModifiedDate']),
      owner: firstString(entry, ['owner', 'ownerName', 'createdBy', 'CreatedBy']),
      raw: redactSourceRow(entry),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

function insightSources(entry: JsonRecord): string[] {
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const section of ['dimensions', 'measures']) {
    const rows = entry[section];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row) || !isRecord(row.dataSource)) continue;
      const name = row.dataSource.sourceApiName;
      if (typeof name !== 'string' || !name.trim() || seen.has(name)) continue;
      seen.add(name);
      sources.push(name);
    }
  }
  return sources;
}

/**
 * Calculated Insights: names, statuses, the source objects its fields read, and
 * how the KPI is computed (decoded SQL and per-field formulas). The rows the
 * insight produces are never requested. Creator and modifier identities are not
 * copied.
 */
export function normalizeCalculatedInsights(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<CalculatedInsight> {
  const entries = extractCollection(raw, 'Calculated Insights');
  const items: CalculatedInsight[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const apiName = firstString(entry, ['apiName', 'name', 'developerName']);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    const definition = describeInsightDefinition(entry);
    items.push({
      apiName,
      label: firstString(entry, ['displayName', 'label']),
      dataSpace: firstString(entry, ['dataSpace', 'dataSpaceName']),
      status: firstString(entry, ['definitionStatus', 'status']),
      calculatedInsightStatus: firstString(entry, ['calculatedInsightStatus']),
      lastRunStatus: firstString(entry, ['lastRunStatus', 'lastRunState']),
      lastRunAt: firstString(entry, ['lastRunDateTime', 'lastRunAt']),
      sources: insightSources(entry),
      expression: definition.expression,
      definitionType: definition.definitionType,
      fields: definition.fields.length > 0 ? definition.fields : null,
      referencedFields: definition.references.length > 0 ? definition.references : null,
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

/**
 * Segment definitions, projected field by field: the filter rule is stored as
 * plain language plus the fields it reads (never the raw criteria JSON), while
 * `parameters`, member counts, and creator/modifier identities are never
 * copied into an inventory row.
 */
export function normalizeSegments(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<Segment> {
  const entries = extractCollection(raw, 'Segments');
  const items: Segment[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const apiName = firstString(entry, ['apiName', 'name', 'developerName']);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    const criteria = describeSegmentCriteria(entry.includeCriteria);
    items.push({
      apiName,
      displayName: firstString(entry, ['displayName', 'label']),
      description: firstString(entry, ['description', 'desc']),
      dataSpace: firstString(entry, ['dataSpace', 'dataSpaceName']),
      segmentOnApiName: firstString(entry, ['segmentOnApiName', 'segmentOn']),
      segmentStatus: firstString(entry, ['segmentStatus', 'status']),
      segmentType: firstString(entry, ['segmentType', 'type']),
      publishStatus: firstString(entry, ['publishStatus']),
      publishInterval: firstString(entry, ['publishInterval']),
      lookbackPeriod: firstString(entry, ['lookbackPeriod']),
      lastPublishedEndDateTime: firstString(entry, ['lastPublishedEndDateTime']),
      segmentMembershipTable: firstString(entry, ['segmentMembershipTable']),
      marketSegmentId: firstString(entry, ['marketSegmentId']),
      criteriaText: criteria?.text ?? null,
      criteriaFields: criteria && criteria.fields.length > 0 ? criteria.fields : null,
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

/**
 * Activation definitions only: the segment it activates and the target it
 * sends to, by name/id. Creator/modifier identities are never copied, and
 * record data is never requested.
 */
export function normalizeActivations(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<Activation> {
  const entries = extractCollection(raw, 'Activations');
  const items: Activation[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const id = firstString(entry, ['id', 'Id']);
    const developerName = firstString(entry, ['developerName', 'apiName']);
    const name = firstString(entry, ['name', 'label']);
    if (!id && !developerName && !name) {
      skipped += 1;
      continue;
    }
    items.push({
      id,
      name,
      developerName,
      status: firstString(entry, ['status', 'activationStatus']),
      activationType: firstString(entry, ['activationType', 'type']),
      processingType: firstString(entry, ['processingType']),
      refreshType: firstString(entry, ['refreshType']),
      lastPublishStatus: firstString(entry, ['lastPublishStatus']),
      dataSpaceName: firstString(entry, ['dataSpaceName', 'dataSpace']),
      segmentApiName: firstString(entry, ['segmentApiName']),
      segmentId: firstString(entry, ['segmentId']),
      marketSegmentId: firstString(entry, ['marketSegmentId']),
      activationTargetId: firstString(entry, ['activationTargetId'])
        ?? nestedString(entry, ['activationTarget', 'id']),
      activationTargetName: firstString(entry, ['activationTargetName'])
        ?? nestedString(entry, ['activationTarget', 'name']),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

/** Activation Target definitions only; platform endpoint settings are never stored. */
export function normalizeActivationTargets(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<ActivationTarget> {
  const entries = extractCollection(raw, 'Activation Targets');
  const items: ActivationTarget[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const id = firstString(entry, ['id', 'Id']);
    const name = firstString(entry, ['name', 'label', 'apiName']);
    if (!id && !name) {
      skipped += 1;
      continue;
    }
    items.push({
      id,
      name,
      description: firstString(entry, ['description', 'desc']),
      platformName: firstString(entry, ['platformName']),
      platformType: firstString(entry, ['platformType', 'type']),
      status: firstString(entry, ['status']),
      dataSpaceName: firstString(entry, ['dataSpaceName', 'dataSpace']),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

function namesFromRows(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    const name = isRecord(entry)
      ? firstString(entry, ['name', 'fieldName', 'apiName', 'developerName'])
      : asString(entry);
    if (name) names.push(name);
  }
  return names;
}

/**
 * Identity Resolution rulesets only: source objects, match criteria names,
 * and reconciliation targets. Profile counts, consolidation rates, and
 * filters are never copied into an inventory row.
 */
export function normalizeIdentityResolutions(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<IdentityResolution> {
  const entries = extractCollection(raw, 'Identity Resolutions');
  const items: IdentityResolution[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const id = firstString(entry, ['id', 'Id']);
    const rulesetId = firstString(entry, ['rulesetId']);
    const label = firstString(entry, ['label', 'name']);
    if (!id && !rulesetId && !label) {
      skipped += 1;
      continue;
    }

    const matchRules: IdentityResolution['matchRules'] = [];
    if (Array.isArray(entry.matchRules)) {
      for (const rule of entry.matchRules) {
        if (!isRecord(rule)) continue;
        const criteria: IdentityResolution['matchRules'][number]['criteria'] = [];
        if (Array.isArray(rule.criteria)) {
          for (const criterion of rule.criteria) {
            if (!isRecord(criterion)) continue;
            const entityName = firstString(criterion, ['entityName']);
            const fieldName = firstString(criterion, ['fieldName']);
            if (!entityName && !fieldName) continue;
            criteria.push({
              entityName,
              fieldName,
              matchMethodType: firstString(criterion, ['matchMethodType', 'matchMethod']),
            });
          }
        }
        matchRules.push({ label: firstString(rule, ['label', 'name']), criteria });
      }
    }

    const reconciliationRules: IdentityResolution['reconciliationRules'] = [];
    if (Array.isArray(entry.reconciliationRules)) {
      for (const rule of entry.reconciliationRules) {
        if (!isRecord(rule)) continue;
        reconciliationRules.push({
          entityName: firstString(rule, ['entityName']),
          ruleType: firstString(rule, ['ruleType', 'type']),
          linkDmoName: firstString(rule, ['linkDmoName']),
          unifiedDmoName: firstString(rule, ['unifiedDmoName']),
          fieldNames: namesFromRows(rule.fields ?? rule.fieldNames),
          sourceNames: namesFromRows(rule.sources ?? rule.sourceNames),
        });
      }
    }

    items.push({
      id,
      rulesetId,
      label,
      dataSpaceName: firstString(entry, ['dataSpaceName', 'dataSpace']),
      objectApiName: firstString(entry, ['objectApiName']),
      secondaryDmo: firstString(entry, ['secondaryDmo', 'secondaryDmoApiName']),
      configurationType: firstString(entry, ['configurationType']),
      rulesetStatus: firstString(entry, ['rulesetStatus', 'status']),
      lastJobStatus: firstString(entry, ['lastJobStatus']),
      lastJobCompleted: firstString(entry, ['lastJobCompleted', 'lastJobCompletedDateTime']),
      doesRunAutomatically: firstBoolean(entry, ['doesRunAutomatically', 'runAutomatically']),
      isCaseSensitive: firstBoolean(entry, ['isCaseSensitive', 'caseSensitive']),
      matchRules,
      reconciliationRules,
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

/**
 * Data Graph definitions only. The bulky `fields[]`, criteria, and extended
 * properties are discarded immediately; only participating object names
 * survive. `relatedObjects[]` shape is unverified, so names are read
 * defensively from the documented name keys and everything else ignored.
 */
export function normalizeDataGraphs(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<DataGraph> {
  const entries = extractCollection(raw, 'Data Graphs');
  const items: DataGraph[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const developerName = firstString(entry, ['developerName', 'apiName', 'name']);
    if (!developerName) {
      skipped += 1;
      continue;
    }
    const dgObject = isRecord(entry.dgObject) ? entry.dgObject : null;
    const relatedObjectNames: string[] = [];
    const seenRelated = new Set<string>();
    const related = dgObject?.relatedObjects;
    if (Array.isArray(related)) {
      for (const item of related) {
        const name = isRecord(item)
          ? firstString(item, ['developerName', 'name', 'objectName', 'memberDmoName'])
          : asString(item);
        if (!name || seenRelated.has(name)) continue;
        seenRelated.add(name);
        relatedObjectNames.push(name);
      }
    }
    items.push({
      developerName,
      description: firstString(entry, ['description', 'desc']),
      dataspaceName: firstString(entry, ['dataspaceName', 'dataSpaceName', 'dataSpace']),
      status: firstString(entry, ['status']),
      version: firstString(entry, ['version']),
      primaryObjectName: firstString(entry, ['primaryObjectName']),
      primaryObjectType: firstString(entry, ['primaryObjectType']),
      memberDmoName: (dgObject ? firstString(dgObject, ['memberDmoName']) : null)
        ?? firstString(entry, ['memberDmoName']),
      relatedObjectNames,
      idDmoName: firstString(entry, ['idDmoName'])
        ?? (dgObject ? firstString(dgObject, ['idDmoName']) : null),
      valuesDmoName: firstString(entry, ['valuesDmoName'])
        ?? (dgObject ? firstString(dgObject, ['valuesDmoName']) : null),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

function uniqueNames(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    names.push(value);
  }
  return names;
}

/**
 * Data Action definitions only: source objects/types, data graph names, and
 * target names. Conditions (expressions and values), subscriber keys,
 * external record identifiers, and projected fields are never copied.
 */
export function normalizeDataActions(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<DataAction> {
  const entries = extractCollection(raw, 'Data Actions');
  const items: DataAction[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const developerName = firstString(entry, ['developerName', 'apiName', 'name']);
    if (!developerName) {
      skipped += 1;
      continue;
    }

    const sources: DataAction['sources'] = [];
    if (Array.isArray(entry.dataActionSources)) {
      for (const source of entry.dataActionSources) {
        if (!isRecord(source)) continue;
        const objectName = firstString(source, ['objectName', 'objectDevName']);
        if (!objectName) continue;
        sources.push({
          objectName,
          objectType: firstString(source, ['objectType', 'type']),
          subscriptionModes: namesFromRows(source.subscriptionModes),
        });
      }
    }

    const dataGraphNames: (string | null)[] = [];
    if (Array.isArray(entry.dataActionEnrichmentProperties)) {
      for (const enrichment of entry.dataActionEnrichmentProperties) {
        if (isRecord(enrichment)) dataGraphNames.push(firstString(enrichment, ['dataGraphApiName', 'dataGraphName']));
      }
    }
    if (Array.isArray(entry.actionConditions)) {
      for (const condition of entry.actionConditions) {
        if (isRecord(condition)) dataGraphNames.push(firstString(condition, ['dataGraphName', 'dataGraphApiName']));
      }
    }

    const targetNames: (string | null)[] = [];
    if (Array.isArray(entry.dataActionTargets)) {
      for (const target of entry.dataActionTargets) {
        targetNames.push(isRecord(target)
          ? firstString(target, ['apiName', 'developerName', 'name'])
          : asString(target));
      }
    }

    items.push({
      developerName,
      label: firstString(entry, ['masterLabel', 'label']),
      description: firstString(entry, ['description', 'desc']),
      dataActionStatus: firstString(entry, ['dataActionStatus', 'status']),
      lastActionStatusDateTime: firstString(entry, ['lastActionStatusDateTime']),
      lastActionStatusErrorCode: firstString(entry, ['lastActionStatusErrorCode']),
      isRealTimeAction: firstBoolean(entry, ['isRealTimeAction', 'realTimeAction']),
      dataSpace: firstString(entry, ['dataSpaceDevName', 'dataSpace', 'dataSpaceName']),
      sources,
      dataGraphNames: uniqueNames(dataGraphNames),
      targetNames: uniqueNames(targetNames),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

/**
 * Data Action Target definitions only (apiName/label/status/type). The
 * `config` object — webhook endpoints, credentials, org ids — is never
 * stored; the schema has no field for it.
 */
export function normalizeDataActionTargets(
  raw: unknown,
  context: NormalizeContext,
): NormalizedCollection<DataActionTarget> {
  const entries = extractCollection(raw, 'Data Action Targets');
  const items: DataActionTarget[] = [];
  let skipped = 0;

  for (const entry of entries) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    const apiName = firstString(entry, ['apiName', 'developerName', 'name']);
    if (!apiName) {
      skipped += 1;
      continue;
    }
    items.push({
      apiName,
      label: firstString(entry, ['label', 'masterLabel']),
      status: firstString(entry, ['status']),
      type: firstString(entry, ['type']),
      provenance: makeProvenance(context),
    });
  }

  return { items, skipped };
}

/**
 * Conservative inference: a field named <Object>Id suggests a link to a DMO
 * whose name contains <Object>. Every resulting edge is marked inferred and
 * carries derived provenance so it is never mistaken for source metadata.
 */
/** Lookup keys for one DMO: full name, suffix-stripped stems, and the first name segment. */
function inferredLookupKeys(apiNameLower: string): string[] {
  const keys = new Set<string>([apiNameLower]);
  const withoutSuffixGroups = apiNameLower.replace(/(_+[a-z0-9]+)+$/, '');
  if (withoutSuffixGroups) keys.add(withoutSuffixGroups);
  let stem = withoutSuffixGroups || apiNameLower;
  for (;;) {
    const stripped = stem.replace(/_(dmo|dlm|dll|dtm)$/i, '');
    if (stripped === stem) break;
    stem = stripped;
    keys.add(stem);
  }
  const firstSegment = apiNameLower.split('_')[0];
  if (firstSegment) keys.add(firstSegment);
  return [...keys];
}

export function deriveInferredRelationships(dmos: DataModelObject[], context: NormalizeContext): RelationshipEdge[] {
  const candidates = dmos.map((dmo) => {
    const apiName = dmo.apiName.toLowerCase();
    const label = (dmo.label ?? dmo.apiName).toLowerCase();
    return { dmo, apiName, label, combined: `${apiName} ${label}` };
  });
  // Index candidates once: the previous per-field substring scan was
  // O(DMOs² × fields) and ran on every discovery page commit, so a large
  // org spent seconds re-deriving edges it had already derived. Preference
  // order per field is exact stem, exact label, name prefix, then a
  // bigram-filtered substring scan — an exact object beats an earlier
  // candidate whose label merely contains the field's base name.
  const byStem = new Map<string, number[]>();
  const byLabel = new Map<string, number[]>();
  const byBigram = new Map<string, number[]>();
  const addToIndex = (index: Map<string, number[]>, key: string, candidateIndex: number) => {
    const existing = index.get(key);
    if (existing) existing.push(candidateIndex);
    else index.set(key, [candidateIndex]);
  };
  candidates.forEach((candidate, candidateIndex) => {
    for (const key of inferredLookupKeys(candidate.apiName)) addToIndex(byStem, key, candidateIndex);
    addToIndex(byLabel, candidate.label, candidateIndex);
    const bigrams = new Set<string>();
    for (let index = 0; index + 1 < candidate.combined.length; index += 1) {
      bigrams.add(candidate.combined.slice(index, index + 2));
    }
    for (const bigram of bigrams) addToIndex(byBigram, bigram, candidateIndex);
  });
  const sortedStemKeys = [...byStem.keys()].sort();
  const sortedLabelKeys = [...byLabel.keys()].sort();
  const firstNotSelf = (indexes: readonly number[] | undefined, selfIndex: number) =>
    indexes?.find((index) => index !== selfIndex);
  const prefixMatch = (sortedKeys: readonly string[], index: Map<string, number[]>, base: string, selfIndex: number) => {
    let low = 0;
    let high = sortedKeys.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (sortedKeys[middle]! < base) low = middle + 1;
      else high = middle;
    }
    for (let keyIndex = low; keyIndex < sortedKeys.length; keyIndex += 1) {
      const key = sortedKeys[keyIndex]!;
      if (!key.startsWith(base)) break;
      const found = firstNotSelf(index.get(key), selfIndex);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const findTarget = (base: string, selfIndex: number): (typeof candidates)[number] | undefined => {
    const exactStem = firstNotSelf(byStem.get(base), selfIndex);
    if (exactStem !== undefined) return candidates[exactStem];
    const exactLabel = firstNotSelf(byLabel.get(base), selfIndex);
    if (exactLabel !== undefined) return candidates[exactLabel];
    const stemPrefix = prefixMatch(sortedStemKeys, byStem, base, selfIndex);
    if (stemPrefix !== undefined) return candidates[stemPrefix];
    const labelPrefix = prefixMatch(sortedLabelKeys, byLabel, base, selfIndex);
    if (labelPrefix !== undefined) return candidates[labelPrefix];
    const bigramCandidates = byBigram.get(base.slice(0, 2)) ?? [];
    for (const index of bigramCandidates) {
      if (index !== selfIndex && candidates[index]!.combined.includes(base)) return candidates[index];
    }
    return undefined;
  };

  const edges: RelationshipEdge[] = [];
  const seen = new Set<string>();

  candidates.forEach((candidate, candidateIndex) => {
    for (const field of candidate.dmo.fields) {
      const match = /^(.+?)Id$/i.exec(field.apiName);
      if (!match) continue;
      const base = match[1]!.toLowerCase();
      if (base.length < 2) continue;

      const target = findTarget(base, candidateIndex);
      if (!target) continue;

      const id = `inferred:${candidate.dmo.apiName}:${target.dmo.apiName}:${field.apiName}`;
      if (seen.has(id)) continue;
      seen.add(id);
      edges.push({
        id,
        source: candidate.dmo.apiName,
        target: target.dmo.apiName,
        label: field.apiName,
        cardinality: null,
        certainty: 'inferred',
        provenance: makeProvenance(context, 'derived'),
      });
    }
  });

  return edges;
}
