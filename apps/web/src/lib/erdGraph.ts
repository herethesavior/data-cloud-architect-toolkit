import dagre from '@dagrejs/dagre';
import { cardinalityWords, normalizeCardinality, reverseCardinality } from '@dcat/core';
import type {
  CanonicalCardinality,
  DataLakeObject,
  DataModelObject,
  DataTransform,
  InventorySnapshot,
  RelationshipEdge,
} from '@dcat/core';
import type { ErdCertaintyFilter, ErdLayoutDirection } from '@dcat/exporters';
import { buildLineageGraph, matchesErdFilter } from '@dcat/exporters';
import { isNamePatternActive, matchesNamePattern } from './graphNameFilter.ts';
import type { NamePatternFilter } from './graphNameFilter.ts';
import { MarkerType, Position } from '@xyflow/react';
import type { Edge, Node } from '@xyflow/react';

export type ErdSortMode = 'connected' | 'alphabetical';

export interface ErdPosition {
  x: number;
  y: number;
}

export interface ErdFieldModel {
  apiName: string;
  label: string;
  dataType: string;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
}

export type ErdObjectType = 'dmo' | 'dlo' | 'both';

/** Above this many nodes the explorer asks the user to narrow the view (see ErdExplorer). */
export const ERD_NODE_SOFT_LIMIT = 150;

export function exceedsErdSoftLimit(nodeCount: number): boolean {
  return nodeCount > ERD_NODE_SOFT_LIMIT;
}

type ErdObject = DataModelObject | DataLakeObject;
type ErdSelection = Array<{ kind: 'dlo' | 'dmo'; object: ErdObject }>;

function erdNodeId(kind: 'dlo' | 'dmo', apiName: string): string {
  return kind === 'dlo' ? `dlo:${apiName}` : apiName;
}

export interface ErdObjectNodeData extends Record<string, unknown> {
  label: string;
  apiName: string;
  kind: 'dlo' | 'dmo';
  category: string | null;
  dataSpace: string | null;
  fields: ErdFieldModel[];
  fieldCount: number;
  connectionCount: number;
  direction: ErdLayoutDirection;
  dimmed: boolean;
  related: boolean;
}

export interface ErdRelationshipEdgeData extends Record<string, unknown> {
  kind: 'relationship' | 'flow';
  /** Only for flow edges: data moving through a mapping or a transform. */
  flowKind?: 'mapping' | 'transform';
  /** Only for flow edges: the mapping name or transform label carrying the data. */
  via?: string;
  /** Only for flow edges: every mapping/transform aggregated into this one drawn edge. */
  flows?: Array<{ flowKind: 'mapping' | 'transform'; via: string }>;
  certainty: 'confirmed' | 'inferred' | 'unknown';
  /** Raw cardinality exactly as the source stated it ('' when none). */
  cardinality: string;
  /** Canonical `1:1`/`1:N`/`N:1`/`M:N`, or null when not provided/recognised. */
  cardinalityCanonical: CanonicalCardinality | null;
  /** Source status when Salesforce supplied one; DCAT never guesses it. */
  status: string | null;
  joinField: string;
  targetField: string | null;
  sourceLabel: string;
  targetLabel: string;
}

export type ErdObjectNode = Node<ErdObjectNodeData, 'erdObject'>;
export type ErdRelationshipEdge = Edge<ErdRelationshipEdgeData, 'smoothstep'>;

export const ERD_NODE_WIDTH = 280;
export const ERD_HEADER_HEIGHT = 52;
export const ERD_ROW_HEIGHT = 24;
export const ERD_FOOTER_HEIGHT = 24;
export const ERD_MAX_VISIBLE_FIELDS = 8;
export const ERD_DEFAULT_HANDLE = 'default';

export function erdSourceHandleId(field?: string): string {
  return `source:${field ?? ERD_DEFAULT_HANDLE}`;
}

export function erdTargetHandleId(field?: string): string {
  return `target:${field ?? ERD_DEFAULT_HANDLE}`;
}

export function erdNodeHeight(fieldCount: number): number {
  const visible = Math.min(fieldCount, ERD_MAX_VISIBLE_FIELDS);
  return ERD_HEADER_HEIGHT + visible * ERD_ROW_HEIGHT + (fieldCount > visible ? ERD_FOOTER_HEIGHT : 0);
}

export function erdTone(certainty: ErdRelationshipEdgeData['certainty']): string {
  if (certainty === 'confirmed') return 'var(--color-brand)';
  if (certainty === 'inferred') return 'var(--color-warning)';
  return 'var(--color-ink-faint)';
}

