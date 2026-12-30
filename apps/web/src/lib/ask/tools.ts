import { isValidTransformId } from '@dcat/core';
import type { CalculatedInsight, DataMapping, DataTransform, InventorySnapshot, ResourceFamily, Segment, TransformExplanation } from '@dcat/core';
import {
  analyzeImpact,
  buildImpactTargets,
  describeFieldHop,
  IMPACT_GROUP_LABELS,
  resolveImpactTarget,
  traceFieldLineage,
} from '@dcat/exporters';
import type { LineageGraph } from '@dcat/exporters';
import type { CommandResultKind } from '../commandSearch.ts';
import { sameName } from '../inventory.ts';
import { formatRef, resolveRef } from './citations.ts';
import type { CitableKind } from './citations.ts';
import { API_NAME, attemptLive, kindFromSuffix, LIVE_SOFT_BUDGET_MS, liveRecordKey, withinBudget } from './live.ts';
import type { LiveLookupFn, LiveOutcome, LiveRecord } from './live.ts';
import { indexFor, KIND_FOR_RESULT, missMessage, resolveNamed, searchObjects, similarFields, squash } from './lookup.ts';
import { buildHealth, buildOverview, CANNOT_SEE } from './overview.ts';
import type { HealthItem } from './overview.ts';
import { planRefresh, REFRESH_TARGETS } from './refreshPlan.ts';
import type { RefreshProposal } from './refreshPlan.ts';
import { askInventoryState, isListComplete, LIVE_FAMILY, mayStillArrive } from './snapshotState.ts';
import type { AskInventoryState } from './snapshotState.ts';
import { skillCatalog, skillUseFor, wrapSkillContent } from './skills/format.ts';
import type { SkillUse } from './skills/format.ts';
import { compareText, SKILL_LIMITS } from './skills/types.ts';
import type { SkillRecord } from './skills/types.ts';
import type { ToolSpec } from './types.ts';

/**
 * Read-only tools the assistant can call. They run in this browser against the
 * inventory snapshot already loaded and change nothing. They never contact the AI
 * provider. One exception to "snapshot only": explaining a transform may first
 * fetch that transform's detail through DCAT's existing read-only connection (the
 * same request the Data Transform Explorer makes, usually already cached).
 *
 * Design rules, from how models use tools well:
 * - Results are small, ranked, and carry a ref the model can cite. The model gets the
 *   evidence it needs, never the snapshot.
 * - A name can be an API name, a label, or a close spelling. A miss answers with
 *   "did you mean", so a wrong guess costs no extra round trip.
 * - A tool can be narrowed (a field, a type, a field-name filter) so a precise question
 *   gets a precise, cheap answer instead of a page of everything.
 * - An oversized result is shortened by trimming its longest lists and saying so, never
 *   by cutting the JSON mid-value.
 *
 * Free text from the org (labels, descriptions, formulas) is untrusted: it is
 * stripped of control characters and cut to a short length before it reaches
 * the model, and the system prompt tells the model to treat it as data.
 */

export interface ToolContext {
  /** The snapshot when the question was asked. See `latest` for the freshest one. */
  inventory: InventorySnapshot;
  graph: LineageGraph;
  /**
   * Step-by-step explanation for a transform; null when the org did not expose it.
   * A transform the snapshot does not list yet can be explained by name alone.
   */
  loadExplanation(transform: { apiName: string; id?: string | null }, signal?: AbortSignal): Promise<TransformExplanation | null>;
  /**
   * The freshest snapshot, read at the moment a tool runs. Loading keeps adding
   * records while a question is being answered; a record that has just arrived
   * is answered from the snapshot and needs no live read.
   */
  latest?: () => { inventory: InventorySnapshot; graph: LineageGraph };
  /** Reads one named record from the org. Absent when it cannot be done (hosted, demo). */
  liveLookup?: LiveLookupFn;
  /** Records read live during this question, so their citations can be verified and labelled. */
  liveRecords?: Map<string, LiveRecord>;
  /** A refresh can be offered here (a connected org in the local app). Nothing is ever run by a tool. */
  canRefresh?: boolean;
  /** Refreshes the model has offered during this question. The panel shows them as confirmation buttons. */
  proposals?: RefreshProposal[];
  /** Skills the person has turned on and approved. Empty or absent: there is no use_skill tool at all. */
  skills?: readonly SkillRecord[];
  /** Which skills have been loaded into this question, so none is loaded twice. */
  skillsLoaded?: Set<string>;
  /** What guided this answer, for the footer and the caveats. */
  skillUses?: SkillUse[];
}

export interface ToolOutcome {
  /** JSON string handed to the model. */
  content: string;
  /** `kind:apiName` references this result is evidence for. */
  evidence: string[];
  isError: boolean;
  /** One line for the user's "how I found this" panel. */
  summary: string;
  /** Some of what this result says was read live from the org rather than from the snapshot. */
  live?: boolean;
  /** A refresh offered to the user. Shown as a button; running it is the user's click, never the model's. */
  proposal?: RefreshProposal;
}

export interface AskTool {
  spec: ToolSpec;
  /** Longer than the default for tools that may read from the org and wait on the CLI. */
  timeoutMs?: number;
  run(input: Record<string, unknown>, context: ToolContext, signal: AbortSignal): Promise<ToolOutcome>;
}

/** The snapshot and its state as they are right now. */
function freshContext(context: ToolContext): { inventory: InventorySnapshot; graph: LineageGraph; state: AskInventoryState } {
  const latest = context.latest?.() ?? { inventory: context.inventory, graph: context.graph };
  // Not spread: the graph is read only by the tools that use it, so a lookup that never does costs nothing for it.
  return { inventory: latest.inventory, state: askInventoryState(latest.inventory, { hasContext: true }), get graph() { return latest.graph; } };
}

/** What is still on its way, as one short clause for a result the model will read. */
function stillLoadingNote(state: AskInventoryState, families?: readonly string[]): string | undefined {
  if (state.phase === 'complete' || state.phase === 'empty' || state.phase === 'not-enabled') return undefined;
  const pending = families
    ? state.pendingFamilies.filter((family) => families.includes(family)).map((family) => state.pending[state.pendingFamilies.indexOf(family)]!)
    : state.pending;
  if (state.phase === 'discovering') return 'The inventory has not arrived yet.';
  return pending.length > 0 ? `Still loading: ${pending.slice(0, 5).join(', ')}.` : undefined;
}

function rememberLive(context: ToolContext, record: LiveRecord): string {
  context.liveRecords?.set(liveRecordKey(record.kind, record.apiName), record);
  return formatRef({ kind: record.kind, apiName: record.apiName });
}

/** A tool that may read from the org waits on a CLI process that alone takes seconds. */
export const LIVE_TOOL_TIMEOUT_MS = 40_000;

/** Roughly 1,500 tokens. A larger result is narrowed (longest lists trimmed), never silently cut. */
export const MAX_TOOL_RESULT_CHARS = 6_000;

export function clean(value: unknown, max = 200): string {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  // eslint-disable-next-line no-control-regex
  const stripped = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return stripped.length > max ? `${stripped.slice(0, max - 1)}…` : stripped;
}

function text(input: Record<string, unknown>, key: string, max = 200): string {
  const value = input[key];
  return typeof value === 'string' ? clean(value, max) : '';
}

