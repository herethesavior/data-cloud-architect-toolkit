import type { DataTransform, InventorySnapshot, TransformExplanation } from '@dcat/core';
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
import { indexFor, KIND_FOR_RESULT, missMessage, resolveNamed, searchObjects, similarFields, squash } from './lookup.ts';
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
  inventory: InventorySnapshot;
  graph: LineageGraph;
  /** Step-by-step explanation for a transform; null when the org did not expose it. */
  loadExplanation(transform: DataTransform): Promise<TransformExplanation | null>;
}

export interface ToolOutcome {
  /** JSON string handed to the model. */
  content: string;
  /** `kind:apiName` references this result is evidence for. */
  evidence: string[];
  isError: boolean;
  /** One line for the user's "how I found this" panel. */
  summary: string;
}

export interface AskTool {
  spec: ToolSpec;
  run(input: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome>;
}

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
  const value = typeof input.limit === 'number' ? input.limit : Number(input.limit);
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

function ok(data: unknown, evidence: string[], summary: string): ToolOutcome {
  const { content } = fitToBudget(data);
  return { content, evidence: [...new Set(evidence)], isError: false, summary };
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
  async run(input, { inventory }) {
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
    return ok(
      {
        matches,
        shown: matches.length,
        total,
        note: matches.length === 0
          ? 'Nothing in this snapshot matches. It may be absent or not loaded yet. Try fewer or different words.'
          : total !== undefined && total > matches.length ? `${total - matches.length} more of this type exist; search by name to narrow.` : undefined,
      },
      matches.flatMap((match) => (match.ref ? [match.ref] : [])),
      matches.length === 0 ? `Searched for ${label}: no matches` : `Searched for ${label}: ${total ?? matches.length} match${(total ?? matches.length) === 1 ? '' : 'es'}`,
    );
  },
};

const describeObject: AskTool = {
  spec: {
    name: 'describe_object',
    description:
      'Describe one data lake object (DLO) or data model object (DMO): its fields, the streams that fill it, the mappings that read or write it, the transforms that read or write it, and its relationships. Accepts an API name or label. For an object with many fields, pass fieldQuery to find specific fields instead of reading all of them.',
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
  async run(input, { inventory }) {
    const apiName = text(input, 'apiName');
    if (!apiName) return failure('apiName is required.');
    const wanted = input.kind === 'dlo' ? 'dlo' : input.kind === 'dmo' ? 'dmo' : undefined;
    const found = resolveObject(inventory, apiName, wanted);
    if ('error' in found) return failure(found.error, `${apiName} not found`);
    const { kind, object } = found;

    const mappings = inventory.mappings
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

    const self = refFor(inventory, kind, object.apiName)!;
    const data = {
      ref: self,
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
    };
    const evidence = [
      self,
      ...streams.flatMap((stream) => refFor(inventory, 'stream', stream.apiName) ?? []),
      ...[...reading.slice(0, 6), ...writing.slice(0, 6)].flatMap((transform) => refFor(inventory, 'transform', transform.apiName) ?? []),
    ];
    return ok(data, evidence, `Read ${kind.toUpperCase()} ${object.apiName}: ${object.fields.length} fields, ${mappings.length} mapping${mappings.length === 1 ? '' : 's'}`);
  },
};

const explainTransform: AskTool = {
  spec: {
    name: 'explain_transform',
    description:
      'Explain how a data transform builds its output: each step in plain language (filters with their exact conditions, joins with their keys, formulas, summaries), and where every output field comes from. Use this for any question about how something is calculated, filtered, or combined. Accepts an API name or label. When the question is about ONE output field, pass field to get just that field\'s origin and the steps it passes through, which is shorter and more precise than the whole transform.',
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
  async run(input, { inventory, loadExplanation }) {
    const name = text(input, 'name');
    if (!name) return failure('A transform name is required.');
    const { match: transform, candidates } = resolveNamed(inventory.dataTransforms, name);
    if (!transform) return failure(missMessage(inventory, 'transform', name, ['transform'], candidates), `Transform ${name} not found`);

    const ref = refFor(inventory, 'transform', transform.apiName)!;
    const header = {
      ref,
      label: clean(transform.label ?? transform.apiName, 80),
      type: transform.type ?? null,
      status: transform.status ?? null,
      schedule: clean(transform.schedule ?? '', 80) || null,
      inputs: (transform.inputs ?? []).slice(0, 12),
      outputs: (transform.outputs ?? []).slice(0, 12),
    };

    let explanation: TransformExplanation | null = null;
    try {
      explanation = await loadExplanation(transform);
    } catch {
      explanation = null;
    }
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
  async run(input, { inventory, graph }) {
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
  async run(input, { inventory, graph }) {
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
        snapshotComplete: analysis.snapshotComplete,
        note: field ? 'Beyond the first hop most links are at object level only; they show that something depends on the object, not on this exact field.' : undefined,
      },
      ref ? [ref] : [],
      `Checked impact of ${field ? `${canonical}.${field}` : canonical} (${direction}): ${analysis.totalCount} item${analysis.totalCount === 1 ? '' : 's'}`,
    );
  },
};

const getDefinition: AskTool = {
  spec: {
    name: 'get_definition',
    description:
      'Read how a calculated insight (KPI) is calculated, or the rule that decides who is in a segment (audience), in the org\'s own words and formulas. Accepts an API name or label.',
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
  async run(input, { inventory }) {
    const name = text(input, 'name');
    if (input.kind === 'insight') {
      const { match: insight, candidates } = resolveNamed(inventory.calculatedInsights ?? [], name);
      if (!insight) return failure(missMessage(inventory, 'calculated insight', name, ['insight'], candidates), `Insight ${name} not found`);
      const ref = refFor(inventory, 'insight', insight.apiName)!;
      return ok(
        {
          ref,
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
        },
        [ref],
        `Read the definition of insight ${insight.apiName}`,
      );
    }
    if (input.kind === 'segment') {
      const { match: segment, candidates } = resolveNamed(inventory.segments ?? [], name, (item) => item.displayName);
      if (!segment) return failure(missMessage(inventory, 'segment', name, ['segment'], candidates.map((item) => ({ apiName: item.apiName, label: item.displayName }))), `Segment ${name} not found`);
      const ref = refFor(inventory, 'segment', segment.apiName)!;
      return ok(
        {
          ref,
          label: clean(segment.displayName ?? segment.apiName, 80),
          builtOn: segment.segmentOnApiName ?? null,
          status: segment.segmentStatus ?? null,
          refresh: segment.publishInterval ?? null,
          lookback: segment.lookbackPeriod ?? null,
          rule: segment.criteriaText ? clean(segment.criteriaText, 1_500) : null,
          note: segment.criteriaText ? undefined : 'No readable filter rule was returned for this segment (for example it is defined with SQL).',
        },
        [ref],
        `Read the rule of segment ${segment.apiName}`,
      );
    }
    return failure('kind must be "insight" or "segment".');
  },
};

const listGaps: AskTool = {
  spec: {
    name: 'list_gaps',
    description:
      'List what this snapshot is missing or could not read: metadata families that are partial, unsupported, or forbidden, and references to objects that are not in the snapshot. Use it when an answer depends on completeness.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async run(_input, { inventory, graph }) {
    const incomplete = inventory.capabilities
      .filter((capability) => capability.status !== 'available')
      .slice(0, 10)
      .map((capability) => ({ family: capability.family, status: capability.status, detail: clean(capability.message ?? '', 160) || null }));
    const warnings = inventory.warnings.slice(0, 8).map((warning) => ({ family: warning.family, code: warning.code, message: clean(warning.message, 160) }));
    const missing = graph.gaps.slice(0, 8).map((gap) => ({ what: clean(gap.label, 80), detail: clean(gap.detail, 160) }));
    return ok(
      { incompleteFamilies: incomplete, warnings, missingReferences: missing, totalMissingReferences: graph.gaps.length },
      [],
      `Checked completeness: ${incomplete.length} incomplete famil${incomplete.length === 1 ? 'y' : 'ies'}, ${graph.gaps.length} missing reference${graph.gaps.length === 1 ? '' : 's'}`,
    );
  },
};

export const ASK_TOOLS: readonly AskTool[] = [findObjects, describeObject, explainTransform, traceField, analyzeChange, getDefinition, listGaps];

export function toolSpecs(): ToolSpec[] {
  return ASK_TOOLS.map((tool) => tool.spec);
}

export async function runTool(name: string, input: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
  const tool = ASK_TOOLS.find((candidate) => candidate.spec.name === name);
  if (!tool) return failure(`Unknown tool ${clean(name, 60)}. Available tools: ${ASK_TOOLS.map((candidate) => candidate.spec.name).join(', ')}.`, `Unknown tool ${clean(name, 40)}`);
  try {
    return await tool.run(input && typeof input === 'object' ? input : {}, context);
  } catch (error) {
    // A tool bug must cost one result, never the whole answer.
    return failure(`The tool failed: ${clean(error instanceof Error ? error.message : 'unknown error', 120)}.`, `${name} failed`);
  }
}