export function erdHandlePosition(direction: ErdLayoutDirection, type: 'source' | 'target'): Position {
  if (type === 'source') return direction === 'LR' ? Position.Right : Position.Bottom;
  return direction === 'LR' ? Position.Left : Position.Top;
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sortedFields(object: ErdObject, foreignKeys: Set<string>): ErdFieldModel[] {
  return [...object.fields]
    .sort((left, right) => left.apiName.localeCompare(right.apiName))
    .map((field) => ({
      apiName: field.apiName,
      label: field.label ?? field.apiName,
      dataType: field.dataType ?? 'Unknown',
      isPrimaryKey: field.isPrimaryKey,
      isForeignKey: foreignKeys.has(field.apiName),
    }));
}

function findJoinField(object: ErdObject, joinField: string): string | null {
  const target = normalized(joinField);
  if (!target) return null;
  // Exact name/label matches win over suffix matches anywhere in the list.
  for (const suffixOnly of [false, true]) {
    for (const field of object.fields) {
      const apiName = normalized(field.apiName);
      const label = normalized(field.label ?? '');
      const exact = apiName === target || label === target;
      const suffix = apiName.endsWith(target) || label.endsWith(target);
      if (suffixOnly ? suffix : exact) return field.apiName;
    }
  }
  return null;
}

function sortedObjects(
  selection: ErdSelection,
  sortMode: ErdSortMode,
  connectionCounts: Map<string, number>,
): ErdSelection {
  return [...selection].sort((left, right) => {
    const leftLabel = left.object.label ?? left.object.apiName;
    const rightLabel = right.object.label ?? right.object.apiName;
    if (sortMode === 'connected') {
      const difference = (connectionCounts.get(erdNodeId(right.kind, right.object.apiName)) ?? 0)
        - (connectionCounts.get(erdNodeId(left.kind, left.object.apiName)) ?? 0);
      if (difference !== 0) return difference;
    }
    return leftLabel.localeCompare(rightLabel) || left.object.apiName.localeCompare(right.object.apiName);
  });
}

export interface ErdGraph {
  nodes: ErdObjectNode[];
  edges: ErdRelationshipEdge[];
  /** Flow references skipped because an endpoint is not in this snapshot. */
  skippedFlowReferences: number;
  /** Transforms whose flow edges were not drawn because the metadata does not say which input feeds which output. */
  ambiguousFlowReferences: number;
}

interface ErdFlowDescriptor {
  id: string;
  source: string;
  target: string;
  flowKind: 'mapping' | 'transform';
  via: string;
}

interface AggregatedFlowEdge {
  id: string;
  source: string;
  target: string;
  flows: ErdFlowDescriptor[];
}

function uniqueNames(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

/**
 * Exact input→output object pairs for one transform, at API-name level.
 *
 * Lineage draws the transform as a node (every input feeds it, it feeds
 * every output), which is always truthful. Collapsing that node into
 * direct ERD flow edges is only truthful in two cases:
 * - the visual definition chains specific load nodes to specific output
 *   nodes (used when the input/output lists alone would be ambiguous), or
 * - there is a single input or a single output, so every listed input
 *   really does reach every listed output through the transform.
 * Anything else (several inputs, several outputs, no usable visual
 * paths) is ambiguous: no pair is invented and the caller counts it.
 */
export function transformFlowPairs(
  transform: Pick<DataTransform, 'inputs' | 'outputs' | 'visualDefinition'>,
): { pairs: Array<[string, string]>; ambiguous: boolean } {
  const inputs = uniqueNames(transform.inputs ?? []);
  const outputs = uniqueNames(transform.outputs ?? []);
  if (inputs.length === 0 || outputs.length === 0) return { pairs: [], ambiguous: false };
  const cartesian = (): Array<[string, string]> =>
    inputs.flatMap((input) => outputs.map((output): [string, string] => [input, output]));
  if (inputs.length === 1 || outputs.length === 1) return { pairs: cartesian(), ambiguous: false };

  const visual = transform.visualDefinition;
  if (visual && visual.edges.length > 0) {
    const known = new Map<string, string>();
    for (const name of [...inputs, ...outputs]) known.set(name.toLowerCase(), name);
    const inputSet = new Set(inputs.map((name) => name.toLowerCase()));
    const resolveNode = (nodeId: string): string | null => {
      const node = visual.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) return null;
      const candidates = [
        node.label,
        ...node.summary.map((entry) => entry.replace(/^(Input|Output):\s*/, '')),
      ];
      for (const candidate of candidates) {
        const hit = known.get(candidate.trim().toLowerCase());
        if (hit) return hit;
      }
      return null;
    };
    const adjacency = new Map<string, string[]>();
    for (const edge of visual.edges) {
      const list = adjacency.get(edge.source) ?? [];
      list.push(edge.target);
      adjacency.set(edge.source, list);
    }
    const pairs: Array<[string, string]> = [];
    const seenPairs = new Set<string>();
    for (const node of visual.nodes) {
      const inputName = resolveNode(node.id);
      if (!inputName || !inputSet.has(inputName.toLowerCase())) continue;
      const visited = new Set<string>([node.id]);
      const queue = [node.id];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const next of adjacency.get(current) ?? []) {
          if (visited.has(next)) continue;
          visited.add(next);
          queue.push(next);
          const outputName = resolveNode(next);
          if (!outputName) continue;
          const key = `${inputName.toLowerCase()}\u0000${outputName.toLowerCase()}`;
          if (seenPairs.has(key)) continue;
          seenPairs.add(key);
          pairs.push([inputName, outputName]);
        }
      }
    }
    if (pairs.length > 0) return { pairs, ambiguous: false };
  }
  return { pairs: [], ambiguous: true };
}

/**
 * One drawn relationship per (source, target, join field, target field).
 * Source-confirmed edges duplicate DCAT-inferred ones for the same field
 * (same pair, solid + dashed lines drawn on top of each other); the
 * confirmed edge wins, then the one carrying a stated cardinality.
 */
