import type {
  DataTransform,
  RetrievalStatus,
  TransformBundle,
  TransformExplanation,
  TransformRun,
  TransformSchedule,
} from '@dcat/core';
import { explainTransform } from '@dcat/core';
import { CliError, redactSensitive, safeErrorMessage } from '@dcat/salesforce-cli';
import { classifyRestFailure, isOutputLimitMessage } from './capabilities.ts';
import type { RestClient } from './discover.ts';
import { extractHttpStatus, fetchCollection } from './discover.ts';
import { buildTransformDetailPath, buildTransformRunHistoryPath, buildTransformSchedulePath } from './endpoints.ts';
import {
  extractCollection,
  firstBooleanValue,
  firstNumberValue,
  firstStringValue,
  isRecord,
  makeProvenance,
  normalizeDataTransforms,
  parseJsonResponse,
  toDefinitionText,
} from './normalize.ts';
import type { NormalizeContext } from './normalize.ts';

export const MAX_TRANSFORM_RUN_PAGES = 20;

/**
 * Relay responses have a hard 5 MiB cap and transform bundles cannot be split
 * like inventory snapshots. Keep one transform's raw definition below that cap
 * before the bridge tries to relay it.
 */
export const MAX_TRANSFORM_METADATA_BYTES = 512 * 1024;
/**
 * Run history has no byte cap of its own: twenty pages of bulky rows can
 * exceed the relay's 5 MiB response cap and fail the whole bundle. Keep the
 * retained runs within a budget sized like the other sections.
 */
export const MAX_TRANSFORM_RUN_BYTES = 1024 * 1024;
const OMITTED_METADATA_MESSAGE = 'Large transform metadata was omitted to keep this view responsive.';

export interface FetchTransformBundleOptions {
  client: RestClient;
  alias: string;
  apiVersion: string;
  id: string;
  /** Transform metadata from the inventory list, used when detail retrieval fails. */
  seed?: DataTransform | null;
  maxPages?: number;
  /** Cancellation forwarded to every detail/run-history/schedule read. */
  signal?: AbortSignal;
  /**
   * `interactive` puts the detail read ahead of queued background discovery
   * reads. Use it only when a person is waiting on this transform.
   */
  priority?: 'background' | 'interactive';
  /**
   * Fetch only the definition and its explanation: no run history and no
   * schedule. That is one CLI read instead of three or more, so a question
   * about how a transform works does not wait on data it will not use. The
   * bundle it returns reports the skipped sections as `not-started` and must
   * not be cached where the full Transform view expects run history.
   */
  explanationOnly?: boolean;
}

interface SectionState {
  status: RetrievalStatus;
  message: string;
}

type FailureStatus = Extract<RetrievalStatus, 'forbidden' | 'unsupported' | 'error'>;

const SINGLE_CONTAINER_KEYS = ['dataTransform', 'transform', 'schedule', 'data', 'result', 'response', 'payload'];
const SINGLE_COLLECTION_KEYS = ['dataTransforms', 'transforms', 'records', 'items', 'results', 'runs', 'runHistory', 'transformRuns', 'schedules'];

function sectionFailure(error: unknown): { status: FailureStatus; message: string } {
  const message = safeErrorMessage(error);
  return classifyRestFailure(extractHttpStatus(message), message);
}

/** Keep raw metadata useful for diagnostics without returning credential-shaped values. */
function sanitizeRaw(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  try {
    return JSON.parse(redactSensitive(JSON.stringify(value)));
  } catch {
    return null;
  }
}

function sanitizeTransform(transform: DataTransform): DataTransform {
  return transform.raw === null || transform.raw === undefined
    ? transform
    : { ...transform, raw: sanitizeRaw(transform.raw) };
}

function sanitizeDefinition(value: string | null | undefined): string | null | undefined {
  return value === null || value === undefined ? value : redactSensitive(value);
}

interface Prepared<T> {
  value: T;
  omitted: boolean;
}

function metadataBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value ?? null)).byteLength;
}

function omitIfTooLarge(value: unknown, fallback: unknown): { value: unknown; omitted: boolean } {
  return metadataBytes(value) > MAX_TRANSFORM_METADATA_BYTES
    ? { value: fallback, omitted: true }
    : { value, omitted: false };
}

/** Preserve summary fields while dropping a definition that cannot be relayed. */
function prepareTransform(transform: DataTransform): Prepared<DataTransform> {
  const sanitized = sanitizeTransform(transform);
  const definition = omitIfTooLarge(sanitizeDefinition(sanitized.definition), OMITTED_METADATA_MESSAGE);
  const raw = omitIfTooLarge(sanitized.raw, { omitted: true, reason: OMITTED_METADATA_MESSAGE });
  return {
    value: { ...sanitized, definition: definition.value as string | undefined, raw: raw.value },
    omitted: definition.omitted || raw.omitted,
  };
}

/**
 * Small detail can omit lineage that the inventory list already reported. Keep
 * those summary fields without letting stale seed values override fresh detail.
 */
function mergeCompactSeed(normalized: DataTransform, seed: DataTransform | null): DataTransform {
  if (!seed) return normalized;
  return {
    ...normalized,
    label: normalized.label ?? seed.label,
    status: normalized.status ?? seed.status,
    description: normalized.description ?? seed.description,
    id: normalized.id ?? seed.id,
    type: normalized.type ?? seed.type,
    inputs: normalized.inputs?.length ? normalized.inputs : seed.inputs,
    outputs: normalized.outputs?.length ? normalized.outputs : seed.outputs,
    lastRunStatus: normalized.lastRunStatus ?? seed.lastRunStatus,
    lastRunAt: normalized.lastRunAt ?? seed.lastRunAt,
    schedule: normalized.schedule ?? seed.schedule,
    definition: normalized.definition ?? seed.definition,
    visualDefinition: normalized.visualDefinition ?? seed.visualDefinition,
    dataSpace: normalized.dataSpace ?? seed.dataSpace,
    createdAt: normalized.createdAt ?? seed.createdAt,
    modifiedAt: normalized.modifiedAt ?? seed.modifiedAt,
    owner: normalized.owner ?? seed.owner,
  };
}

/**
 * Step-by-step explanation, computed here (where the full definition is in
 * hand) so it is not lost when the raw definition is too large to relay. The
 * result is redacted like every other detail field.
 */
function buildExplanation(record: Record<string, unknown>, compacted: boolean): TransformExplanation | null {
  try {
    const explained = explainTransform(record);
    const result: TransformExplanation = !explained.supported && compacted
      ? { ...explained, reason: 'Salesforce returned a reduced definition because the output was too large, so the steps cannot be explained.' }
      : explained;
    return fitExplanation(JSON.parse(redactSensitive(JSON.stringify(result))) as TransformExplanation);
  } catch {
    return null;
  }
}

/**
 * The bundle is relayed whole, so an enormous explanation must not push it over the response limit
 * and take the run history and schedule with it. Drop the per-step detail rows first (the sentences
 * carry the meaning), then cut the longest lists, and say so.
 */
export function fitExplanation(explanation: TransformExplanation): TransformExplanation | null {
  if (metadataBytes(explanation) <= MAX_TRANSFORM_METADATA_BYTES) return explanation;
  const slim: TransformExplanation = {
    ...explanation,
    steps: explanation.steps.map((step) => ({ ...step, details: [] })),
    truncated: true,
  };
  if (metadataBytes(slim) <= MAX_TRANSFORM_METADATA_BYTES) return slim;
  const cut: TransformExplanation = {
    ...slim,
    steps: slim.steps.slice(0, 300),
    groups: slim.groups.slice(0, 100).map((group) => ({ ...group, stepIds: group.stepIds.slice(0, 300) })),
    outputs: slim.outputs.slice(0, 5).map((output) => ({
      ...output,
      fields: output.fields.slice(0, 200).map((field) => ({ ...field, via: field.via.slice(0, 8), origins: field.origins.slice(0, 8) })),
      upstreamStepIds: output.upstreamStepIds.slice(0, 300),
    })),
    fieldFlow: slim.fieldFlow.slice(0, 500),
  };
  return metadataBytes(cut) <= MAX_TRANSFORM_METADATA_BYTES ? cut : null;
}

