import { z } from 'zod';
import { apiVersionStatusSchema } from './compatibility.ts';
import { transformExplanationSchema, transformFieldFlowSchema } from './transformSteps.ts';
import { fieldReferenceSchema, insightFieldSchema } from './definitions.ts';

/**
 * The inventory path: the order data flows through an org, as shown on the
 * Dashboard. This order is also the loading priority — when CLI lanes are
 * contended, earlier families start first (see `progressive.ts`, which
 * derives its core and optional selections from this list). Reordering
 * entries here reorders loading starts and path-shaped listings together;
 * it does not change any family's measured page size or lane counts.
 */
export const INVENTORY_PATH_FAMILIES = [
  'data-spaces',
  'data-streams',
  'dlos',
  'mappings',
  'dmos',
  'data-transforms',
  'identity-resolutions',
  'data-graphs',
  'data-actions',
  'data-action-targets',
  'calculated-insights',
  'segments',
  'activations',
  'activation-targets',
] as const;

export const RESOURCE_FAMILIES = INVENTORY_PATH_FAMILIES;

export type ResourceFamily = (typeof INVENTORY_PATH_FAMILIES)[number];

/**
 * Optional families load after the core families, never hold up the core
 * "done" state, and stay quiet when an org cannot provide them. They can be
 * switched off in Settings (see `dcat.optionalFamilies`). Listed in
 * inventory-path order (see `INVENTORY_PATH_FAMILIES`).
 */
export const OPTIONAL_FAMILIES = [
  'identity-resolutions',
  'data-graphs',
  'data-actions',
  'data-action-targets',
  'calculated-insights',
  'segments',
  'activations',
  'activation-targets',
] as const;

export type OptionalFamily = (typeof OPTIONAL_FAMILIES)[number];

const OPTIONAL_FAMILY_SET: ReadonlySet<string> = new Set<string>(OPTIONAL_FAMILIES);

export function isOptionalFamily(family: string): family is OptionalFamily {
  return OPTIONAL_FAMILY_SET.has(family);
}

export const RETRIEVAL_STATUSES = [
  'not-started',
  'available',
  'unsupported',
  'forbidden',
  'error',
  'partial',
] as const;

export type RetrievalStatus = (typeof RETRIEVAL_STATUSES)[number];

export const retrievalStatusSchema = z.enum(RETRIEVAL_STATUSES);

export const resourceProvenanceSchema = z.object({
  orgId: z.string(),
  orgAlias: z.string(),
  sourceEndpoint: z.string(),
  apiVersion: z.string(),
  retrievedAt: z.string(),
  confidence: z.enum(['source', 'derived']),
});

export type ResourceProvenance = z.infer<typeof resourceProvenanceSchema>;

export const orgSummarySchema = z.object({
  alias: z.string(),
  username: z.string().nullish(),
  orgId: z.string().nullish(),
  instanceUrl: z.string().nullish(),
  loginUrl: z.string().nullish(),
  environment: z.enum(['production', 'sandbox', 'scratch', 'dev-hub', 'other', 'unknown']),
  connectedStatus: z.string().nullish(),
  isDefault: z.boolean(),
  isDevHub: z.boolean(),
  source: z.enum(['salesforce-cli', 'demo-fixture']),
});

export type OrgSummary = z.infer<typeof orgSummarySchema>;

export interface OrgEnvironmentInput {
  environment?: OrgSummary['environment'] | null;
  instanceUrl?: string | null;
  loginUrl?: string | null;
  isDevHub?: boolean | null;
  isSandbox?: boolean | null;
  isScratch?: boolean | null;
}

