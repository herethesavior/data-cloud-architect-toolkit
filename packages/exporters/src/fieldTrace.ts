import type { CalculatedInsight, DataTransform, InventorySnapshot, Segment, TransformFieldFlow } from '@dcat/core';
import type { LineageEdge, LineageGraph, LineageNode } from './lineage.ts';

/**
 * Field-level lineage: follow one field backwards to where it comes from, or
 * forwards to what it feeds, across mappings (DLO -> DMO) and transforms
 * (anything -> output). Every hop is a link some metadata names; where field
 * detail runs out the trace stops and says why instead of guessing.
 */

export type FieldTraceDirection = 'upstream' | 'downstream' | 'both';
export type FieldHopKind = 'passthrough' | 'rename' | 'derived' | 'aggregate' | 'used';

export interface FieldRef {
  object: string;
  field: string;
  /** insight and segment refs are the KPI or audience a field feeds. */
  kind: 'dlo' | 'dmo' | 'insight' | 'segment' | 'unknown';
}

export interface FieldHop {
  id: string;
  from: FieldRef;
  to: FieldRef;
  via: 'mapping' | 'transform' | 'insight' | 'segment';
  /** Lineage node id (transform, insight, segment) or edge id (mapping) that carries this hop. */
  viaId: string;
  viaLabel: string;
  kind: FieldHopKind;
  confidence: 'exact' | 'derived';
  /** Plain-language note on what happens to the value on this hop. */
  note: string | null;
  /** Steps away from the traced field; upstream hops count down, downstream up. */
  distance: number;
  direction: 'upstream' | 'downstream';
}

export interface FieldTraceStop {
  ref: FieldRef;
  direction: 'upstream' | 'downstream';
  reason: string;
}

export interface FieldTrace {
  start: FieldRef;
  direction: FieldTraceDirection;
  hops: FieldHop[];
  /** Every field on the trace, start first. */
  refs: FieldRef[];
  stops: FieldTraceStop[];
  /** True when the depth limit cut the trace short. */
  truncated: boolean;
}

export const FIELD_TRACE_MAX_DEPTH = 30;
const MAX_REFS = 400;

function norm(value: string): string {
  return value.trim().toLowerCase();
}

function refKey(object: string, field: string): string {
  return `${norm(object)}\u0000${norm(field)}`;
}

interface HopIndex {
  bySource: Map<string, FieldHop[]>;
  byTarget: Map<string, FieldHop[]>;
  kinds: Map<string, FieldRef['kind']>;
  nodesByObject: Map<string, LineageNode>;
}

function mappingHopKind(source: string, target: string, transformation: string | null): FieldHopKind {
  if (transformation) return 'derived';
  return norm(source) === norm(target) ? 'passthrough' : 'rename';
}

function flowHopKind(kind: TransformFieldFlow['kind']): FieldHopKind {
  return kind === 'rename' ? 'rename' : kind === 'derived' ? 'derived' : kind === 'aggregate' ? 'aggregate' : 'passthrough';
}