function limitOf(input: Record<string, unknown>, fallback: number, max: number): number {
  // null and empty are "not given" (models often send them for an optional field), not zero.
  const raw = input.limit;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return Number.isFinite(value) ? Math.min(max, Math.max(1, Math.round(value))) : fallback;
}

/** The array anywhere in `value` that takes the most space once written out. */
function longestArray(value: unknown): unknown[] | null {
  let best: { array: unknown[]; size: number } | null = null;
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      const size = JSON.stringify(node).length;
      if (node.length > 1 && (!best || size > best.size)) best = { array: node, size };
      node.forEach(visit);
    } else if (node && typeof node === 'object') {
      Object.values(node as Record<string, unknown>).forEach(visit);
    }
  };
  visit(value);
  return (best as { array: unknown[] } | null)?.array ?? null;
}

/** Shorten `data` to fit by halving its longest list until it does, and say that it was shortened. */
export function fitToBudget(data: unknown, max = MAX_TOOL_RESULT_CHARS): { content: string; trimmed: boolean } {
  let json = JSON.stringify(data);
  if (json.length <= max) return { content: json, trimmed: false };
  const copy = JSON.parse(json) as unknown;
  for (let round = 0; round < 60 && json.length > max; round += 1) {
    const array = longestArray(copy);
    if (!array) break;
    array.splice(Math.ceil(array.length / 2));
    json = JSON.stringify(copy);
  }
  if (copy && typeof copy === 'object' && !Array.isArray(copy)) {
    (copy as Record<string, unknown>).trimmedForSize = 'Some lists were shortened to fit. Ask about a narrower item (one object, field, or step) to see the rest.';
    json = JSON.stringify(copy);
  }
  if (json.length > max) {
    return {
      content: JSON.stringify({ truncated: true, note: 'The result was too large to return. Ask for a narrower item (a specific object, field, or fewer results).' }),
      trimmed: true,
    };
  }
  return { content: json, trimmed: true };
}

function ok(data: unknown, evidence: string[], summary: string, live = false): ToolOutcome {
  const { content } = fitToBudget(data);
  return { content, evidence: [...new Set(evidence)], isError: false, summary, ...(live ? { live } : {}) };
}

function failure(message: string, summary = message): ToolOutcome {
  return { content: JSON.stringify({ error: message }), evidence: [], isError: true, summary };
}

function refFor(inventory: InventorySnapshot, kind: CitableKind, apiName: string): string | null {
  const resolved = resolveRef(inventory, { kind, apiName });
  return resolved ? formatRef(resolved.ref) : null;
}

type ModelObject = InventorySnapshot['dlos'][number] | InventorySnapshot['dmos'][number];

/** A DLO or DMO by API name or label. An exact API name wins; a DMO beats a DLO on a tie of spellings. */
function resolveObject(inventory: InventorySnapshot, name: string, kind?: 'dlo' | 'dmo'): { kind: 'dlo' | 'dmo'; object: ModelObject } | { error: string } {
  const order: ('dmo' | 'dlo')[] = kind ? [kind] : ['dmo', 'dlo'];
  const lists = { dmo: inventory.dmos, dlo: inventory.dlos };
  for (const candidate of order) {
    const exact = lists[candidate].find((item) => sameName(item.apiName, name));
    if (exact) return { kind: candidate, object: exact };
  }
  const near: { apiName: string; label?: string | null }[] = [];
  for (const candidate of order) {
    const { match, candidates } = resolveNamed<ModelObject>(lists[candidate], name);
    if (match) return { kind: candidate, object: match };
    near.push(...candidates);
  }
  return { error: missMessage(inventory, kind ? kind.toUpperCase() : 'DLO or DMO', name, kind ? [kind] : ['dmo', 'dlo'], near) };
}

/**
 * A field on an object by API name or label. When the name is close to real fields but not
 * one of them, the answer is "did you mean" (a retry costs less than a wrong trace). When
 * nothing is close, the name is used as given: a snapshot's field list can be partial, and
 * links in mappings and transforms may name a field the object list does not show.
 */
function resolveField(object: ModelObject, name: string): { apiName: string } | { error: string } {
  if (object.fields.length === 0) return { apiName: name };
  const { match, candidates } = resolveNamed(object.fields, name, undefined, false);
  if (match) return { apiName: match.apiName };
  const similar = candidates.length > 0 ? candidates.map((field) => field.apiName) : similarFields(object.fields, name);
  if (similar.length > 0) return { error: `${object.apiName} has no field "${name}". Did you mean: ${similar.join(', ')}?` };
  return { apiName: name };
}

// ---------------------------------------------------------------------------

const TYPE_KINDS: Record<string, CommandResultKind[]> = {
  dlo: ['dlo'],
  dmo: ['dmo'],
  stream: ['stream'],
  transform: ['transform'],
  insight: ['insight'],
  segment: ['segment'],
  activation: ['activation'],
  'identity-resolution': ['identity-resolution'],
  'data-graph': ['data-graph'],
};

/** The family a kind of record is loaded as, for deciding whether a list of it can be trusted yet. */
const KIND_FAMILY: Partial<Record<CommandResultKind, ResourceFamily>> = {
  dlo: 'dlos',
  dmo: 'dmos',
  stream: 'data-streams',
  transform: 'data-transforms',
  insight: 'calculated-insights',
  segment: 'segments',
  'identity-resolution': 'identity-resolutions',
  'data-graph': 'data-graphs',
  activation: 'activations',
};

const findObjects: AskTool = {
  spec: {
    name: 'find_objects',
    description:
      'Search this org by name or label across data lake objects (dlo), data model objects (dmo), streams, transforms, calculated insights, segments, activations, identity rules, and data graphs. Use it first to turn what the user said into an exact name and a citable ref. Pass type with no query to list what exists of one kind, for example every transform. Returns up to 10 matches.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words from the name or label, for example "order item". Optional when type is given.' },
        type: { type: 'string', enum: Object.keys(TYPE_KINDS), description: 'Limit to one kind of record.' },
        limit: { type: 'integer', description: 'Maximum matches, 1 to 10. Default 6.' },
      },
      additionalProperties: false,
    },
  },
  async run(input, context) {
    const { inventory, state } = freshContext(context);
    const query = text(input, 'query', 120);
    const type = typeof input.type === 'string' && TYPE_KINDS[input.type] ? input.type : null;
    if (!query && !type) return failure('Give a query, a type, or both.');
    const limit = limitOf(input, 6, 10);
    const kinds = type ? TYPE_KINDS[type] : undefined;

    let results;
    let total: number | undefined;
    if (query) {
      results = searchObjects(inventory, query, kinds, limit);
    } else {
      const all = indexFor(inventory).filter((result) => kinds!.includes(result.kind)).sort((a, b) => a.label.localeCompare(b.label));
      total = all.length;
      results = all.slice(0, limit);
    }
    const matches = results.map((result) => {
      const kind = KIND_FOR_RESULT[result.kind];
      return {
        ref: kind ? refFor(inventory, kind, result.apiName) : null,
        type: result.typeLabel,
        label: clean(result.label, 80),
        apiName: result.apiName,
        dataSpace: result.dataSpace,
      };
    });
    const label = query ? `"${query}"` : `all ${type}`;
    // A list of one kind is only complete once that kind has finished loading.
    const listFamilies = (kinds ?? []).flatMap((kind) => (KIND_FAMILY[kind] ? [KIND_FAMILY[kind]!] : []));
    const incomplete = type ? listFamilies.some((family) => !isListComplete(state, family)) : state.phase !== 'complete';
    const loading = incomplete ? stillLoadingNote(state) : undefined;
    const exactNameHint = 'If you know an exact API name, describe_object, get_definition or explain_transform can read it from the org directly.';
    return ok(
      {
        matches,
        shown: matches.length,
        total,
        note: matches.length === 0
          ? `Nothing in this snapshot matches${loading ? ` yet. ${loading} ${exactNameHint}` : '. It may be absent. Try fewer or different words.'}`
          : total !== undefined && total > matches.length ? `${total - matches.length} more of this type exist; search by name to narrow.` : undefined,
        stillLoading: matches.length > 0 ? loading : undefined,
        listMayBeIncomplete: type && incomplete ? true : undefined,
      },
      matches.flatMap((match) => (match.ref ? [match.ref] : [])),
      matches.length === 0 ? `Searched for ${label}: no matches` : `Searched for ${label}: ${total ?? matches.length} match${(total ?? matches.length) === 1 ? '' : 'es'}`,
    );
  },
};