function dedupeRelationships(relationships: RelationshipEdge[]): RelationshipEdge[] {
  const certaintyRank = (certainty: RelationshipEdge['certainty']): number =>
    certainty === 'confirmed' ? 3 : certainty === 'inferred' ? 2 : 1;
  const byKey = new Map<string, RelationshipEdge>();
  for (const relationship of relationships) {
    const key = [
      relationship.source,
      relationship.target,
      (relationship.label ?? '').trim().toLowerCase(),
      (relationship.targetField ?? '').trim().toLowerCase(),
    ].join('\u0000');
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, relationship);
      continue;
    }
    const score = (edge: RelationshipEdge): number =>
      certaintyRank(edge.certainty) * 10 + (normalizeCardinality(edge.cardinality).canonical ? 1 : 0);
    if (score(relationship) > score(existing)) byKey.set(key, relationship);
  }
  return [...byKey.values()];
}

/**
 * One drawn flow edge per (source, target) pair. A medallion hop reached
 * by both a mapping and a transform (or two transforms) is one connector
 * whose detail lists every carrying flow, not coincident duplicates.
 */
function aggregateFlows(descriptors: ErdFlowDescriptor[]): AggregatedFlowEdge[] {
  const seen = new Set<string>();
  const groups = new Map<string, ErdFlowDescriptor[]>();
  for (const flow of descriptors) {
    const identity = [flow.source, flow.target, flow.flowKind, flow.via.trim().toLowerCase()].join('\u0000');
    if (seen.has(identity)) continue;
    seen.add(identity);
    const key = `${flow.source}\u0000${flow.target}`;
    const group = groups.get(key) ?? [];
    group.push(flow);
    groups.set(key, group);
  }
  return [...groups.values()].map((flows) => {
    const sorted = [...flows].sort((left, right) =>
      (left.flowKind === right.flowKind ? 0 : left.flowKind === 'mapping' ? -1 : 1)
      || left.via.localeCompare(right.via)
      || left.id.localeCompare(right.id));
    const first = sorted[0]!;
    return {
      id: sorted.length === 1 ? first.id : `flow:${first.source}:${first.target}`,
      source: first.source,
      target: first.target,
      flows: sorted,
    };
  });
}

/**
 * Builds a deterministic React Flow graph. Dagre runs here, outside render, and
 * is never recalculated while a node is dragged or the viewport moves.
 */