function prepareSchedule(schedule: TransformSchedule): Prepared<TransformSchedule> {
  const raw = omitIfTooLarge(sanitizeRaw(schedule.raw), { omitted: true, reason: OMITTED_METADATA_MESSAGE });
  return { value: { ...schedule, raw: raw.value }, omitted: raw.omitted };
}

/** Accept documented single-resource envelopes without guessing at unknown shapes. */
function unwrapRecord(raw: unknown, label: string): Record<string, unknown> {
  let current = raw;
  for (let depth = 0; depth < 5; depth += 1) {
    if (Array.isArray(current)) {
      current = current[0] ?? null;
      continue;
    }
    if (!isRecord(current)) break;
    const record: Record<string, unknown> = current;
    const nested = SINGLE_CONTAINER_KEYS
      .map((key) => record[key])
      .find((value) => isRecord(value) || Array.isArray(value))
      ?? SINGLE_COLLECTION_KEYS
        .map((key) => record[key])
        .find((value) => Array.isArray(value) && (value as unknown[]).length > 0);
    if (nested !== undefined) {
      current = nested;
      continue;
    }
    if (Object.keys(record).length === 0) break;
    return record;
  }
  throw new CliError('UNEXPECTED_RESPONSE', `The ${label} response did not contain a recognizable object.`);
}

function hasEmptyCollection(raw: unknown): boolean {
  if (Array.isArray(raw)) return raw.length === 0;
  if (!isRecord(raw)) return false;
  return SINGLE_COLLECTION_KEYS.some((key) => Array.isArray(raw[key]) && raw[key].length === 0)
    && !SINGLE_CONTAINER_KEYS.some((key) => isRecord(raw[key]));
}

export function normalizeTransformRuns(raw: unknown, context: NormalizeContext): TransformRun[] {
  const entries = extractCollection(raw, 'Transform Run History', ['histories']);
  const runs: TransformRun[] = [];
  const seenIds = new Set<string>();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    const id = firstStringValue(entry, ['requestId', 'id', 'runId', 'Id', 'executionId']);
    // A run without an id cannot be identified safely; never invent one.
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const startedAt = firstStringValue(entry, ['startedAt', 'startTime', 'startDate', 'started', 'StartTime']);
    const endedAt = firstStringValue(entry, ['endedAt', 'endTime', 'endDate', 'completedAt', 'EndTime']);
    let durationMs = firstNumberValue(entry, ['durationMs', 'duration', 'elapsedMs', 'durationMilliseconds']);
    if (durationMs === null && startedAt && endedAt) {
      const derived = Date.parse(endedAt) - Date.parse(startedAt);
      if (Number.isFinite(derived) && derived >= 0) durationMs = derived;
    }

    runs.push({
      id,
      status: firstStringValue(entry, ['status', 'runStatus', 'result', 'state', 'RunStatus']),
      startedAt,
      endedAt,
      durationMs,
      recordsProcessed: firstNumberValue(entry, [
        'recordsProcessed', 'processedRecords', 'rowsProcessed', 'recordCount', 'processedRows', 'RecordsProcessed',
      ]),
      message: firstStringValue(entry, ['message', 'errorMessage', 'statusMessage', 'error', 'notes', 'Message']),
      provenance: makeProvenance(context),
    });
  }

  return runs;
}