/**
 * Read one DLO or DMO from the org when the snapshot does not have it yet. Only for a name
 * that could be an exact API name, and only for a kind whose family is still loading: a name in
 * a fully loaded family that is missing is simply not there, and a live read would only repeat that.
 */
async function readObjectLive(
  context: ToolContext,
  state: AskInventoryState,
  name: string,
  wanted: 'dlo' | 'dmo' | undefined,
  signal: AbortSignal,
): Promise<{ outcome: 'found'; kind: 'dlo' | 'dmo'; object: ModelObject; retrievedAt: string; mappings: DataMapping[]; truncated: boolean }
  | { outcome: 'slow' | 'failed' | 'absent' | 'blocked' | 'unavailable'; detail?: string }> {
  if (!context.liveLookup || !API_NAME.test(name)) return { outcome: 'unavailable' };
  const hinted = kindFromSuffix(name);
  // A calculated insight (__cio) is neither: it is read with get_definition, so no object read is wasted on it.
  const candidates: ('dmo' | 'dlo')[] = wanted ? [wanted] : hinted === 'dmo' || hinted === 'dlo' ? [hinted] : hinted === 'insight' ? [] : ['dmo', 'dlo'];
  const kinds = candidates.filter((kind) => mayStillArrive(state, LIVE_FAMILY[kind]));
  if (kinds.length === 0) return { outcome: 'unavailable' };

  // Read the object and (for a DMO) its mappings side by side: one wait, not two.
  const wantsMappings = kinds.includes('dmo') && mayStillArrive(state, 'mappings');
  const lookup = context.liveLookup;
  const reads = await Promise.all([
    ...kinds.map((kind) => attemptLive(lookup, { kind, name }, signal)),
    ...(wantsMappings ? [attemptLive(lookup, { kind: 'mappings-for-dmo', name }, signal)] : []),
  ]);
  const objectReads = reads.slice(0, kinds.length);
  const mappingRead = wantsMappings ? reads[kinds.length] : undefined;

  for (const [index, read] of objectReads.entries()) {
    if (read.type !== 'ok') continue;
    const item = read.value.item as ModelObject | undefined;
    if (!item) continue;
    const kind = kinds[index]!;
    const mappings = kind === 'dmo' && mappingRead?.type === 'ok' ? ((mappingRead.value.items ?? []) as DataMapping[]) : [];
    return {
      outcome: 'found',
      kind,
      object: item,
      retrievedAt: read.value.retrievedAt,
      mappings,
      truncated: read.value.truncated || (kind === 'dmo' && mappingRead?.type === 'ok' && mappingRead.value.truncated),
    };
  }
  const blocked = objectReads.find((read) => read.type === 'blocked');
  if (blocked && blocked.type === 'blocked') return { outcome: 'blocked', detail: blocked.message };
  if (objectReads.some((read) => read.type === 'slow')) return { outcome: 'slow' };
  if (objectReads.some((read) => read.type === 'failed')) return { outcome: 'failed' };
  return { outcome: 'absent' };
}