export function buildErdGraph(
  inventory: InventorySnapshot,
  options: {
    direction: ErdLayoutDirection;
    sortMode: ErdSortMode;
    objectType?: ErdObjectType;
  } = {
    direction: 'LR',
    sortMode: 'connected',
  },
): ErdGraph {
  const objectType = options.objectType ?? 'dmo';
  // Duplicate API names are one canvas node; React Flow ids must be unique.
  const seenNodeIds = new Set<string>();
  const selection: ErdSelection = [
    ...(objectType !== 'dmo' ? inventory.dlos.map((object) => ({ kind: 'dlo' as const, object })) : []),
    ...(objectType !== 'dlo' ? inventory.dmos.map((object) => ({ kind: 'dmo' as const, object })) : []),
  ].filter((entry) => {
    const id = erdNodeId(entry.kind, entry.object.apiName);
    if (seenNodeIds.has(id)) return false;
    seenNodeIds.add(id);
    return true;
  });
  const selectedIds = new Set(selection.map(({ kind, object }) => erdNodeId(kind, object.apiName)));

  // Relationship endpoint names come from a different payload than the DMO
  // list, so joins must tolerate casing differences like every other family.
  // Relationship edges are DMO↔DMO only, so DLO-only mode draws none of them.
  const canonicalByKey = new Map(inventory.dmos.map((object) => [object.apiName.trim().toLowerCase(), object.apiName]));
  const relationships = objectType === 'dlo'
    ? []
    : dedupeRelationships(inventory.relationships.flatMap((edge) => {
      const source = canonicalByKey.get(edge.source.trim().toLowerCase());
      const target = canonicalByKey.get(edge.target.trim().toLowerCase());
      return source && target ? [{ ...edge, source, target }] : [];
    }));

  // Flow edges (mappings and transform hops) come from the grounded lineage
  // graph. Anything touching a missing reference is skipped and counted;
  // edges whose ends exist but are outside the selected object types are
  // simply not drawn in this mode.
  const flowDescriptors: ErdFlowDescriptor[] = [];
  let skippedFlowReferences = 0;
  let ambiguousFlowReferences = 0;
  if (objectType !== 'dmo') {
    const lineage = buildLineageGraph(inventory);
    const lineageById = new Map(lineage.nodes.map((node) => [node.id, node]));
    const toErdId = (lineageId: string): string | null => {
      if (lineageId.startsWith('dlo:')) return lineageId;
      if (lineageId.startsWith('dmo:')) return lineageId.slice('dmo:'.length);
      return null;
    };
    const touchesExternal = (lineageId: string) => lineageById.get(lineageId)?.kind === 'external';
    for (const edge of lineage.edges) {
      if (edge.kind !== 'mapping') continue;
      if (touchesExternal(edge.source) || touchesExternal(edge.target)) {
        skippedFlowReferences += 1;
        continue;
      }
      if (edge.confidence !== 'source') continue;
      const source = toErdId(edge.source);
      const target = toErdId(edge.target);
      if (source && target && selectedIds.has(source) && selectedIds.has(target)) {
        flowDescriptors.push({ id: edge.id, source, target, flowKind: 'mapping', via: edge.label });
      }
    }
    const transformInputs = new Map<string, string[]>();
    const transformOutputs = new Map<string, string[]>();
    for (const edge of lineage.edges) {
      if (edge.kind === 'transform-input') {
        if (touchesExternal(edge.source)) {
          skippedFlowReferences += 1;
          continue;
        }
        if (edge.confidence !== 'source') continue;
        const list = transformInputs.get(edge.target) ?? [];
        list.push(edge.source);
        transformInputs.set(edge.target, list);
      } else if (edge.kind === 'transform-output') {
        if (touchesExternal(edge.target)) {
          skippedFlowReferences += 1;
          continue;
        }
        if (edge.confidence !== 'source') continue;
        const list = transformOutputs.get(edge.source) ?? [];
        list.push(edge.target);
        transformOutputs.set(edge.source, list);
      }
    }
    // Collapsing the transform node into a direct edge is only drawn
    // where the pairing is known (see transformFlowPairs); a cartesian
    // inputs×outputs pairing would invent medallion hops that the
    // metadata never stated.
    const transformRecords = new Map(
      inventory.dataTransforms.map((transform) => [transform.apiName.trim().toLowerCase(), transform]),
    );
    for (const [transformId, rawInputs] of transformInputs) {
      const outputs = transformOutputs.get(transformId) ?? [];
      if (outputs.length === 0) continue;
      const inputs = [...new Set(rawInputs)];
      const uniqueOutputs = [...new Set(outputs)];
      const transformNode = lineageById.get(transformId);
      const record = transformNode
        ? transformRecords.get(transformNode.apiName.trim().toLowerCase())
        : undefined;
      const inputNameById = new Map(inputs.map((id) => [id, lineageById.get(id)?.apiName ?? id]));
      const outputNameById = new Map(uniqueOutputs.map((id) => [id, lineageById.get(id)?.apiName ?? id]));
      // Pair from the lineage-resolved lists (external references already
      // filtered and counted), taking only the visual definition from the
      // record: pairing from the raw record lists would misjudge ambiguity
      // whenever a listed input/output is missing from the snapshot.
      const { pairs, ambiguous } = transformFlowPairs({
        inputs: [...inputNameById.values()],
        outputs: [...outputNameById.values()],
        visualDefinition: record?.visualDefinition ?? null,
      });
      if (ambiguous) {
        ambiguousFlowReferences += 1;
        continue;
      }
      const inputIdByName = new Map(
        [...inputNameById].map(([id, name]) => [name.trim().toLowerCase(), id]),
      );
      const outputIdByName = new Map(
        [...outputNameById].map(([id, name]) => [name.trim().toLowerCase(), id]),
      );
      for (const [inputName, outputName] of pairs) {
        const inputId = inputIdByName.get(inputName.trim().toLowerCase());
        const outputId = outputIdByName.get(outputName.trim().toLowerCase());
        if (!inputId || !outputId) continue;
        const source = toErdId(inputId);
        const target = toErdId(outputId);
        if (source && target && selectedIds.has(source) && selectedIds.has(target)) {
          flowDescriptors.push({
            id: `flow:${transformNode?.apiName ?? transformId}:${source}:${target}`,
            source,
            target,
            flowKind: 'transform',
            via: transformNode?.label ?? transformId,
          });
        }
      }
    }
  }

  const aggregatedFlows = aggregateFlows(flowDescriptors);

  const connectionCounts = new Map<string, number>();
  for (const relationship of relationships) {
    connectionCounts.set(relationship.source, (connectionCounts.get(relationship.source) ?? 0) + 1);
    connectionCounts.set(relationship.target, (connectionCounts.get(relationship.target) ?? 0) + 1);
  }
  for (const flow of aggregatedFlows) {
    connectionCounts.set(flow.source, (connectionCounts.get(flow.source) ?? 0) + 1);
    connectionCounts.set(flow.target, (connectionCounts.get(flow.target) ?? 0) + 1);
  }

  const objects = sortedObjects(selection, options.sortMode, connectionCounts);
  const dmoByApiName = new Map(inventory.dmos.map((object) => [object.apiName, object]));

  const foreignKeys = new Map<string, Set<string>>();
  for (const relationship of relationships) {
    if (!relationship.label) continue;
    const source = dmoByApiName.get(relationship.source);
    const field = source ? findJoinField(source, relationship.label) : null;
    if (!source || !field) continue;
    const keys = foreignKeys.get(source.apiName) ?? new Set<string>();
    keys.add(field);
    foreignKeys.set(source.apiName, keys);
  }

  const graph = new dagre.graphlib.Graph({ multigraph: true }).setDefaultEdgeLabel(() => ({}));
  graph.setGraph({
    rankdir: options.direction,
    nodesep: 56,
    ranksep: 148,
    marginx: 40,
    marginy: 40,
    acyclicer: 'greedy',
    // Same measured tradeoff as the lineage layout: above the soft limit
    // (the explicit draw-all path) tight-tree is several times faster on
    // wide graphs with a near-identical bounding box; at or under the
    // limit network-simplex keeps the higher-quality layout.
    ranker: objects.length > ERD_NODE_SOFT_LIMIT ? 'tight-tree' : 'network-simplex',
  });

  for (const { kind, object } of objects) {
    graph.setNode(erdNodeId(kind, object.apiName), {
      width: ERD_NODE_WIDTH,
      height: erdNodeHeight(object.fields.length),
    });
  }
  for (const relationship of relationships) {
    graph.setEdge(relationship.source, relationship.target, {}, relationship.id);
  }
  for (const flow of aggregatedFlows) {
    graph.setEdge(flow.source, flow.target, {}, flow.id);
  }
  try {
    dagre.layout(graph);
  } catch {
    // Dagre's recursive rank walk overflows the stack on very deep graphs.
    // Nodes without a laid-out position fall back to a grid below instead
    // of crashing the render (the explorer guard keeps this path rare).
  }

  const nodes: ErdObjectNode[] = objects.map(({ kind, object }, index) => {
    const nodeId = erdNodeId(kind, object.apiName);
    const laidOut = graph.node(nodeId) as { x?: number; y?: number } | undefined;
    const height = erdNodeHeight(object.fields.length);
    return {
      id: nodeId,
      type: 'erdObject',
      position: laidOut?.x != null && laidOut?.y != null && Number.isFinite(laidOut.x) && Number.isFinite(laidOut.y)
        ? { x: laidOut.x - ERD_NODE_WIDTH / 2, y: laidOut.y - height / 2 }
        : { x: (index % 8) * (ERD_NODE_WIDTH + 64), y: Math.floor(index / 8) * 340 },
      initialWidth: ERD_NODE_WIDTH,
      initialHeight: height,
      sourcePosition: erdHandlePosition(options.direction, 'source'),
      targetPosition: erdHandlePosition(options.direction, 'target'),
      data: {
        label: object.label ?? object.apiName,
        apiName: object.apiName,
        kind,
        category: object.category ?? null,
        dataSpace: object.dataSpace ?? null,
        fields: sortedFields(object, foreignKeys.get(object.apiName) ?? new Set<string>()),
        fieldCount: object.fields.length,
        connectionCount: connectionCounts.get(nodeId) ?? 0,
        direction: options.direction,
        dimmed: false,
        related: false,
      },
      ariaLabel: `${object.label ?? object.apiName} (${object.apiName})`,
      focusable: true,
    };
  });

  const byApiName = new Map(inventory.dmos.map((object) => [object.apiName, object]));
  const byErdId = new Map(objects.map(({ kind, object }) => [erdNodeId(kind, object.apiName), object]));
  const relationshipEdges: ErdRelationshipEdge[] = relationships.map((relationship) => {
    const source = byApiName.get(relationship.source)!;
    const target = byApiName.get(relationship.target)!;
    const joinField = relationship.label ?? relationship.certainty;
    const targetJoinField = relationship.targetField ?? null;
    const sourceFieldMatch = relationship.label ? findJoinField(source, relationship.label) : null;
    const targetFieldMatch = targetJoinField ? findJoinField(target, targetJoinField) : null;
    const tone = erdTone(relationship.certainty);
    const normalized = normalizeCardinality(relationship.cardinality);
    return {
      id: relationship.id,
      source: relationship.source,
      target: relationship.target,
      sourceHandle: erdSourceHandleId(sourceFieldMatch ?? undefined),
      targetHandle: erdTargetHandleId(targetFieldMatch ?? undefined),
      type: 'smoothstep',
      sourcePosition: erdHandlePosition(options.direction, 'source'),
      targetPosition: erdHandlePosition(options.direction, 'target'),
      label: normalized.canonical ? `${joinField} · ${normalized.canonical}` : joinField,
      labelStyle: { fill: 'var(--color-ink-soft)', fontSize: 11, fontWeight: 500 },
      labelBgStyle: { fill: 'var(--color-surface)', stroke: 'var(--color-line)' },
      labelBgPadding: [6, 3],
      labelBgBorderRadius: 4,
      style: {
        stroke: tone,
        strokeWidth: 1.8,
        strokeDasharray: relationship.certainty === 'confirmed' ? undefined : '7 5',
      },
      markerEnd: { type: MarkerType.ArrowClosed, color: tone, width: 16, height: 16 },
      ariaLabel: `${source.label ?? source.apiName} to ${target.label ?? target.apiName} via ${joinField}${targetJoinField ? ` to ${targetJoinField}` : ''}, ${normalized.canonical ? cardinalityWords(normalized.canonical) : 'cardinality not provided'}, ${relationship.certainty}`,
      data: {
        kind: 'relationship',
        certainty: relationship.certainty,
        cardinality: relationship.cardinality ?? '',
        cardinalityCanonical: normalized.canonical,
        status: relationship.status ?? null,
        joinField,
        targetField: targetJoinField,
        sourceLabel: source.label ?? source.apiName,
        targetLabel: target.label ?? target.apiName,
      },
      deletable: false,
      focusable: true,
    };
  });

  // Flow edges carry no cardinality (they show data moving, not object
  // relationships): neutral dotted style. Several flows between the same
  // pair (a mapping plus a transform, two transforms) aggregate into one
  // connector; certainty reads 'confirmed' only when every carrying flow
  // is a mapping naming its exact pair, otherwise the pairing is derived
  // through a transform and reads 'inferred'.
  const flowEdges: ErdRelationshipEdge[] = aggregatedFlows.map((flow) => {
    const source = byErdId.get(flow.source)!;
    const target = byErdId.get(flow.target)!;
    const tone = 'var(--color-ink-soft)';
    const vias = flow.flows.map((entry) => entry.via);
    const allMapping = flow.flows.every((entry) => entry.flowKind === 'mapping');
    const allTransform = flow.flows.every((entry) => entry.flowKind === 'transform');
    return {
      id: flow.id,
      source: flow.source,
      target: flow.target,
      sourceHandle: erdSourceHandleId(),
      targetHandle: erdTargetHandleId(),
      type: 'smoothstep',
      sourcePosition: erdHandlePosition(options.direction, 'source'),
      targetPosition: erdHandlePosition(options.direction, 'target'),
      label: flow.flows.length === 1 ? vias[0] : `${vias[0]} +${flow.flows.length - 1} more`,
      labelStyle: { fill: 'var(--color-ink-soft)', fontSize: 11, fontWeight: 500 },
      labelBgStyle: { fill: 'var(--color-surface)', stroke: 'var(--color-line)' },
      labelBgPadding: [6, 3],
      labelBgBorderRadius: 4,
      style: { stroke: tone, strokeWidth: 1.8, strokeDasharray: '2 4' },
      markerEnd: { type: MarkerType.ArrowClosed, color: tone, width: 16, height: 16 },
      ariaLabel: `${source.label ?? source.apiName} to ${target.label ?? target.apiName} via ${vias.join(', ')}, data flow`,
      data: {
        kind: 'flow',
        flowKind: allMapping ? 'mapping' : allTransform ? 'transform' : undefined,
        via: vias.join(' + '),
        flows: flow.flows.map((entry) => ({ flowKind: entry.flowKind, via: entry.via })),
        certainty: allMapping ? 'confirmed' : 'inferred',
        cardinality: '',
        cardinalityCanonical: null,
        status: null,
        joinField: '',
        targetField: null,
        sourceLabel: source.label ?? source.apiName,
        targetLabel: target.label ?? target.apiName,
      },
      deletable: false,
      focusable: true,
    };
  });

  return { nodes, edges: [...relationshipEdges, ...flowEdges], skippedFlowReferences, ambiguousFlowReferences };
}