/** A measure like `SUM(Order.Amount)` is a summary; a bare `Order.Amount` is a copy; anything else is a calculation. */
function insightHopKind(formula: string | null | undefined, reference: { object: string; field: string }): FieldHopKind {
  const text = (formula ?? '').trim();
  if (!text || text === `${reference.object}.${reference.field}`) return 'passthrough';
  return /^(sum|avg|count|min|max|unique|median)\s*\(/i.test(text) ? 'aggregate' : 'derived';
}

const indexCache = new WeakMap<LineageGraph, HopIndex>();

function indexFor(graph: LineageGraph): HopIndex {
  const cached = indexCache.get(graph);
  if (cached) return cached;
  const built = buildIndex(graph);
  indexCache.set(graph, built);
  return built;
}

function buildIndex(graph: LineageGraph): HopIndex {
  const kinds = new Map<string, FieldRef['kind']>();
  const nodesByObject = new Map<string, LineageNode>();
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const node of graph.nodes) {
    if (node.kind === 'dlo' || node.kind === 'dmo') {
      kinds.set(norm(node.apiName), node.kind);
      nodesByObject.set(norm(node.apiName), node);
    }
  }
  const refOf = (object: string, field: string): FieldRef => ({ object, field, kind: kinds.get(norm(object)) ?? 'unknown' });

  const bySource = new Map<string, FieldHop[]>();
  const byTarget = new Map<string, FieldHop[]>();
  const seen = new Set<string>();
  const add = (hop: Omit<FieldHop, 'id' | 'distance' | 'direction'>) => {
    const id = `${hop.via}:${hop.viaId}:${refKey(hop.from.object, hop.from.field)}>${refKey(hop.to.object, hop.to.field)}`;
    if (seen.has(id)) return;
    seen.add(id);
    const full: FieldHop = { ...hop, id, distance: 0, direction: 'downstream' };
    const sourceKey = refKey(hop.from.object, hop.from.field);
    const targetKey = refKey(hop.to.object, hop.to.field);
    bySource.set(sourceKey, [...(bySource.get(sourceKey) ?? []), full]);
    byTarget.set(targetKey, [...(byTarget.get(targetKey) ?? []), full]);
  };

  for (const edge of graph.edges) {
    if (edge.kind !== 'mapping' || edge.fieldLinks.length === 0) continue;
    const source = nodesById.get(edge.source);
    const target = nodesById.get(edge.target);
    if (!source || !target) continue;
    for (const link of edge.fieldLinks) {
      add({
        from: refOf(source.apiName, link.sourceField),
        to: refOf(target.apiName, link.targetField),
        via: 'mapping',
        viaId: edge.id,
        viaLabel: edge.label,
        kind: mappingHopKind(link.sourceField, link.targetField, link.transformation),
        confidence: 'exact',
        note: link.transformation,
      });
    }
  }

  for (const node of graph.nodes) {
    if (node.kind === 'insight' && node.entity?.kind === 'insight') {
      const insight = node.entity.value as CalculatedInsight;
      for (const insightField of insight.fields ?? []) {
        for (const reference of insightField.references) {
          const kind = insightHopKind(insightField.formula, reference);
          add({
            from: refOf(reference.object, reference.field),
            to: { object: insight.apiName, field: insightField.apiName, kind: 'insight' },
            via: 'insight',
            viaId: node.id,
            viaLabel: node.label,
            kind,
            confidence: kind === 'passthrough' ? 'exact' : 'derived',
            note: kind === 'passthrough' ? null : insightField.formula ?? null,
          });
        }
      }
      continue;
    }
    if (node.kind === 'segment' && node.entity?.kind === 'segment') {
      const segment = node.entity.value as Segment;
      for (const reference of segment.criteriaFields ?? []) {
        add({
          from: refOf(reference.object, reference.field),
          to: { object: segment.apiName, field: 'Audience rule', kind: 'segment' },
          via: 'segment',
          viaId: node.id,
          viaLabel: node.label,
          kind: 'used',
          confidence: 'exact',
          note: segment.criteriaText ?? null,
        });
      }
      continue;
    }
    if (node.kind !== 'transform' || node.entity?.kind !== 'transform') continue;
    const transform = node.entity.value as DataTransform;
    for (const flow of transform.fieldFlow ?? []) {
      add({
        from: refOf(flow.fromObject, flow.fromField),
        to: refOf(flow.toObject, flow.toField),
        via: 'transform',
        viaId: node.id,
        viaLabel: node.label,
        kind: flowHopKind(flow.kind),
        confidence: flow.confidence,
        note: flow.via,
      });
    }
  }

  return { bySource, byTarget, kinds, nodesByObject };
}

function objectNode(index: HopIndex, object: string): LineageNode | null {
  return index.nodesByObject.get(norm(object)) ?? null;
}

function edgesInto(graph: LineageGraph, nodeId: string): LineageEdge[] {
  return graph.edges.filter((edge) => edge.target === nodeId && edge.kind !== 'relationship');
}

function edgesFrom(graph: LineageGraph, nodeId: string): LineageEdge[] {
  return graph.edges.filter((edge) => edge.source === nodeId && edge.kind !== 'relationship');
}

function nameOf(graph: LineageGraph, id: string): string {
  const node = graph.nodes.find((candidate) => candidate.id === id);
  return node ? node.label : id;
}