const describeObject: AskTool = {
  spec: {
    name: 'describe_object',
    description:
      'Describe one data lake object (DLO) or data model object (DMO): its fields, the streams that fill it, the mappings that read or write it, the transforms that read or write it, and its relationships. Accepts an API name or label. For an object with many fields, pass fieldQuery to find specific fields instead of reading all of them. While the inventory is still loading, an exact API name that is not in the snapshot yet is read from the org directly, and the result says so.',
    inputSchema: {
      type: 'object',
      properties: {
        apiName: { type: 'string', description: 'API name or label of the object, from find_objects.' },
        kind: { type: 'string', enum: ['dlo', 'dmo'], description: 'Optional. Worked out from the name when omitted.' },
        fieldQuery: { type: 'string', description: 'Only list fields whose name or label contains this.' },
      },
      required: ['apiName'],
      additionalProperties: false,
    },
  },
  timeoutMs: LIVE_TOOL_TIMEOUT_MS,
  async run(input, context, signal) {
    const { inventory, state } = freshContext(context);
    const apiName = text(input, 'apiName');
    if (!apiName) return failure('apiName is required.');
    const wanted = input.kind === 'dlo' ? 'dlo' : input.kind === 'dmo' ? 'dmo' : undefined;

    let found = resolveObject(inventory, apiName, wanted);
    let liveSince: string | null = null;
    let liveObject = false;
    let liveTruncated = false;
    let liveMappings: DataMapping[] = [];
    if ('error' in found) {
      const live = await readObjectLive(context, state, apiName, wanted, signal);
      if (live.outcome !== 'found') {
        const loading = stillLoadingNote(state);
        const why = live.outcome === 'slow'
          ? 'It is being read from the org but has not come back yet. Ask again in a moment.'
          : live.outcome === 'blocked'
            ? `The org does not let this user read it${live.detail ? ` (${clean(live.detail, 120)})` : ''}.`
            : live.outcome === 'absent'
              ? 'The org did not return an object with that name. It may not exist, may sit in a data space this lookup does not search, or may not be visible to this user.'
              : live.outcome === 'failed'
                ? 'It could not be read from the org just now.'
                : loading ? `${loading} If you know the exact API name, try it.` : '';
        return failure(`${found.error}${why ? ` ${why}` : ''}`, `${apiName} not found`);
      }
      found = { kind: live.kind, object: live.object };
      liveSince = live.retrievedAt;
      liveObject = true;
      liveTruncated = live.truncated;
      liveMappings = live.mappings;
    } else if (found.kind === 'dmo') {
      const dmoName = found.object.apiName;
      if (context.liveLookup && mayStillArrive(state, 'mappings') && API_NAME.test(dmoName)
        && !inventory.mappings.some((mapping) => sameName(mapping.targetObject, dmoName))) {
        // The DMO is here but its mappings have not loaded: read just those, so the answer is not missing them.
        const read = await attemptLive(context.liveLookup, { kind: 'mappings-for-dmo', name: dmoName }, signal);
        if (read.type === 'ok') {
          liveMappings = (read.value.items ?? []) as DataMapping[];
          liveSince = read.value.retrievedAt;
          liveTruncated = read.value.truncated;
        }
      }
    }
    const { kind, object } = found;
    const allMappings = [
      ...inventory.mappings,
      ...liveMappings.filter((live) => !inventory.mappings.some((row) => sameName(row.sourceObject, live.sourceObject) && sameName(row.targetObject, live.targetObject))),
    ];

    const mappings = allMappings
      .filter((mapping) => sameName(mapping.sourceObject, object.apiName) || sameName(mapping.targetObject, object.apiName))
      .slice(0, 6)
      .map((mapping) => ({
        direction: sameName(mapping.sourceObject, object.apiName) ? 'reads from this object into' : 'is filled from',
        other: sameName(mapping.sourceObject, object.apiName) ? mapping.targetObject : mapping.sourceObject,
        fieldsMapped: mapping.fieldMappings.length,
      }));
    const reading = inventory.dataTransforms.filter((transform) => (transform.inputs ?? []).some((name) => sameName(name, object.apiName)));
    const writing = inventory.dataTransforms.filter((transform) => (transform.outputs ?? []).some((name) => sameName(name, object.apiName)));
    const streams = kind === 'dlo'
      ? inventory.dataStreams.filter((stream) => sameName(stream.targetDlo, object.apiName)).slice(0, 4)
      : [];
    const relationships = inventory.relationships
      .filter((edge) => sameName(edge.source, object.apiName) || sameName(edge.target, object.apiName))
      .slice(0, 8)
      .map((edge) => ({
        other: sameName(edge.source, object.apiName) ? edge.target : edge.source,
        viaField: clean(edge.label ?? edge.targetField ?? '', 80) || null,
        cardinality: edge.cardinality ?? null,
        certainty: edge.certainty,
      }));
    const transformRef = (transform: DataTransform) => ({ ref: refFor(inventory, 'transform', transform.apiName), label: clean(transform.label ?? transform.apiName, 80) });

    const fieldQuery = text(input, 'fieldQuery', 80).toLowerCase();
    const squashed = squash(fieldQuery);
    const matched = fieldQuery
      ? object.fields.filter((field) => field.apiName.toLowerCase().includes(fieldQuery)
        || (field.label ?? '').toLowerCase().includes(fieldQuery)
        || (squashed.length >= 3 && squash(field.apiName).includes(squashed)))
      : object.fields;
    const shown = matched.slice(0, 40);

    const self = liveObject
      ? rememberLive(context, { kind, apiName: object.apiName, label: object.label?.trim() || object.apiName, retrievedAt: liveSince! })
      : refFor(inventory, kind, object.apiName)!;
    // What this answer cannot show yet, because it is still on its way.
    const missingYet = stillLoadingNote(state, [
      ...(kind === 'dlo' ? ['data-streams'] : []),
      'data-transforms',
      ...(liveMappings.length === 0 ? ['mappings'] : []),
      'dmos',
    ]);
    const data = {
      ref: self,
      source: liveObject ? 'read live from the org just now' : liveSince ? 'snapshot, with mappings read live' : undefined,
      label: clean(object.label ?? object.apiName, 80),
      dataSpace: object.dataSpace ?? null,
      fieldCount: object.fields.length,
      fieldsMatching: fieldQuery ? `${matched.length} of ${object.fields.length} fields contain "${clean(fieldQuery, 40)}"` : undefined,
      fields: shown.map((field) => `${field.apiName}${field.dataType ? ` (${field.dataType})` : ''}${field.isPrimaryKey ? ' [key]' : ''}`),
      moreFields: Math.max(0, matched.length - shown.length),
      streams: streams.map((stream) => ({
        ref: refFor(inventory, 'stream', stream.apiName),
        label: clean(stream.label ?? stream.apiName, 80),
        source: clean(stream.sourceConnectorLabel ?? stream.sourceConnector ?? '', 60) || null,
        status: stream.status ?? null,
      })),
      mappings,
      transformsThatRead: reading.slice(0, 6).map(transformRef),
      transformsThatWrite: writing.slice(0, 6).map(transformRef),
      relationships,
      readWasCut: liveTruncated ? 'This read from the org was cut to stay small (a very wide object or many mappings), so the field count and mappings shown may be incomplete.' : undefined,
      notLoadedYet: missingYet ? `${missingYet} Streams, transforms or relationships shown above may be incomplete.` : undefined,
    };
    const evidence = [
      self,
      ...streams.flatMap((stream) => refFor(inventory, 'stream', stream.apiName) ?? []),
      ...[...reading.slice(0, 6), ...writing.slice(0, 6)].flatMap((transform) => refFor(inventory, 'transform', transform.apiName) ?? []),
    ];
    return ok(
      data,
      evidence,
      `Read ${kind.toUpperCase()} ${object.apiName}${liveObject ? ' from the org' : ''}: ${object.fields.length} fields, ${mappings.length} mapping${mappings.length === 1 ? '' : 's'}`,
      liveSince !== null,
    );
  },
};