/** Cardinality filter values; `none` matches edges with no canonical cardinality. */
export type ErdCardinalityFilter = 'all' | CanonicalCardinality | 'none';

export function filterErdEdges(
  edges: ErdRelationshipEdge[],
  filter: ErdCertaintyFilter,
  cardinality: ErdCardinalityFilter = 'all',
): ErdRelationshipEdge[] {
  return edges.filter((edge) => {
    if (!matchesErdFilter(edge.data?.certainty ?? 'unknown', filter)) return false;
    if (cardinality === 'all') return true;
    // Flow edges have no cardinality, so any specific cardinality filter hides them.
    if (edge.data?.kind === 'flow') return false;
    const canonical = edge.data?.cardinalityCanonical ?? null;
    return cardinality === 'none' ? canonical === null : canonical === cardinality;
  });
}

/**
 * Narrow a graph to one Data Space for the large-org guard. Objects with no
 * Data Space stay visible (the same rule the Lineage filter uses), and only
 * edges between visible nodes are kept.
 */
export function narrowErdGraphByDataSpace(graph: ErdGraph, dataSpace: string): ErdGraph {
  const wanted = dataSpace.trim().toLowerCase();
  const keep = new Set(graph.nodes
    .filter((node) => node.data.dataSpace === null || node.data.dataSpace.trim().toLowerCase() === wanted)
    .map((node) => node.id));
  return {
    nodes: graph.nodes.filter((node) => keep.has(node.id)),
    edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target)),
    skippedFlowReferences: graph.skippedFlowReferences,
    ambiguousFlowReferences: graph.ambiguousFlowReferences,
  };
}