/** Why a trace ends at a field: the object-level facts that explain the missing field detail. */
function describeStop(graph: LineageGraph, index: HopIndex, ref: FieldRef, direction: 'upstream' | 'downstream'): string {
  if (ref.kind === 'insight' || ref.kind === 'segment') {
    const owner = graph.nodes.find((candidate) => candidate.id === `${ref.kind}:${ref.object}`);
    const consumers = owner ? edgesFrom(graph, owner.id) : [];
    if (direction === 'upstream') return `${ref.kind === 'insight' ? 'The insight' : 'The segment'} is defined by the fields listed above.`;
    if (consumers.length === 0) return `Nothing in this snapshot uses ${ref.kind === 'insight' ? 'this insight' : 'this segment'}.`;
    const names = [...new Set(consumers.map((edge) => `"${nameOf(graph, edge.target)}"`))].slice(0, 3).join(', ');
    return `Used by ${names} at object level only.`;
  }
  const node = objectNode(index, ref.object);
  if (!node) return `${ref.object} is not in this snapshot, so nothing further is known about it.`;

  if (direction === 'upstream') {
    const incoming = edgesInto(graph, node.id);
    const stream = incoming.find((edge) => edge.kind === 'ingestion');
    if (stream) {
      return `Loaded by data stream "${nameOf(graph, stream.source)}". Salesforce does not say which source column feeds ${ref.field}.`;
    }
    const writer = incoming.find((edge) => edge.kind === 'transform-output');
    if (writer) {
      return `Written by transform "${nameOf(graph, writer.source)}", but no field-level detail was returned for it (transforms created before December 2025 may not expose it).`;
    }
    const mapped = incoming.find((edge) => edge.kind === 'mapping');
    if (mapped) {
      return `${ref.object} is mapped from "${nameOf(graph, mapped.source)}", but no mapping names ${ref.field}.`;
    }
    return `Nothing in this snapshot feeds ${ref.object}.`;
  }

  const outgoing = edgesFrom(graph, node.id);
  const consumers = outgoing.filter((edge) => !['mapping', 'transform-input'].includes(edge.kind));
  if (consumers.length > 0) {
    const names = [...new Set(consumers.map((edge) => `"${nameOf(graph, edge.target)}"`))].slice(0, 3).join(', ');
    return `Used by ${names} at object level only; Salesforce does not say which fields they read.`;
  }
  const next = outgoing.find((edge) => edge.kind === 'mapping' || edge.kind === 'transform-input');
  if (next) {
    return `${ref.object} feeds "${nameOf(graph, next.target)}", but no field detail names ${ref.field}.`;
  }
  return `${ref.object} is not used downstream in this snapshot.`;
}

/**
 * Trace a field across mappings and transforms. Distances are signed in the
 * returned hops: upstream hops carry a negative position through `direction`.
 */
export function traceFieldLineage(
  graph: LineageGraph,
  start: { object: string; field: string },
  direction: FieldTraceDirection = 'both',
  maxDepth = FIELD_TRACE_MAX_DEPTH,
): FieldTrace {
  const index = indexFor(graph);
  const startRef: FieldRef = { object: start.object, field: start.field, kind: index.kinds.get(norm(start.object)) ?? 'unknown' };
  const hops: FieldHop[] = [];
  const refs = new Map<string, FieldRef>([[refKey(start.object, start.field), startRef]]);
  const stops: FieldTraceStop[] = [];
  let truncated = false;

  const walk = (way: 'upstream' | 'downstream') => {
    const visited = new Set<string>([refKey(start.object, start.field)]);
    let frontier: FieldRef[] = [startRef];
    // The first field that could not be added once the cap was reached, so the
    // trace can say it is incomplete instead of looking finished.
    let capped: FieldRef | null = null;
    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth += 1) {
      const next: FieldRef[] = [];
      for (const ref of frontier) {
        const found = (way === 'upstream' ? index.byTarget : index.bySource).get(refKey(ref.object, ref.field)) ?? [];
        if (found.length === 0) {
          stops.push({ ref, direction: way, reason: describeStop(graph, index, ref, way) });
          continue;
        }
        for (const hop of found) {
          hops.push({ ...hop, distance: depth, direction: way });
          const other = way === 'upstream' ? hop.from : hop.to;
          const key = refKey(other.object, other.field);
          if (visited.has(key)) continue;
          if (refs.size < MAX_REFS) {
            visited.add(key);
            refs.set(key, other);
            next.push(other);
          } else {
            capped ??= other;
          }
        }
      }
      frontier = next;
    }
    if (capped) {
      truncated = true;
      stops.push({
        ref: capped,
        direction: way,
        reason: `This trace shows the first ${MAX_REFS} fields and stopped adding more. Trace a narrower field to see the rest.`,
      });
    }
    if (frontier.length > 0) {
      truncated = true;
      for (const ref of frontier) stops.push({ ref, direction: way, reason: 'The trace stopped at its depth limit.' });
    }
  };

  if (direction === 'upstream' || direction === 'both') walk('upstream');
  if (direction === 'downstream' || direction === 'both') walk('downstream');

  return { start: startRef, direction, hops, refs: [...refs.values()], stops, truncated };
}

const KIND_WORDS: Record<FieldHopKind, string> = {
  passthrough: 'copied as is',
  rename: 'renamed',
  derived: 'calculated',
  aggregate: 'summarised',
  used: 'used as an input',
};

export function describeFieldHop(hop: FieldHop): string {
  const how = KIND_WORDS[hop.kind];
  const where = `${hop.via === 'segment' ? 'the rule of segment' : hop.via} "${hop.viaLabel}"`;
  return `${hop.from.object}.${hop.from.field} → ${hop.to.object}.${hop.to.field}: ${how} by ${where}${hop.note ? ` (${hop.note})` : ''}`;
}