const explainTransform: AskTool = {
  spec: {
    name: 'explain_transform',
    description:
      'Explain how a data transform builds its output: each step (filters with their exact conditions, joins with their keys, formulas, summaries), and where every output field comes from. Use this for any question about how something is calculated, filtered, or combined. Accepts an API name or label. When the question is about ONE output field, pass field to get just that field\'s origin and the steps it passes through, which is shorter and more precise than the whole transform. While the inventory is still loading, an exact transform API name that is not in the snapshot yet is read from the org directly, and the result says so.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Transform API name or label, from find_objects.' },
        field: { type: 'string', description: 'Optional output field name. Returns only that field\'s derivation.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  timeoutMs: LIVE_TOOL_TIMEOUT_MS,
  async run(input, context, signal) {
    const { inventory, state } = freshContext(context);
    const name = text(input, 'name');
    if (!name) return failure('A transform name is required.');
    const { match, candidates } = resolveNamed(inventory.dataTransforms, name);
    // A name the snapshot lacks can still be read from the org, but only while transforms are still loading.
    const readLive = !match && Boolean(context.liveLookup) && isValidTransformId(name) && mayStillArrive(state, 'data-transforms');
    if (!match && !readLive) {
      const loading = stillLoadingNote(state, ['data-transforms']);
      return failure(
        `${missMessage(inventory, 'transform', name, ['transform'], candidates)}${loading ? ` ${loading} If you know the exact API name, try it.` : ''}`,
        `Transform ${name} not found`,
      );
    }
    const transform: { apiName: string; label?: string | null; type?: string | null; status?: string | null; schedule?: string | null; inputs?: string[] | null; outputs?: string[] | null; id?: string | null } = match ?? { apiName: name };

    let explanation: TransformExplanation | null = null;
    let slow = false;
    try {
      const load = context.loadExplanation(match ?? { apiName: name }, signal);
      if (readLive) {
        const result = await withinBudget(load, LIVE_SOFT_BUDGET_MS);
        if (result.type === 'slow') slow = true;
        else explanation = result.value;
      } else {
        explanation = await load;
      }
    } catch {
      if (signal.aborted) throw new Error('aborted');
      explanation = null;
    }
    if (readLive && (!explanation || !explanation.supported)) {
      return failure(
        slow
          ? `${name} is being read from the org but has not come back yet. Ask again in a moment.`
          : `${name} could not be read or explained from the org. It may not exist, this user may not be able to see it, or its steps may not be available.`,
        slow ? `${name} is still being read` : `Transform ${name} not found`,
      );
    }

    const ref = match
      ? refFor(inventory, 'transform', match.apiName)!
      : rememberLive(context, { kind: 'transform', apiName: name, label: name, retrievedAt: new Date().toISOString() });
    const header = {
      ref,
      source: match ? undefined : 'read live from the org just now',
      label: clean(transform.label ?? transform.apiName, 80),
      type: transform.type ?? null,
      status: transform.status ?? null,
      schedule: clean(transform.schedule ?? '', 80) || null,
      inputs: (transform.inputs ?? []).slice(0, 12),
      outputs: (transform.outputs ?? []).slice(0, 12),
    };
    const isLive = !match;
    if (!explanation || !explanation.supported) {
      return ok(
        { ...header, steps: null, note: explanation?.reason ?? 'Step detail was not returned for this transform, so how it works cannot be explained from this snapshot.' },
        [ref],
        `Read transform ${transform.apiName}: no step detail available`,
      );
    }

    const wantedField = text(input, 'field', 120);
    if (wantedField) {
      const squashedWanted = squash(wantedField);
      const all = explanation.outputs.flatMap((output) => output.fields.map((field) => ({ output, field })));
      const hit = all.find(({ field }) => field.target.toLowerCase() === wantedField.toLowerCase())
        ?? all.find(({ field }) => squash(field.target) === squashedWanted);
      if (!hit) {
        const similar = all.filter(({ field }) => squashedWanted.length >= 3 && squash(field.target).includes(squashedWanted)).slice(0, 6).map(({ field }) => field.target);
        return failure(
          similar.length > 0
            ? `${transform.apiName} has no output field "${wantedField}". Did you mean: ${similar.join(', ')}?`
            : `${transform.apiName} has no output field "${wantedField}". Call again without field to see its outputs.`,
          `Field ${wantedField} not in ${transform.apiName}`,
        );
      }
      const { output, field } = hit;
      return ok(
        {
          ...header,
          focus: {
            dataset: output.dataset,
            writeMode: output.writeMode,
            field: field.target,
            derivation: field.derivation,
            grounding: field.confidence === 'exact' ? 'named in metadata' : field.confidence === 'derived' ? 'derived by DCAT' : 'unresolved',
            formula: field.expression ? clean(field.expression, 400) : undefined,
            comesFrom: field.origins.slice(0, 6).map((origin) => `${origin.dataset}.${origin.field}`),
            passesThrough: field.via.slice(0, 12).map((hop) => ({ kind: hop.kind, does: clean(hop.text, 280) })),
          },
          stepCount: explanation.steps.length,
        },
        [ref],
        `Explained how ${transform.apiName} builds ${field.target}`,
        isLive,
      );
    }

    const steps = explanation.steps.slice(0, 30).map((step, index) => ({ n: index + 1, kind: step.kind, name: clean(step.label, 60), does: clean(step.sentence, 300) }));
    const outputs = explanation.outputs.slice(0, 3).map((output) => ({
      dataset: output.dataset,
      writeMode: output.writeMode,
      fieldCount: output.fields.length,
      fields: output.fields.slice(0, 20).map((field) => ({
        field: field.target,
        from: field.origins.slice(0, 2).map((origin) => `${origin.dataset}.${origin.field}`),
        how: field.derivation,
        formula: field.expression ? clean(field.expression, 160) : undefined,
      })),
      moreFields: Math.max(0, output.fields.length - 20),
    }));
    return ok(
      {
        ...header,
        stepCount: explanation.steps.length,
        steps,
        moreSteps: Math.max(0, explanation.steps.length - steps.length),
        outputs,
        untranslatedSteps: explanation.unexplained,
        tip: outputs.some((output) => output.moreFields > 0) ? 'Pass field to see how one specific output field is built.' : undefined,
      },
      [ref],
      `Explained transform ${transform.apiName}: ${explanation.steps.length} step${explanation.steps.length === 1 ? '' : 's'}`,
      isLive,
    );
  },
};

const traceField: AskTool = {
  spec: {
    name: 'trace_field',
    description:
      'Follow one field backwards to where its value comes from, or forwards to what uses it, across mappings, transforms, calculated insights, and segment rules. Each link says how the value changes and whether it is named in metadata or derived. It also says where field-level detail runs out. Accepts API names or labels.',
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string', description: 'DLO or DMO API name or label.' },
        field: { type: 'string', description: 'Field API name or label.' },
        direction: { type: 'string', enum: ['upstream', 'downstream', 'both'], description: 'upstream = where it comes from. Default upstream.' },
      },
      required: ['object', 'field'],
      additionalProperties: false,
    },
  },
  async run(input, context) {
    const { inventory, graph, state } = freshContext(context);
    const objectName = text(input, 'object');
    const fieldName = text(input, 'field');
    if (!objectName || !fieldName) return failure('Both object and field are required.');
    const direction = input.direction === 'downstream' || input.direction === 'both' ? input.direction : 'upstream';
    const found = resolveObject(inventory, objectName);
    if ('error' in found) return failure(found.error, `${objectName} not found`);
    const field = resolveField(found.object, fieldName);
    if ('error' in field) return failure(field.error, `${found.object.apiName}.${fieldName} not found`);
    const object = found.object.apiName;

    const trace = traceFieldLineage(graph, { object, field: field.apiName }, direction);
    const hops = trace.hops.sort((a, b) => a.distance - b.distance).slice(0, 16);
    const evidence = trace.refs.flatMap((ref) => {
      const kind = ref.kind === 'dlo' || ref.kind === 'dmo' ? ref.kind : null;
      return kind ? refFor(inventory, kind, ref.object) ?? [] : [];
    });
    for (const hop of hops) {
      if (hop.via === 'transform' || hop.via === 'insight' || hop.via === 'segment') {
        const apiName = hop.viaId.replace(/^[a-z]+:/, '');
        const ref = refFor(inventory, hop.via, apiName);
        if (ref) evidence.push(ref);
      }
    }
    return ok(
      {
        start: `${trace.start.object}.${trace.start.field}`,
        direction,
        links: hops.map((hop) => ({
          step: hop.distance,
          way: hop.direction,
          link: clean(describeFieldHop(hop), 360),
          grounding: hop.confidence === 'exact' ? 'named in metadata' : 'derived by DCAT',
        })),
        moreLinks: Math.max(0, trace.hops.length - hops.length),
        endsAt: trace.stops.slice(0, 4).map((stop) => ({ at: `${stop.ref.object}.${stop.ref.field}`, why: clean(stop.reason, 240) })),
        stillLoading: stillLoadingNote(state) ? `${stillLoadingNote(state)} Links through records that have not loaded yet are missing.` : undefined,
      },
      evidence,
      hops.length === 0
        ? `Traced ${object}.${field.apiName}: no field-level links`
        : `Traced ${object}.${field.apiName} ${direction}: ${trace.hops.length} link${trace.hops.length === 1 ? '' : 's'}`,
    );
  },
};