function hostnameOf(value: string | null | undefined): string {
  if (!value) return '';
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Salesforce CLI output varies by org type. Prefer explicit auth metadata, then
 * well-known hostnames, without treating every hyphenated My Domain as a sandbox.
 */
export function inferOrgEnvironment(input: OrgEnvironmentInput): OrgSummary['environment'] {
  if (input.environment && input.environment !== 'unknown') return input.environment;

  const hosts = [hostnameOf(input.instanceUrl), hostnameOf(input.loginUrl)].filter(Boolean);
  const isScratch = input.isScratch === true
    || hosts.some((host) => host.includes('.scratch.') || host.includes('.trailblaze.'));
  const isSandbox = input.isSandbox === true
    || hosts.some((host) => host === 'test.salesforce.com' || host.includes('.sandbox.'));
  const isProduction = input.isSandbox === false
    || hosts.some((host) => host === 'login.salesforce.com' || host.endsWith('.my.salesforce.com'));

  if (isScratch) return 'scratch';
  if (input.isDevHub === true) return 'dev-hub';
  if (isSandbox) return 'sandbox';
  if (isProduction) return 'production';
  return 'unknown';
}

export const apiCapabilitySchema = z.object({
  family: z.enum([...RESOURCE_FAMILIES, 'api-versions']),
  status: z.enum(RETRIEVAL_STATUSES),
  endpoint: z.string(),
  apiVersion: z.string().nullish(),
  message: z.string().nullish(),
  durationMs: z.number().nullish(),
  itemCount: z.number().nullish(),
});

export type ApiCapability = z.infer<typeof apiCapabilitySchema>;

export const dataFieldSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  dataType: z.string().nullish(),
  description: z.string().nullish(),
  isPrimaryKey: z.boolean(),
  isNullable: z.boolean().nullish(),
  provenance: resourceProvenanceSchema,
});

export type DataField = z.infer<typeof dataFieldSchema>;

export const dataSpaceSchema = z.object({
  id: z.string().nullish(),
  apiName: z.string(),
  label: z.string().nullish(),
  description: z.string().nullish(),
  isDefault: z.boolean().nullish(),
  provenance: resourceProvenanceSchema,
});

export type DataSpace = z.infer<typeof dataSpaceSchema>;

export const dataLakeObjectSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  category: z.string().nullish(),
  dataSpace: z.string().nullish(),
  source: z.string().nullish(),
  fields: z.array(dataFieldSchema),
  provenance: resourceProvenanceSchema,
});

export type DataLakeObject = z.infer<typeof dataLakeObjectSchema>;

export const dataModelObjectSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  category: z.string().nullish(),
  dataSpace: z.string().nullish(),
  isCustom: z.boolean().nullish(),
  /** Source `isEnabled` flag; used to avoid mapping lookups for unused standard DMOs. */
  isEnabled: z.boolean().nullish(),
  hasExternalDataLakeObjectMappings: z.boolean().nullish(),
  fields: z.array(dataFieldSchema),
  provenance: resourceProvenanceSchema,
});

export type DataModelObject = z.infer<typeof dataModelObjectSchema>;

export const dataMappingSchema = z.object({
  apiName: z.string().nullish(),
  sourceObject: z.string(),
  targetObject: z.string(),
  fieldMappings: z.array(
    z.object({
      sourceField: z.string(),
      targetField: z.string(),
      transformation: z.string().nullish(),
    }),
  ),
  provenance: resourceProvenanceSchema,
});

export type DataMapping = z.infer<typeof dataMappingSchema>;

/** Best-effort provenance for connector catalog and connection lookups. */
export const connectorLookupSchema = z.object({
  endpoints: z.array(z.string()),
  apiVersion: z.string(),
  retrievedAt: z.string(),
});

export type ConnectorLookup = z.infer<typeof connectorLookupSchema>;

export const dataStreamSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  /** Raw connector code from stream metadata, preserved for stable joins and exports. */
  sourceConnector: z.string().nullish(),
  /** Human-readable connector type resolved from the Data 360 connector catalog. */
  sourceConnectorLabel: z.string().nullish(),
  /** Connection name embedded in the stream, before any catalog lookup. */
  sourceConnectionName: z.string().nullish(),
  /** Configured connection label resolved from /ssot/connections. */
  sourceConnectionLabel: z.string().nullish(),
  sourceConnectionStatus: z.string().nullish(),
  sourceDataSource: z.string().nullish(),
  connectorLookup: connectorLookupSchema.nullish(),
  targetDlo: z.string().nullish(),
  /** Directly attributed when Salesforce returns `dataSpaceInfo`; otherwise joined from the target DLO. */
  dataSpace: z.string().nullish(),
  status: z.string().nullish(),
  refreshMetadata: z.string().nullish(),
  /**
   * Outcome of the most recent run (for example SUCCESS, or NONE when it has never run). Kept apart
   * from `status`, which says whether the stream is active, because "active but failing" is the case
   * worth finding. Metadata only: no record counts and nothing about the rows ingested.
   */
  lastRunStatus: z.string().nullish(),
  /** When that run finished, as an ISO timestamp. Compare it with the schedule to spot a stale stream. */
  lastRefreshAt: z.string().nullish(),
  /** How the stream is fed (a connector, Salesforce CRM, an external source, a packaged data kit). */
  streamType: z.string().nullish(),
  provenance: resourceProvenanceSchema,
});