/** A readable write-up of a trace for handover notes and change tickets. */
export function exportFieldTraceMarkdown(trace: FieldTrace, orgAlias: string): string {
  const lines: string[] = [
    `# Field trace: ${trace.start.object}.${trace.start.field}`,
    '',
    `Org: ${orgAlias}. Direction: ${trace.direction}. ${trace.hops.length} hop${trace.hops.length === 1 ? '' : 's'}.`,
    '',
  ];
  for (const way of ['upstream', 'downstream'] as const) {
    const hops = trace.hops.filter((hop) => hop.direction === way).sort((a, b) => a.distance - b.distance);
    if (hops.length === 0 && trace.direction !== 'both' && trace.direction !== way) continue;
    lines.push(`## ${way === 'upstream' ? 'Where it comes from' : 'What it feeds'}`, '');
    if (hops.length === 0) lines.push('No field-level links were found.');
    for (const hop of hops) {
      lines.push(`${hop.distance}. ${describeFieldHop(hop)} — ${hop.confidence === 'exact' ? 'named in metadata' : 'derived by DCAT'}`);
    }
    for (const stop of trace.stops.filter((candidate) => candidate.direction === way)) {
      lines.push('', `Stops at ${stop.ref.object}.${stop.ref.field}: ${stop.reason}`);
    }
    lines.push('');
  }
  if (trace.truncated) lines.push('Note: the trace was cut short at its depth limit.', '');
  return `${lines.join('\n')}\n`;
}

/** An object a user can start a trace from, with its fields. */
export interface TraceableObject {
  object: string;
  kind: 'dlo' | 'dmo';
  label: string;
  dataSpace: string | null;
  fields: string[];
}

/** Every DLO and DMO that has fields, sorted by label. */
export function listTraceableObjects(inventory: InventorySnapshot): TraceableObject[] {
  const toObject = (kind: 'dlo' | 'dmo') => (object: InventorySnapshot['dlos'][number] | InventorySnapshot['dmos'][number]): TraceableObject => ({
    object: object.apiName,
    kind,
    label: object.label?.trim() || object.apiName,
    dataSpace: object.dataSpace?.trim() || null,
    fields: object.fields.map((field) => field.apiName),
  });
  return [...inventory.dlos.map(toObject('dlo')), ...inventory.dmos.map(toObject('dmo'))]
    .filter((object) => object.fields.length > 0)
    .sort((a, b) => a.label.localeCompare(b.label) || a.object.localeCompare(b.object));
}

/** Fields of `object` that appear in some field-level link, even when the object's own field list omits them. */
export function linkedFieldNames(graph: LineageGraph, object: string): string[] {
  const index = indexFor(graph);
  const names = new Map<string, string>();
  const take = (hops: Map<string, FieldHop[]>) => {
    for (const list of hops.values()) {
      for (const hop of list) {
        for (const ref of [hop.from, hop.to]) {
          if (norm(ref.object) === norm(object)) names.set(norm(ref.field), ref.field);
        }
      }
    }
  };
  take(index.bySource);
  take(index.byTarget);
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * A few fields worth tracing, for people who do not know where to start: output
 * fields that something feeds, one per object first so the list is varied.
 */
export function suggestFieldTraces(graph: LineageGraph, limit = 6): FieldRef[] {
  const index = indexFor(graph);
  const perObject = new Map<string, FieldRef[]>();
  // Calculated and summarised fields answer "how is this built?"; renames and plain copies are less telling.
  const rank = (hops: FieldHop[]) => (hops.some((hop) => hop.kind === 'derived' || hop.kind === 'aggregate') ? 0
    : hops.some((hop) => hop.kind === 'rename') ? 1 : 2);
  const entries = [...index.byTarget.entries()]
    .filter(([, hops]) => hops[0]!.to.kind !== 'insight' && hops[0]!.to.kind !== 'segment')
    .map(([key, hops]) => ({ key, ref: hops[0]!.to, rank: rank(hops) }))
    .sort((a, b) => a.rank - b.rank || a.ref.object.localeCompare(b.ref.object) || a.ref.field.localeCompare(b.ref.field));
  for (const entry of entries) {
    const list = perObject.get(norm(entry.ref.object)) ?? [];
    list.push(entry.ref);
    perObject.set(norm(entry.ref.object), list);
  }
  const picked: FieldRef[] = [];
  for (let round = 0; picked.length < limit; round += 1) {
    let added = false;
    for (const list of perObject.values()) {
      const ref = list[round];
      if (ref && picked.length < limit) {
        picked.push(ref);
        added = true;
      }
    }
    if (!added) break;
  }
  return picked;
}