const analyzeChange: AskTool = {
  spec: {
    name: 'analyze_impact',
    description:
      'List what depends on, or feeds, an object or field: mappings, transforms, streams, relationships, calculated insights, segments, activations, and data actions, grouped and grounded. Use it for "what breaks if I change X" questions. Accepts API names or labels.',
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string', description: 'DLO or DMO API name or label.' },
        field: { type: 'string', description: 'Optional field API name or label. Omit to analyse the whole object.' },
        direction: { type: 'string', enum: ['downstream', 'upstream', 'both'], description: 'downstream = what depends on it. Default downstream.' },
      },
      required: ['object'],
      additionalProperties: false,
    },
  },
  async run(input, context) {
    const { inventory, graph, state } = freshContext(context);
    const objectName = text(input, 'object');
    const fieldName = text(input, 'field');
    if (!objectName) return failure('An object name is required.');
    const direction = input.direction === 'upstream' || input.direction === 'both' ? input.direction : 'downstream';
    const found = resolveObject(inventory, objectName);
    if ('error' in found) return failure(found.error, `${objectName} not found`);
    const { kind } = found;
    const canonical = found.object.apiName;
    let field = '';
    if (fieldName) {
      const resolved = resolveField(found.object, fieldName);
      if ('error' in resolved) return failure(resolved.error, `${canonical}.${fieldName} not found`);
      field = resolved.apiName;
    }
    const targetId = field ? `field:${kind}:${canonical}:${field}` : `${kind}:${canonical}`;
    const target = resolveImpactTarget(inventory, targetId)
      ?? buildImpactTargets(inventory).find((candidate) => candidate.id.toLowerCase() === targetId.toLowerCase())
      ?? null;
    if (!target) return failure(`${field ? `Field ${field} of ` : ''}${canonical} is not in this snapshot.`, `${targetId} not found`);

    const analysis = analyzeImpact(inventory, target, { direction, depth: 'all', maxHops: 6, graph });
    const items = analysis.items.slice(0, 14).map((item) => ({
      group: IMPACT_GROUP_LABELS[item.group],
      name: clean(item.label, 80),
      hops: item.hop,
      grounding: item.confidence === 'source' ? 'named in metadata' : item.confidence === 'derived' ? 'derived by DCAT' : 'missing reference',
      why: clean(item.why, 200),
    }));
    const groups = Object.entries(analysis.summary.byGroup)
      .filter(([, count]) => count > 0)
      .map(([group, count]) => ({ group: IMPACT_GROUP_LABELS[group as keyof typeof IMPACT_GROUP_LABELS], count }));
    const ref = refFor(inventory, kind, canonical);
    return ok(
      {
        target: field ? `${canonical}.${field}` : canonical,
        direction,
        total: analysis.totalCount,
        byGroup: groups,
        items,
        moreItems: Math.max(0, analysis.items.length - items.length),
        exactFieldLinks: analysis.exactFieldMatchCount,
        snapshotComplete: analysis.snapshotComplete && state.phase === 'complete',
        stillLoading: stillLoadingNote(state) ? `${stillLoadingNote(state)} What depends on this object may be incomplete.` : undefined,
        note: field ? 'Beyond the first hop most links are at object level only; they show that something depends on the object, not on this exact field.' : undefined,
      },
      ref ? [ref] : [],
      `Checked impact of ${field ? `${canonical}.${field}` : canonical} (${direction}): ${analysis.totalCount} item${analysis.totalCount === 1 ? '' : 's'}`,
    );
  },
};

function insightData(ref: string, insight: CalculatedInsight, source?: string) {
  return {
    ref,
    source,
    label: clean(insight.label ?? insight.apiName, 80),
    status: insight.calculatedInsightStatus ?? insight.status ?? null,
    readsFrom: insight.sources.slice(0, 10),
    fields: (insight.fields ?? []).slice(0, 12).map((entry) => ({
      name: entry.apiName,
      role: entry.role,
      formula: entry.formula ? clean(entry.formula, 180) : null,
    })),
    sql: insight.expression ? clean(insight.expression, 1_500) : null,
    note: !insight.expression && (insight.fields ?? []).length === 0 ? 'This org did not return the calculation for this insight.' : undefined,
  };
}

function segmentData(ref: string, segment: Segment, source?: string) {
  return {
    ref,
    source,
    label: clean(segment.displayName ?? segment.apiName, 80),
    builtOn: segment.segmentOnApiName ?? null,
    status: segment.segmentStatus ?? null,
    refresh: segment.publishInterval ?? null,
    lookback: segment.lookbackPeriod ?? null,
    rule: segment.criteriaText ? clean(segment.criteriaText, 1_500) : null,
    note: segment.criteriaText ? undefined : 'No readable filter rule was returned for this segment (for example it is defined with SQL).',
  };
}

const getDefinition: AskTool = {
  spec: {
    name: 'get_definition',
    description:
      'Read how a calculated insight (KPI) is calculated, or the rule that decides who is in a segment (audience), in the org\'s own words and formulas. Accepts an API name or label. While the inventory is still loading, an exact API name that is not in the snapshot yet is read from the org directly, and the result says so.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['insight', 'segment'] },
        name: { type: 'string', description: 'API name or label, from find_objects.' },
      },
      required: ['kind', 'name'],
      additionalProperties: false,
    },
  },
  timeoutMs: LIVE_TOOL_TIMEOUT_MS,
  async run(input, context, signal) {
    const { inventory, state } = freshContext(context);
    const name = text(input, 'name');
    const kind = input.kind === 'insight' || input.kind === 'segment' ? input.kind : null;
    if (!kind) return failure('kind must be "insight" or "segment".');

    const { match: insight, candidates: insightCandidates } = kind === 'insight'
      ? resolveNamed(inventory.calculatedInsights ?? [], name)
      : { match: null, candidates: [] as CalculatedInsight[] };
    const { match: segment, candidates: segmentCandidates } = kind === 'segment'
      ? resolveNamed(inventory.segments ?? [], name, (item) => item.displayName)
      : { match: null, candidates: [] as Segment[] };
    const found = kind === 'insight' ? insight : segment;
    if (found) {
      if (kind === 'insight') {
        const ref = refFor(inventory, 'insight', insight!.apiName)!;
        return ok(insightData(ref, insight!), [ref], `Read the definition of insight ${insight!.apiName}`);
      }
      const ref = refFor(inventory, 'segment', segment!.apiName)!;
      return ok(segmentData(ref, segment!), [ref], `Read the rule of segment ${segment!.apiName}`);
    }

    const label = kind === 'insight' ? 'calculated insight' : 'segment';
    const miss = kind === 'insight'
      ? missMessage(inventory, label, name, ['insight'], insightCandidates)
      : missMessage(inventory, label, name, ['segment'], segmentCandidates.map((item) => ({ apiName: item.apiName, label: item.displayName })));
    const family = LIVE_FAMILY[kind];
    const loading = stillLoadingNote(state, [family]);
    if (!context.liveLookup || !API_NAME.test(name) || !mayStillArrive(state, family)) {
      return failure(`${miss}${loading ? ` ${loading} If you know the exact API name, try it.` : ''}`, `${kind === 'insight' ? 'Insight' : 'Segment'} ${name} not found`);
    }

    const read = await attemptLive(context.liveLookup, { kind, name }, signal);
    if (read.type !== 'ok' || !read.value.item) {
      const why = read.type === 'slow'
        ? 'It is being read from the org but has not come back yet. Ask again in a moment.'
        : read.type === 'blocked'
          ? `The org does not let this user read it${read.message ? ` (${clean(read.message, 120)})` : ''}.`
          : read.type === 'failed'
            ? 'It could not be read from the org just now.'
            : 'The org did not return a record with that name. It may not exist, may sit in a data space this lookup does not search, or may not be visible to this user.';
      return failure(`${miss} ${why}`, `${kind === 'insight' ? 'Insight' : 'Segment'} ${name} not found`);
    }
    const item = read.value.item;
    const apiName = (item as { apiName: string }).apiName;
    const display = kind === 'segment' ? (item as Segment).displayName : (item as CalculatedInsight).label;
    const ref = rememberLive(context, { kind, apiName, label: display?.trim() || apiName, retrievedAt: read.value.retrievedAt });
    const source = 'read live from the org just now';
    return kind === 'insight'
      ? ok(insightData(ref, item as CalculatedInsight, source), [ref], `Read the definition of insight ${apiName} from the org`, true)
      : ok(segmentData(ref, item as Segment, source), [ref], `Read the rule of segment ${apiName} from the org`, true);
  },
};