export type DataStream = z.infer<typeof dataStreamSchema>;

export const transformVisualNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.string().nullish(),
  action: z.string().nullish(),
  description: z.string().nullish(),
  top: z.number(),
  left: z.number(),
  fieldCount: z.number().nullish(),
  sourceCount: z.number().nullish(),
  summary: z.array(z.string()),
});

export type TransformVisualNode = z.infer<typeof transformVisualNodeSchema>;

export const transformVisualEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  label: z.string().nullish(),
});

export type TransformVisualEdge = z.infer<typeof transformVisualEdgeSchema>;

export const transformVisualDefinitionSchema = z.object({
  name: z.string().nullish(),
  label: z.string().nullish(),
  version: z.string().nullish(),
  layout: z.enum(['source', 'generated']),
  nodes: z.array(transformVisualNodeSchema),
  edges: z.array(transformVisualEdgeSchema),
  truncated: z.boolean(),
});

export type TransformVisualDefinition = z.infer<typeof transformVisualDefinitionSchema>;

export const dataTransformSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  status: z.string().nullish(),
  description: z.string().nullish(),
  id: z.string().nullish(),
  type: z.string().nullish(),
  inputs: z.array(z.string()).nullish(),
  outputs: z.array(z.string()).nullish(),
  lastRunStatus: z.string().nullish(),
  lastRunAt: z.string().nullish(),
  schedule: z.string().nullish(),
  definition: z.string().nullish(),
  /** Read-only canvas model extracted from Salesforce's own UI metadata when present. */
  visualDefinition: transformVisualDefinitionSchema.nullish(),
  /**
   * Compact source-field -> output-field links derived from the step graph
   * (bounded; the full explanation lives on the lazy transform bundle).
   */
  fieldFlow: z.array(transformFieldFlowSchema).nullish(),
  dataSpace: z.string().nullish(),
  createdAt: z.string().nullish(),
  modifiedAt: z.string().nullish(),
  owner: z.string().nullish(),
  raw: z.unknown().nullish(),
  provenance: resourceProvenanceSchema,
});

export type DataTransform = z.infer<typeof dataTransformSchema>;

/**
 * A Calculated Insight's definition: names, statuses, and how the KPI is
 * computed (its SQL and the formula behind each field). That is metadata about
 * the calculation; the rows it produces are never read. Literals that look
 * personal (emails, phone numbers) are masked, and the SQL is length-bounded.
 */
export const calculatedInsightSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  dataSpace: z.string().nullish(),
  status: z.string().nullish(),
  calculatedInsightStatus: z.string().nullish(),
  lastRunStatus: z.string().nullish(),
  lastRunAt: z.string().nullish(),
  /** De-duplicated source object names from dimensions and measures. */
  sources: z.array(z.string()),
  /** The SQL this insight runs, decoded and bounded. Absent for builder-made metrics. */
  expression: z.string().nullish(),
  definitionType: z.string().nullish(),
  /** Each dimension and measure with the formula that builds it. */
  fields: z.array(insightFieldSchema).nullish(),
  /** Qualified `Object.field` references the SQL and formulas read. */
  referencedFields: z.array(fieldReferenceSchema).nullish(),
  provenance: resourceProvenanceSchema,
});

export type CalculatedInsight = z.infer<typeof calculatedInsightSchema>;

/**
 * A Segment's definition: who it targets and the rule that builds it, as plain
 * language plus the fields the rule reads. Member counts, parameters, and
 * creator/modifier identities are deliberately absent: the audience's members
 * are people data and are never read. Literals that look personal are masked.
 */
export const segmentSchema = z.object({
  apiName: z.string(),
  displayName: z.string().nullish(),
  description: z.string().nullish(),
  dataSpace: z.string().nullish(),
  segmentOnApiName: z.string().nullish(),
  segmentStatus: z.string().nullish(),
  segmentType: z.string().nullish(),
  publishStatus: z.string().nullish(),
  publishInterval: z.string().nullish(),
  lookbackPeriod: z.string().nullish(),
  lastPublishedEndDateTime: z.string().nullish(),
  segmentMembershipTable: z.string().nullish(),
  marketSegmentId: z.string().nullish(),
  /** The segment's filter rule in plain language; absent when it is not a filter tree. */
  criteriaText: z.string().nullish(),
  /** Qualified fields the rule reads. */
  criteriaFields: z.array(fieldReferenceSchema).nullish(),
  provenance: resourceProvenanceSchema,
});