/**
 * Narrow a graph to the objects whose API name matches the pattern — the
 * strict family subset (`EDP_` keeps every EDP_ object, nothing else). Only
 * edges between surviving objects are kept; the skipped-flow count is a
 * property of the full snapshot and is preserved.
 */
export function narrowErdGraphByNamePattern(graph: ErdGraph, filter: NamePatternFilter): ErdGraph {
  if (!isNamePatternActive(filter)) return graph;
  const keep = new Set(graph.nodes
    .filter((node) => matchesNamePattern(node.data.apiName, filter))
    .map((node) => node.id));
  return {
    nodes: graph.nodes.filter((node) => keep.has(node.id)),
    edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target)),
    skippedFlowReferences: graph.skippedFlowReferences,
    ambiguousFlowReferences: graph.ambiguousFlowReferences,
  };
}

/**
 * Lower-cased API names of objects that participate in at least one drawn
 * ERD connection: relationship endpoints, mapping source/targets, and
 * transform inputs/outputs. This is the raw-inventory counterpart of the
 * built graph's connectionCount, used by the connected-only narrowing
 * before any layout runs.
 *
 * With `withinApiNames` (lower-cased), only connections whose both ends are
 * in the set count — i.e. connected *within the current subset*, matching
 * the Lineage connected filter's view-relative semantics.
 */