export function normalizeTransformSchedule(raw: unknown, context: NormalizeContext): TransformSchedule {
  const record = unwrapRecord(raw, 'Transform Schedule');
  return {
    cadence: toDefinitionText(
      record.cadence ?? record.frequency ?? record.schedule ?? record.scheduleSummary
        ?? record.interval ?? record.cron ?? record.cronExpression,
    ),
    timezone: firstStringValue(record, ['timezone', 'timeZone', 'tz']),
    nextRunAt: firstStringValue(record, ['nextRunAt', 'nextRun', 'nextFireTime', 'nextScheduledRun']),
    lastRunAt: firstStringValue(record, ['lastRunAt', 'lastRunDate', 'lastFireTime']),
    enabled: firstBooleanValue(record, ['enabled', 'isEnabled', 'active', 'isActive']),
    raw: record,
    provenance: makeProvenance(context),
  };
}

/** Used when the caller already knows no transform endpoints can be requested. */
export function createUnsupportedTransformBundle(seed: DataTransform | null, message: string): TransformBundle {
  return {
    transform: seed,
    runs: [],
    schedule: null,
    sections: { detail: 'unsupported', runHistory: 'unsupported', schedule: 'unsupported' },
    messages: {
      detail: `${message} ${seed ? 'Showing the transform from the inventory list; detail fields were not requested.' : 'No transform metadata could be read.'}`.trim(),
      runHistory: `${message} Run history was not requested.`,
      schedule: `${message} Schedule metadata was not requested.`,
    },
  };
}

/**
 * Lazy, read-only transform detail. Each section is fetched independently so a
 * denied or unsupported subresource never blanks the other sections. Only the
 * three allowlisted GET paths are used; callers cannot pass a URL or path.
 */