export type Segment = z.infer<typeof segmentSchema>;

/**
 * An Activation's definition only: which segment it activates and which
 * target it sends to. Member/record data (`/activations/{id}/data`) is
 * never read, and creator/modifier identities are not stored.
 */
export const activationSchema = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  developerName: z.string().nullish(),
  status: z.string().nullish(),
  activationType: z.string().nullish(),
  processingType: z.string().nullish(),
  refreshType: z.string().nullish(),
  lastPublishStatus: z.string().nullish(),
  dataSpaceName: z.string().nullish(),
  segmentApiName: z.string().nullish(),
  segmentId: z.string().nullish(),
  marketSegmentId: z.string().nullish(),
  activationTargetId: z.string().nullish(),
  activationTargetName: z.string().nullish(),
  provenance: resourceProvenanceSchema,
});

export type Activation = z.infer<typeof activationSchema>;

/** An Activation Target's definition only; endpoint configuration is never stored. */
export const activationTargetSchema = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  description: z.string().nullish(),
  platformName: z.string().nullish(),
  platformType: z.string().nullish(),
  status: z.string().nullish(),
  dataSpaceName: z.string().nullish(),
  provenance: resourceProvenanceSchema,
});

export type ActivationTarget = z.infer<typeof activationTargetSchema>;

export const identityMatchCriterionSchema = z.object({
  entityName: z.string().nullish(),
  fieldName: z.string().nullish(),
  matchMethodType: z.string().nullish(),
});

export const identityMatchRuleSchema = z.object({
  label: z.string().nullish(),
  criteria: z.array(identityMatchCriterionSchema).default([]),
});

/**
 * Identity Resolution ruleset definitions only. Profile counts, rates, and
 * filters are deliberately absent: unified-profile outcomes are people data.
 */
export const identityReconciliationRuleSchema = z.object({
  entityName: z.string().nullish(),
  ruleType: z.string().nullish(),
  linkDmoName: z.string().nullish(),
  unifiedDmoName: z.string().nullish(),
  fieldNames: z.array(z.string()).default([]),
  sourceNames: z.array(z.string()).default([]),
});

export const identityResolutionSchema = z.object({
  id: z.string().nullish(),
  rulesetId: z.string().nullish(),
  label: z.string().nullish(),
  dataSpaceName: z.string().nullish(),
  objectApiName: z.string().nullish(),
  secondaryDmo: z.string().nullish(),
  configurationType: z.string().nullish(),
  rulesetStatus: z.string().nullish(),
  lastJobStatus: z.string().nullish(),
  lastJobCompleted: z.string().nullish(),
  doesRunAutomatically: z.boolean().nullish(),
  isCaseSensitive: z.boolean().nullish(),
  matchRules: z.array(identityMatchRuleSchema).default([]),
  reconciliationRules: z.array(identityReconciliationRuleSchema).default([]),
  provenance: resourceProvenanceSchema,
});

export type IdentityResolution = z.infer<typeof identityResolutionSchema>;

/**
 * A Data Graph's definition only: which DMOs participate and which object
 * anchors the graph. Field lists, filter/recency criteria, and extended
 * properties are deliberately absent — only relationship names are kept.
 * `idDmoName`/`valuesDmoName` name generated tables and are plain text.
 */
export const dataGraphSchema = z.object({
  developerName: z.string(),
  description: z.string().nullish(),
  dataspaceName: z.string().nullish(),
  status: z.string().nullish(),
  version: z.string().nullish(),
  primaryObjectName: z.string().nullish(),
  primaryObjectType: z.string().nullish(),
  memberDmoName: z.string().nullish(),
  relatedObjectNames: z.array(z.string()).default([]),
  idDmoName: z.string().nullish(),
  valuesDmoName: z.string().nullish(),
  provenance: resourceProvenanceSchema,
});

export type DataGraph = z.infer<typeof dataGraphSchema>;