export function erdConnectedApiNames(
  inventory: InventorySnapshot,
  withinApiNames?: ReadonlySet<string>,
): Set<string> {
  const connected = new Set<string>();
  const key = (apiName: string) => apiName.trim().toLowerCase();
  const addPair = (left: string | null | undefined, right: string | null | undefined) => {
    if (!left || !right) return;
    if (withinApiNames && (!withinApiNames.has(key(left)) || !withinApiNames.has(key(right)))) return;
    connected.add(key(left));
    connected.add(key(right));
  };
  for (const relationship of inventory.relationships) {
    addPair(relationship.source, relationship.target);
  }
  for (const mapping of inventory.mappings) {
    addPair(mapping.sourceObject, mapping.targetObject);
  }
  // The drawn graph pairs from lineage-resolved lists: references missing
  // from the snapshot are already excluded as externals, so a transform
  // with one missing input of two still draws flows from the known input.
  // Mirror that here by pairing only names present in the snapshot (and,
  // when narrowing, only names inside the subset being drawn).
  const knownNames = new Set<string>([
    ...inventory.dlos.map((object) => key(object.apiName)),
    ...inventory.dmos.map((object) => key(object.apiName)),
  ]);
  const effectiveNames = withinApiNames
    ? new Set([...knownNames].filter((name) => withinApiNames.has(name)))
    : knownNames;
  for (const transform of inventory.dataTransforms) {
    const resolved = {
      inputs: (transform.inputs ?? []).filter((name) => effectiveNames.has(key(name))),
      outputs: (transform.outputs ?? []).filter((name) => effectiveNames.has(key(name))),
      visualDefinition: transform.visualDefinition ?? null,
    };
    for (const [input, output] of transformFlowPairs(resolved).pairs) {
      addPair(input, output);
    }
  }
  return connected;
}

/** Counts per cardinality filter value over relationship edges (flow edges excluded). */
export function countErdCardinalities(edges: ErdRelationshipEdge[]): Record<ErdCardinalityFilter, number> {
  const counts: Record<ErdCardinalityFilter, number> = {
    all: 0,
    '1:1': 0,
    '1:N': 0,
    'N:1': 0,
    'M:N': 0,
    none: 0,
  };
  for (const edge of edges) {
    if (edge.data?.kind === 'flow') continue;
    counts.all += 1;
    const canonical = edge.data?.cardinalityCanonical ?? null;
    if (canonical) counts[canonical] += 1;
    else counts.none += 1;
  }
  return counts;
}

/**
 * Cardinality as seen from one end of the relationship: the viewed object is
 * the source (canonical as-is) or the target (reversed).
 */
export function perspectiveCardinality(
  canonical: CanonicalCardinality | null,
  isSource: boolean,
): CanonicalCardinality | null {
  return isSource ? canonical : reverseCardinality(canonical);
}

export function getErdPositions(nodes: ErdObjectNode[]): Record<string, ErdPosition> {
  return Object.fromEntries(nodes.map((node) => [node.id, { ...node.position }]));
}

export function applyErdPositions(
  nodes: ErdObjectNode[],
  positions: Record<string, ErdPosition>,
): ErdObjectNode[] {
  return nodes.map((node) => {
    const position = positions[node.id];
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return node;
    return { ...node, position: { x: position.x, y: position.y } };
  });
}

/**
 * Identity-preserving display mapping: nodes whose dimmed/related flags
 * did not change keep their object identity, so memoized node components
 * (and React Flow's own diffing) bail out during drags, pans, and
 * unrelated page re-renders instead of rebuilding every element.
 */
export function erdDisplayNodes(
  nodes: ErdObjectNode[],
  related: ReadonlySet<string>,
  search: string,
  traceNodeIds?: ReadonlySet<string> | null,
): ErdObjectNode[] {
  const traceActive = traceNodeIds != null;
  let changed = false;
  const mapped = nodes.map((node) => {
    const searchDimmed = search.trim().length > 0 && !nodeMatchesSearch(node, search);
    const dimmed = searchDimmed || (traceActive && !traceNodeIds.has(node.id));
    const relatedFlag = related.has(node.id) || (traceActive && traceNodeIds.has(node.id));
    if (node.data.dimmed === dimmed && node.data.related === relatedFlag) return node;
    changed = true;
    return {
      ...node,
      data: {
        ...node.data,
        dimmed,
        related: relatedFlag,
      },
    };
  });
  // Array identity matters as much as element identity: returning the
  // input array lets React Flow skip its store sync entirely when only
  // page chrome (the detail panel) re-rendered.
  return changed ? mapped : nodes;
}