export async function fetchTransformBundle(options: FetchTransformBundleOptions): Promise<TransformBundle> {
  const { client, alias, apiVersion, id, seed = null } = options;
  let detailPath = buildTransformDetailPath(id, apiVersion);
  const runHistoryPath = buildTransformRunHistoryPath(id, apiVersion);
  const schedulePath = buildTransformSchedulePath(id, apiVersion);
  const maxPages = Math.min(MAX_TRANSFORM_RUN_PAGES, Math.max(1, options.maxPages ?? MAX_TRANSFORM_RUN_PAGES));
  const base = {
    orgId: seed?.provenance.orgId ?? alias,
    orgAlias: alias,
    retrievedAt: new Date().toISOString(),
  };

  let transform: DataTransform | null = null;
  let explanation: TransformExplanation | null = null;
  let detailState: SectionState;
  try {
    let compacted = false;
    let decoded: unknown;
    const detailOptions = {
      signal: options.signal,
      ...(options.priority ? { priority: options.priority } : {}),
    };
    try {
      decoded = parseJsonResponse(await client.restGet(alias, detailPath, detailOptions), 'Transform Detail');
    } catch (error) {
      // Big includes the full visual graph. A fan-out transform can exceed the
      // CLI output cap before DCAT can trim it, so retry with Small metadata.
      if (!isOutputLimitMessage(safeErrorMessage(error))) throw error;
      detailPath = buildTransformDetailPath(id, apiVersion, true);
      decoded = parseJsonResponse(await client.restGet(alias, detailPath, detailOptions), 'Transform Detail');
      compacted = true;
    }
    const record = unwrapRecord(decoded, 'Transform Detail');
    const normalized = normalizeDataTransforms([record], {
      ...base,
      apiVersion,
      endpoint: detailPath,
    }).items[0];
    if (!normalized) {
      throw new CliError('UNEXPECTED_RESPONSE', 'The transform detail response did not contain a recognizable data transform.');
    }
    const prepared = prepareTransform(compacted ? mergeCompactSeed(normalized, seed) : normalized);
    transform = prepared.value;
    explanation = buildExplanation(record, compacted);
    detailState = {
      status: prepared.omitted || compacted ? 'partial' : 'available',
      message: compacted
        ? 'Transform details were retrieved without the full definition because the CLI output limit was exceeded.'
        : prepared.omitted
          ? `Transform details were retrieved. ${OMITTED_METADATA_MESSAGE}`
          : 'Transform details were retrieved from the detail endpoint.',
    };
  } catch (error) {
    const failure = sectionFailure(error);
    transform = seed ? prepareTransform(seed).value : null;
    detailState = {
      status: failure.status,
      message: seed
        ? `${failure.message} Showing the transform from the inventory list; detail fields may be incomplete.`
        : `${failure.message} Transform details are unavailable.`,
    };
  }

  if (options.explanationOnly) {
    const skipped = 'Not requested: this lookup only reads the transform definition.';
    return {
      transform,
      explanation,
      runs: [],
      schedule: null,
      sections: { detail: detailState.status, runHistory: 'not-started', schedule: 'not-started' },
      messages: { detail: detailState.message, runHistory: skipped, schedule: skipped },
    };
  }

  let runs: TransformRun[] = [];
  let runHistoryState: SectionState;
  try {
    const fetched = await fetchCollection(
      client,
      alias,
      runHistoryPath,
      'Transform Run History',
      maxPages,
      undefined,
      false,
      ['histories'],
      undefined,
      options.signal,
      true,
    );
    const normalizedRuns = normalizeTransformRuns(fetched.entries, {
      ...base,
      apiVersion,
      endpoint: runHistoryPath,
    });
    // Keep the first run even if it alone busts the budget; truncate the
    // tail so the bundle stays relayable, and say so in the section state.
    let runBytes = 0;
    runs = [];
    for (const run of normalizedRuns) {
      const size = metadataBytes(run);
      if (runs.length > 0 && runBytes + size > MAX_TRANSFORM_RUN_BYTES) break;
      runs.push(run);
      runBytes += size;
    }
    const truncatedRuns = runs.length < normalizedRuns.length;
    const warnings = [
      ...fetched.warnings,
      ...(truncatedRuns ? [`Run history was truncated to the first ${runs.length} run(s) to keep this view responsive.`] : []),
    ];
    const prefix = warnings.length > 0
      ? `Retrieved ${runs.length} run(s) with warnings: ${warnings.join(' ')}`
      : `Retrieved ${runs.length} run(s) from the run history endpoint.`;
    runHistoryState = {
      status: warnings.length > 0 ? 'partial' : 'available',
      message: runs.length === 0
        ? 'The run history endpoint returned no runs for this transform.'
        : prefix,
    };
  } catch (error) {
    const failure = sectionFailure(error);
    runHistoryState = { status: failure.status, message: failure.message };
  }

  let schedule: TransformSchedule | null = null;
  let scheduleState: SectionState;
  try {
    const decoded = parseJsonResponse(await client.restGet(alias, schedulePath, { signal: options.signal }), 'Transform Schedule');
    if (hasEmptyCollection(decoded)) {
      scheduleState = {
        status: 'available',
        message: 'The schedule endpoint returned no schedule metadata for this transform.',
      };
    } else {
      const normalizedSchedule = normalizeTransformSchedule(decoded, {
        ...base,
        apiVersion,
        endpoint: schedulePath,
      });
      const prepared = prepareSchedule(normalizedSchedule);
      schedule = prepared.value;
      scheduleState = {
        status: prepared.omitted ? 'partial' : 'available',
        message: prepared.omitted
          ? `Schedule metadata was retrieved. ${OMITTED_METADATA_MESSAGE}`
          : 'Schedule metadata was retrieved from the schedule endpoint.',
      };
    }
  } catch (error) {
    const failure = sectionFailure(error);
    scheduleState = { status: failure.status, message: failure.message };
  }

  return {
    transform,
    explanation,
    runs,
    schedule,
    sections: {
      detail: detailState.status,
      runHistory: runHistoryState.status,
      schedule: scheduleState.status,
    },
    messages: {
      detail: detailState.message,
      runHistory: runHistoryState.message,
      schedule: scheduleState.message,
    },
  };
}