export const dataActionSourceSchema = z.object({
  objectName: z.string().nullish(),
  objectType: z.string().nullish(),
  subscriptionModes: z.array(z.string()).default([]),
});

/**
 * A Data Action's definition only: source objects, data graphs, and target
 * names. Trigger conditions, subscriber keys, external record identifiers,
 * and projected fields are deliberately absent.
 */
export const dataActionSchema = z.object({
  developerName: z.string(),
  label: z.string().nullish(),
  description: z.string().nullish(),
  dataActionStatus: z.string().nullish(),
  lastActionStatusDateTime: z.string().nullish(),
  lastActionStatusErrorCode: z.string().nullish(),
  isRealTimeAction: z.boolean().nullish(),
  dataSpace: z.string().nullish(),
  sources: z.array(dataActionSourceSchema).default([]),
  dataGraphNames: z.array(z.string()).default([]),
  targetNames: z.array(z.string()).default([]),
  provenance: resourceProvenanceSchema,
});

export type DataAction = z.infer<typeof dataActionSchema>;

/**
 * A Data Action Target's definition only. There is intentionally no
 * `config` field: target configuration can hold webhook endpoints (with
 * credentials) or org ids, which DCAT never stores.
 */
export const dataActionTargetSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  status: z.string().nullish(),
  type: z.string().nullish(),
  provenance: resourceProvenanceSchema,
});

export type DataActionTarget = z.infer<typeof dataActionTargetSchema>;

export const transformRunSchema = z.object({
  id: z.string(),
  status: z.string().nullish(),
  startedAt: z.string().nullish(),
  endedAt: z.string().nullish(),
  durationMs: z.number().nullish(),
  recordsProcessed: z.number().nullish(),
  message: z.string().nullish(),
  provenance: resourceProvenanceSchema,
});

export type TransformRun = z.infer<typeof transformRunSchema>;

export const transformScheduleSchema = z.object({
  cadence: z.string().nullish(),
  timezone: z.string().nullish(),
  nextRunAt: z.string().nullish(),
  lastRunAt: z.string().nullish(),
  enabled: z.boolean().nullish(),
  raw: z.unknown().nullish(),
  provenance: resourceProvenanceSchema,
});

export type TransformSchedule = z.infer<typeof transformScheduleSchema>;

export const transformBundleSchema = z.object({
  transform: dataTransformSchema.nullable(),
  /** Plain-language steps and field lineage, computed where the definition is read. */
  explanation: transformExplanationSchema.nullish(),
  runs: z.array(transformRunSchema),
  schedule: transformScheduleSchema.nullable(),
  sections: z.object({
    detail: retrievalStatusSchema,
    runHistory: retrievalStatusSchema,
    schedule: retrievalStatusSchema,
  }),
  messages: z.object({
    detail: z.string().nullish(),
    runHistory: z.string().nullish(),
    schedule: z.string().nullish(),
  }),
});

export type TransformBundle = z.infer<typeof transformBundleSchema>;

export const relationshipEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  label: z.string().nullish(),
  cardinality: z.string().nullish(),
  /** Source status when the endpoint supplies one; never inferred by DCAT. */
  status: z.string().nullish(),
  /** Explicit target-side join field when the endpoint supplies one. */
  targetField: z.string().nullish(),
  certainty: z.enum(['confirmed', 'inferred', 'unknown']),
  provenance: resourceProvenanceSchema,
});

export type RelationshipEdge = z.infer<typeof relationshipEdgeSchema>;

export const retrievalWarningSchema = z.object({
  family: z.string(),
  code: z.string(),
  message: z.string(),
  severity: z.enum(['info', 'warning', 'error']),
});

export type RetrievalWarning = z.infer<typeof retrievalWarningSchema>;

export const DISCOVERY_SESSION_STATES = ['running', 'partial', 'complete', 'failed'] as const;
export type DiscoverySessionState = (typeof DISCOVERY_SESSION_STATES)[number];

export const FAMILY_PROGRESS_STATES = [
  'not-started',
  'running',
  'partial',
  'complete',
  'failed',
  'skipped',
] as const;
export type FamilyProgressState = (typeof FAMILY_PROGRESS_STATES)[number];

/**
 * Slow per-DMO lookups keep a family active after its row count stops moving.
 * `total` is only present when every eligible DMO is already known.
 */