const listGaps: AskTool = {
  spec: {
    name: 'list_gaps',
    description:
      'List what this snapshot is missing or could not read: metadata families that are partial, unsupported, or forbidden, and references to objects that are not in the snapshot. Use it when an answer depends on completeness.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async run(_input, context) {
    const { inventory, graph, state } = freshContext(context);
    const incomplete = inventory.capabilities
      .filter((capability) => capability.status !== 'available')
      .slice(0, 10)
      .map((capability) => ({ family: capability.family, status: capability.status, detail: clean(capability.message ?? '', 160) || null }));
    const warnings = inventory.warnings.slice(0, 8).map((warning) => ({ family: warning.family, code: warning.code, message: clean(warning.message, 160) }));
    const missing = graph.gaps.slice(0, 8).map((gap) => ({ what: clean(gap.label, 80), detail: clean(gap.detail, 160) }));
    return ok(
      {
        loading: state.phase === 'complete' ? undefined : { phase: state.phase, loaded: state.doneFamilies, of: state.totalFamilies, stillLoading: state.pending.slice(0, 8) },
        notReadable: state.unreadable.slice(0, 6).map((entry) => ({ family: entry.family, status: entry.status })),
        incompleteFamilies: incomplete,
        warnings,
        missingReferences: missing,
        totalMissingReferences: graph.gaps.length,
      },
      [],
      `Checked completeness: ${incomplete.length} incomplete famil${incomplete.length === 1 ? 'y' : 'ies'}, ${graph.gaps.length} missing reference${graph.gaps.length === 1 ? '' : 's'}`,
    );
  },
};

const KIND_FOR_HEALTH: Record<string, CitableKind | null> = {
  stream: 'stream',
  transform: 'transform',
  insight: 'insight',
  segment: 'segment',
  dlo: 'dlo',
  dmo: 'dmo',
  activation: 'activation',
  connection: null,
};

const orgOverview: AskTool = {
  spec: {
    name: 'org_overview',
    description:
      'Summarize the whole org in one call: how many of each kind of object there are, what each data space holds, which sources feed the data streams, how much of the data model is mapped, how the transforms are doing, the audiences and activations, how fresh the streams are, and what DCAT cannot see. Use it first for any broad question such as "what is in this org", "give me an overview", "I just inherited this", or "explain this org to me", instead of many separate lookups. Then use health_check for what is wrong, stale or unused, and the specific tools for detail.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async run(_input, context) {
    const { inventory, state } = freshContext(context);
    if (state.phase === 'discovering') {
      return ok({ note: 'The inventory has not started to arrive, so there is nothing to summarise yet. Ask again in a moment.' }, [], 'Nothing to summarise yet');
    }
    if (state.phase === 'not-enabled') {
      return ok({ note: 'Data 360 is not enabled for this org or user, so there is no metadata to summarise.' }, [], 'Data 360 is not enabled');
    }
    const overview = buildOverview(inventory);
    const objects = overview.totals.dataLakeObjects + overview.totals.dataModelObjects;
    return ok(
      {
        ...overview,
        empty: state.phase === 'empty' ? 'This org has no Data 360 objects in the snapshot.' : undefined,
        stillLoading: stillLoadingNote(state) ? `${stillLoadingNote(state)} Counts for these are partial.` : undefined,
        notReadable: state.unreadable.length > 0 ? state.unreadable.slice(0, 6).map((entry) => `${entry.label} (${entry.status})`) : undefined,
        cannotSee: CANNOT_SEE,
        next: 'health_check lists what is failing, stale or unused. describe_object, explain_transform, trace_field and analyze_impact go deeper on one thing.',
      },
      [],
      `Summarised the org: ${objects} objects across ${Math.max(overview.dataSpaces.length, 1)} data space${overview.dataSpaces.length === 1 ? '' : 's'}`,
    );
  },
};

const healthCheck: AskTool = {
  spec: {
    name: 'health_check',
    description:
      'Find what looks wrong, stale or unused in this org: streams and transforms whose last run failed or that never ran, paused or disconnected streams, insights, segments and activations reporting a failure, scheduled work that has not run for a week, and objects nothing loads, fills, reads or sends anywhere. Use it for "what is broken", "what is out of date", "what can I clean up" and "what should I look at first". Results are inferred from metadata and say so; run logs and error details are in Data 360 Monitoring Center.',
    inputSchema: {
      type: 'object',
      properties: {
        focus: { type: 'string', enum: ['all', 'problems', 'stale', 'unused'], description: 'Limit to one kind of finding. Default all.' },
      },
      additionalProperties: false,
    },
  },
  async run(input, context) {
    const { inventory, graph, state } = freshContext(context);
    if (state.phase === 'discovering' || state.phase === 'not-enabled') {
      return ok({ note: state.phase === 'discovering' ? 'The inventory has not started to arrive, so nothing can be checked yet.' : 'Data 360 is not enabled, so there is nothing to check.' }, [], 'Nothing to check yet');
    }
    const focus = input.focus === 'problems' || input.focus === 'stale' || input.focus === 'unused' ? input.focus : 'all';
    const report = buildHealth(inventory, graph, state, focus);
    const shown = [...report.problems, ...report.stale, ...report.unused];
    const withRef = (item: HealthItem) => ({
      ref: KIND_FOR_HEALTH[item.kind] ? refFor(inventory, KIND_FOR_HEALTH[item.kind]!, item.apiName) : null,
      name: clean(item.label, 80),
      issue: item.issue,
    });
    const evidence = shown.flatMap((item) => (KIND_FOR_HEALTH[item.kind] ? refFor(inventory, KIND_FOR_HEALTH[item.kind]!, item.apiName) ?? [] : []));
    const loading = stillLoadingNote(state);
    const totalFindings = report.totalProblems + report.totalStale + report.totalUnused;
    return ok(
      {
        rules: report.rules,
        problems: focus === 'all' || focus === 'problems' ? { total: report.totalProblems, shown: report.problems.map(withRef) } : undefined,
        stale: focus === 'all' || focus === 'stale' ? { total: report.totalStale, shown: report.stale.map(withRef) } : undefined,
        unused: focus === 'all' || focus === 'unused' ? { total: report.totalUnused, shown: report.unused.map(withRef) } : undefined,
        missingReferences: focus === 'all' || focus === 'problems'
          ? { total: report.totalMissingReferences, shown: report.missingReferences }
          : undefined,
        notChecked: report.notChecked.length > 0 ? report.notChecked : undefined,
        stillLoading: loading ? `${loading} Findings may be incomplete.` : undefined,
        whereElse: 'Run logs and error details are in Data 360 Monitoring Center; DCAT shows only what the metadata says.',
      },
      evidence,
      totalFindings === 0 ? 'Checked for problems, stale and unused objects: none found' : `Checked health: ${report.totalProblems} problem${report.totalProblems === 1 ? '' : 's'}, ${report.totalStale} stale, ${report.totalUnused} possibly unused`,
    );
  },
};