export function erdDisplayEdges(
  edges: ErdRelationshipEdge[],
  nodeById: ReadonlyMap<string, ErdObjectNode>,
  options: {
    selectedNodeId: string | null;
    selectedEdgeId: string | null;
    search: string;
    traceEdgeIds?: ReadonlySet<string> | null;
  },
): ErdRelationshipEdge[] {
  const { selectedNodeId, selectedEdgeId, search, traceEdgeIds } = options;
  const traceActive = traceEdgeIds != null;
  let changed = false;
  const mapped = edges.map((edge) => {
    const highlighted = selectedEdgeId === edge.id
      || Boolean(selectedNodeId && (edge.source === selectedNodeId || edge.target === selectedNodeId))
      || (traceActive && traceEdgeIds.has(edge.id));
    const sourceNode = nodeById.get(edge.source);
    const targetNode = nodeById.get(edge.target);
    const searchDimmed = search.trim().length > 0
      && (!sourceNode || !nodeMatchesSearch(sourceNode, search))
      && (!targetNode || !nodeMatchesSearch(targetNode, search));
    const dimmed = searchDimmed || (traceActive && !traceEdgeIds.has(edge.id));
    const zIndex = highlighted ? 10 : 0;
    const opacity = dimmed ? 0.16 : 1;
    const strokeWidth = highlighted ? 2.4 : 1.8;
    if (edge.zIndex === zIndex && edge.style?.opacity === opacity && edge.style?.strokeWidth === strokeWidth) {
      return edge;
    }
    changed = true;
    return {
      ...edge,
      zIndex,
      style: {
        ...edge.style,
        opacity,
        strokeWidth,
      },
    };
  });
  return changed ? mapped : edges;
}

export function nodeMatchesSearch(node: ErdObjectNode, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [node.data.label, node.data.apiName, ...node.data.fields.flatMap((field) => [field.label, field.apiName])]
    .some((value) => value.toLowerCase().includes(needle));
}

/**
 * Minimap node colors: DLO/DMO read as distinct families at a glance (the
 * canvas dot is brand for both, which made the flat minimap a single-color
 * blur). Search-dimmed nodes recede to the neutral line color.
 */
export function erdMinimapNodeColor(node: ErdObjectNode): string {
  if (node.data.dimmed) return 'var(--color-line-strong)';
  return node.data.kind === 'dlo' ? 'var(--color-success)' : 'var(--color-brand)';
}

export function relatedNodeIds(edge: ErdRelationshipEdge | undefined, selectedNodeId: string | null): Set<string> {
  if (!edge || !selectedNodeId) return new Set<string>();
  if (edge.source === selectedNodeId) return new Set([edge.target]);
  if (edge.target === selectedNodeId) return new Set([edge.source]);
  return new Set<string>();
}

export type ErdTraceMode = 'off' | 'full' | 'upstream' | 'downstream';

export interface ErdTraceHighlight {
  nodeIds: ReadonlySet<string>;
  edgeIds: ReadonlySet<string>;
}

const EMPTY_TRACE: ErdTraceHighlight = { nodeIds: new Set<string>(), edgeIds: new Set<string>() };

/**
 * Path highlight over the drawn edges, mirroring the Lineage trace modes:
 * downstream follows edge direction from the anchor, upstream reverses
 * it, full takes the anchor's whole connected component. The anchor is
 * the selected edge's ends or the selected node; with no anchor (or mode
 * off) there is no highlight and nothing is dimmed.
 */
export function erdTraceHighlight(
  edges: readonly ErdRelationshipEdge[],
  mode: ErdTraceMode,
  selectedNodeId: string | null,
  selectedEdgeId: string | null,
): ErdTraceHighlight {
  if (mode === 'off') return EMPTY_TRACE;
  const anchorEdge = selectedEdgeId ? edges.find((edge) => edge.id === selectedEdgeId) : undefined;
  const anchors = anchorEdge
    ? [anchorEdge.source, anchorEdge.target]
    : selectedNodeId
      ? [selectedNodeId]
      : [];
  if (anchors.length === 0) return EMPTY_TRACE;

  const forward = new Map<string, ErdRelationshipEdge[]>();
  const reverse = new Map<string, ErdRelationshipEdge[]>();
  for (const edge of edges) {
    const outList = forward.get(edge.source) ?? [];
    outList.push(edge);
    forward.set(edge.source, outList);
    const inList = reverse.get(edge.target) ?? [];
    inList.push(edge);
    reverse.set(edge.target, inList);
  }

  const nodeIds = new Set<string>(anchors);
  const edgeIds = new Set<string>();
  const visit = (adjacency: Map<string, ErdRelationshipEdge[]>, nextOf: (edge: ErdRelationshipEdge) => string) => {
    const queue = [...anchors];
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index]!;
      for (const edge of adjacency.get(current) ?? []) {
        edgeIds.add(edge.id);
        const next = nextOf(edge);
        if (!nodeIds.has(next)) {
          nodeIds.add(next);
          queue.push(next);
        }
      }
    }
  };
  if (mode === 'downstream' || mode === 'full') visit(forward, (edge) => edge.target);
  if (mode === 'upstream' || mode === 'full') visit(reverse, (edge) => edge.source);
  if (mode === 'full') {
    // Every edge inside the component is part of the full path view.
    for (const edge of edges) {
      if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) edgeIds.add(edge.id);
    }
  }
  return { nodeIds, edgeIds };
}