export const DISCOVERY_ACTIVITY_PHASES = ['mapping-lookups', 'relationship-lookups'] as const;
export type DiscoveryActivityPhase = (typeof DISCOVERY_ACTIVITY_PHASES)[number];

export const discoveryActivitySchema = z.object({
  phase: z.enum(DISCOVERY_ACTIVITY_PHASES),
  completed: z.number().int().nonnegative(),
  /** Active plus not-yet-queued lookups; distinct from a final `total`. */
  pending: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().nullable(),
  /** When this phase was first observed; elapsed time is derived, never faked. */
  startedAt: z.string(),
});

export type DiscoveryActivity = z.infer<typeof discoveryActivitySchema>;

/**
 * Per-family retrieval counters. `total` is the conservative page-derived value;
 * `expectedTotal` is only set when Salesforce reports an authoritative final
 * count before or during loading. The UI must never turn an unknown total into
 * a misleading denominator.
 */
export const familyProgressSchema = z.object({
  family: z.enum(RESOURCE_FAMILIES),
  status: z.enum(FAMILY_PROGRESS_STATES),
  loaded: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().nullable(),
  expectedTotal: z.number().int().nonnegative().nullable().optional(),
  expectedTotalSource: z.enum(['preflight', 'response']).nullable().optional(),
  pagesFetched: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  /** Current sub-phase while rows stay static during per-DMO lookups. */
  activity: discoveryActivitySchema.nullish(),
  error: z.string().nullish(),
  /** Classification behind `error`; retry UI must not offer forbidden/unsupported families. */
  errorStatus: retrievalStatusSchema.nullish(),
});

export type FamilyProgress = z.infer<typeof familyProgressSchema>;

export const discoveryProgressSchema = z.object({
  sessionId: z.string(),
  generation: z.string(),
  state: z.enum(DISCOVERY_SESSION_STATES),
  loaded: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().nullable(),
  families: z.array(familyProgressSchema),
  message: z.string().nullish(),
});

export type DiscoveryProgress = z.infer<typeof discoveryProgressSchema>;

/**
 * A reported-vs-loaded gap at or below this is Salesforce-side noise, not a
 * replay trigger — and, once settled, not a missing-rows claim either.
 * Shared by discovery (retry adjudication) and the web (count denominators).
 */
export function countGapTolerance(expected: number): number {
  return Math.max(2, Math.ceil(expected * 0.01));
}

export const inventorySnapshotSchema = z.object({
  org: orgSummarySchema,
  apiVersion: z.string().nullish(),
  generatedAt: z.string(),
  mode: z.enum(['live', 'demo']),
  capabilities: z.array(apiCapabilitySchema),
  dataSpaces: z.array(dataSpaceSchema),
  dlos: z.array(dataLakeObjectSchema),
  dmos: z.array(dataModelObjectSchema),
  mappings: z.array(dataMappingSchema),
  dataStreams: z.array(dataStreamSchema),
  dataTransforms: z.array(dataTransformSchema),
  calculatedInsights: z.array(calculatedInsightSchema).default([]),
  segments: z.array(segmentSchema).default([]),
  activations: z.array(activationSchema).default([]),
  activationTargets: z.array(activationTargetSchema).default([]),
  identityResolutions: z.array(identityResolutionSchema).default([]),
  dataGraphs: z.array(dataGraphSchema).default([]),
  dataActions: z.array(dataActionSchema).default([]),
  dataActionTargets: z.array(dataActionTargetSchema).default([]),
  relationships: z.array(relationshipEdgeSchema),
  warnings: z.array(retrievalWarningSchema),
  progress: discoveryProgressSchema.optional(),
});

export type InventorySnapshot = z.infer<typeof inventorySnapshotSchema>;

export const cliStatusSchema = z.object({
  installed: z.boolean(),
  version: z.string().nullish(),
  error: z.string().nullish(),
});

export type CliStatus = z.infer<typeof cliStatusSchema>;

export const connectorHealthSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  mode: z.enum(['live', 'demo']),
  version: z.string(),
  time: z.string(),
  cli: cliStatusSchema,
  compatibility: apiVersionStatusSchema.nullish(),
});

export type ConnectorHealth = z.infer<typeof connectorHealthSchema>;

export const sessionInfoSchema = z.object({
  token: z.string(),
  mode: z.enum(['live', 'demo']),
});

export type SessionInfo = z.infer<typeof sessionInfoSchema>;