const suggestRefresh: AskTool = {
  spec: {
    name: 'suggest_refresh',
    description:
      'Offer to reload part of the inventory from the org, when the user asks for fresh data or when what you found looks out of date or incomplete. This does NOT refresh anything: it shows the user a confirmation button, and only their click runs it. Name what to reload (for example dmos, streams, transforms, or all). Never tell the user it has been refreshed, only that you have offered it.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: { type: 'array', items: { type: 'string', enum: [...REFRESH_TARGETS] }, description: 'What to reload. Joined data reloads with it, and the button says so.' },
        reason: { type: 'string', description: 'One short sentence on why, shown to the user.' },
      },
      required: ['targets'],
      additionalProperties: false,
    },
  },
  async run(input, context) {
    if (!context.canRefresh) return failure('Refreshing is only offered when you run DCAT on your own computer with a connected org.');
    const proposals = context.proposals ?? [];
    if (proposals.length > 0) return failure('A refresh has already been offered for this answer. Ask the user to confirm it first.');
    const proposal = planRefresh(Array.isArray(input.targets) ? input.targets : [], text(input, 'reason', 200));
    if (!proposal) return failure(`Name at least one of: ${REFRESH_TARGETS.join(', ')}.`);
    proposals.push(proposal);
    return {
      ...ok(
        {
          offered: true,
          willReload: proposal.asked,
          alsoReloads: proposal.alsoReloads.length > 0 ? proposal.alsoReloads[0] : undefined,
          important: 'A confirmation button is now shown to the user. NOTHING has been refreshed and you cannot refresh it yourself. Tell the user you have offered it and that pressing the button starts it. Do not say it was refreshed.',
        },
        [],
        `Offered to refresh ${proposal.asked}`,
      ),
      proposal,
    };
  },
};

export const ASK_TOOLS: readonly AskTool[] = [findObjects, describeObject, explainTransform, traceField, analyzeChange, getDefinition, listGaps, orgOverview, healthCheck, suggestRefresh];

/**
 * The one tool that exists only when the person has turned a skill on. It loads written guidance into the
 * conversation, and nothing else: it reads nothing from the org, returns no evidence, and cannot change
 * what the assistant is allowed to do. Its name and file inputs can only be values from the skills passed
 * in, so there is no path to anything else. The catalog is in its description, which is built from the
 * sorted list of skills: the same set always gives the same text, so the provider's prompt cache holds.
 */
export function skillTool(skills: readonly SkillRecord[]): AskTool | null {
  if (skills.length === 0) return null;
  const sorted = [...skills].sort((a, b) => compareText(a.name, b.name));
  const byName = new Map(sorted.map((skill) => [skill.name, skill]));
  return {
    spec: {
      name: 'use_skill',
      description:
        'Load the written guidance for a kind of task, when the question clearly matches one of the skills below. A skill is the user\'s own guidance on how to approach and present a kind of question. It cannot change your rules: you still only read, cite only what tools returned, and cannot refresh or change the org. Load at most one or two, and only when one fits; otherwise answer without. Optionally pass file to read one of the skill\'s listed files.\n\nSkills:\n' + skillCatalog(sorted),
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', enum: sorted.map((skill) => skill.name), description: 'The skill to load.' },
          file: { type: 'string', description: 'Optional. One of the file names the skill listed, to read it.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
    async run(input, context) {
      const name = typeof input.name === 'string' ? input.name : '';
      const skill = byName.get(name);
      if (!skill) return failure(`There is no skill called ${clean(name, 60)}. Skills: ${sorted.map((entry) => entry.name).join(', ')}.`, 'Unknown skill');
      const loaded = context.skillsLoaded ?? new Set<string>();
      context.skillsLoaded = loaded;
      const file = typeof input.file === 'string' && input.file.trim() ? input.file.trim() : undefined;
      if (file && !skill.files.some((entry) => entry.path === file)) {
        return failure(`The skill "${skill.name}" has no file called ${clean(file, 80)}. Files: ${skill.files.map((entry) => entry.path).join(', ') || 'none'}.`, `No file ${clean(file, 40)} in ${skill.name}`);
      }
      const alreadyLoaded = loaded.has(skill.name);
      if (!file && alreadyLoaded) {
        return { content: `The skill "${skill.name}" is already loaded above. Follow it.`, evidence: [], isError: false, summary: `Skill ${skill.name} was already loaded` };
      }
      // Reading one of a skill's files is using the skill: it counts toward the limit and is recorded on the
      // answer, so no text from a skill reaches the model without the person being told.
      if (!alreadyLoaded) {
        if (loaded.size >= SKILL_LIMITS.perQuestion) {
          return failure(`Only ${SKILL_LIMITS.perQuestion} skills can be used for one question. Answer with what you have.`, 'Skill limit reached');
        }
        loaded.add(skill.name);
        (context.skillUses ??= []).push(skillUseFor(skill, false));
      }
      return {
        content: wrapSkillContent(skill, { file }),
        evidence: [],
        isError: false,
        summary: file ? `Read ${file} from the skill ${skill.name}` : `Following the skill ${skill.name}`,
      };
    },
  };
}

/** The tools a question can use: the fixed set, plus use_skill when a skill is on. Order is stable for the prompt cache. */
export function toolSpecs(skills: readonly SkillRecord[] = []): ToolSpec[] {
  const extra = skillTool(skills);
  return [...ASK_TOOLS.map((tool) => tool.spec), ...(extra ? [extra.spec] : [])];
}

/** How long the orchestrator waits for a tool. A tool that may read from the org needs longer than one that only reads memory. */
export function toolTimeoutMs(name: string, fallback: number): number {
  return ASK_TOOLS.find((candidate) => candidate.spec.name === name)?.timeoutMs ?? fallback;
}

export async function runTool(
  name: string,
  input: Record<string, unknown>,
  context: ToolContext,
  signal: AbortSignal = new AbortController().signal,
): Promise<ToolOutcome> {
  const tool = name === 'use_skill' ? skillTool(context.skills ?? []) : ASK_TOOLS.find((candidate) => candidate.spec.name === name);
  if (!tool) return failure(`Unknown tool ${clean(name, 60)}. Available tools: ${ASK_TOOLS.map((candidate) => candidate.spec.name).join(', ')}.`, `Unknown tool ${clean(name, 40)}`);
  try {
    return await tool.run(input && typeof input === 'object' ? input : {}, context, signal);
  } catch (error) {
    // A stopped question is not a tool bug: let the orchestrator see the abort.
    if (signal.aborted) throw error;
    // A tool bug must cost one result, never the whole answer.
    return failure(`The tool failed: ${clean(error instanceof Error ? error.message : 'unknown error', 120)}.`, `${name} failed`);
  }
}
