import type { InventorySnapshot, NormalizedCardinality, ResourceFamily, ResourceProvenance } from '@dcat/core';
import { cardinalityLabel } from '@dcat/core';
import { exportCsvTable } from './csv.ts';
import { mdCell, mdTable } from './markdown.ts';
import { buildLineageGraph, filterLineageGraph } from './lineage.ts';
import type {
  LineageConfidence,
  LineageEdge,
  LineageFieldLink,
  LineageGap,
  LineageGraph,
  LineageNode,
  LineageNodeKind,
} from './lineage.ts';

/**
 * Impact analysis is a decision view over the same grounded graph the lineage
 * explorer uses. It never invents field mappings: an exact field link is only
 * emitted when the current snapshot names that field on that object. Broader
 * object-level paths are kept, but labelled as derived rather than source-named.
 */

export type ImpactTargetKind = 'object' | 'field' | 'relationship';
export type ImpactDirection = 'downstream' | 'upstream' | 'both';
export type ImpactDepth = 'direct' | 'all';
export type ImpactGroup =
  | 'mappings' | 'transforms' | 'objects' | 'streams' | 'relationships' | 'insights'
  | 'audiences' | 'profiles' | 'actions' | 'gaps';
export type ImpactExplorer =
  | 'dlos'
  | 'dmos'
  | 'data-streams'
  | 'data-transforms'
  | 'mappings'
  | 'erd'
  | 'lineage'
  | 'audiences'
  | 'dictionary';

export interface ImpactTarget {
  id: string;
  kind: ImpactTargetKind;
  label: string;
  anchorLabel: string;
  subtitle: string;
  apiName: string;
  objectKind: 'dlo' | 'dmo' | null;
  objectApiName: string | null;
  fieldApiName: string | null;
  relationshipId: string | null;
  dataSpace: string | null;
  nodeId: string | null;
  edgeId: string | null;
}

export interface ImpactEvidenceStep {
  id: string;
  edgeId: string;
  kind: LineageEdge['kind'] | 'field-mapping' | 'join-hint';
  label: string;
  detail: string;
  confidence: LineageConfidence;
  hop: number;
  source: string;
  target: string;
  provenance: ResourceProvenance | null;
  objectLevelOnly: boolean;
}

export interface ImpactItem {
  id: string;
  kind: LineageNodeKind | 'gap' | 'relationship';
  group: ImpactGroup;
  label: string;
  subtitle: string;
  direction: 'upstream' | 'downstream';
  hop: number;
  confidence: LineageConfidence;
  certainty: 'confirmed' | 'inferred' | 'unknown' | null;
  /** Structured cardinality for relationship items; null for everything else. */
  cardinality: NormalizedCardinality | null;
  why: string;
  steps: ImpactEvidenceStep[];
  explorer: ImpactExplorer;
  dataSpace: string | null;
  gapId: string | null;
}

export type ImpactSort = 'group' | 'hop' | 'label' | 'confidence';

/**
 * Count breakdown of the (filtered) items in an analysis. Every group and
 * confidence key is present, zero-filled, so consumers never re-derive them.
 */
export interface ImpactSummary {
  byGroup: Record<ImpactGroup, number>;
  byConfidence: Record<LineageConfidence, number>;
  /**
   * Group/confidence counts over the traversal scope before item filters
   * (confidences/groups/exact/query), so filter chips can show stable
   * denominators that do not collapse when a filter is toggled off.
   */
  scope: {
    byGroup: Record<ImpactGroup, number>;
    byConfidence: Record<LineageConfidence, number>;
  };
  directDownstreamCount: number;
  directUpstreamCount: number;
  exactFieldMatchCount: number;
  gapCount: number;
  /** Longest hop reached by any kept item; 0 when nothing was reached. */
  maxHop: number;
  /**
   * Distinct graph nodes beyond the target that the traversal reached,
   * before item filtering. The target seed itself is not counted, and a
   * seed removed by a data-space filter counts as zero.
   */
  visitedNodeCount: number;
}

/** Effective item-filter scope of an analysis, echoed for honest reporting. */
export interface ImpactFilters {
  /** Null means every confidence was included. */
  confidences: LineageConfidence[] | null;
  /** Null means every group was included. */
  groups: ImpactGroup[] | null;
  /** Only meaningful (and only reported) for field targets. */
  exactFieldOnly: boolean;
  /** Trimmed result-search text; empty means no search filter. */
  query: string;
  dataSpace: string | null;
}

export interface ImpactAnalysisOptions {
  direction?: ImpactDirection;
  depth?: ImpactDepth;
  /** Hop cap for `depth: 'all'`; `direct` always caps at 1. Null/undefined is unbounded. */
  maxHops?: number | null;
  /** Keep only items with one of these confidences. Undefined keeps all. */
  confidences?: LineageConfidence[];
  /** Keep only items in these groups. Undefined keeps all. */
  groups?: ImpactGroup[];
  /** Field targets only: keep direct items whose final step is an exact named field link. */
  exactFieldOnly?: boolean;
  /** Case-insensitive substring matched against label, subtitle, data space, and evidence steps. */
  query?: string;
  sort?: ImpactSort;
  dataSpace?: string | null;
  graph?: LineageGraph;
}

export interface ImpactAnalysis {
  target: ImpactTarget;
  direction: ImpactDirection;
  depth: ImpactDepth;
  /** Effective hop cap: 1 for direct, the clamped `maxHops`, or null when unbounded. */
  maxHops: number | null;
  sort: ImpactSort;
  items: ImpactItem[];
  directCount: number;
  totalCount: number;
  downstreamCount: number;
  upstreamCount: number;
  exactFieldMatchCount: number;
  summary: ImpactSummary;
  /** The item filters that produced `items`; see `ImpactFilters`. */
  filters: ImpactFilters;
  /** Whether the snapshot families this analysis depends on are settled. */
  snapshotComplete: boolean;
  /**
   * Integrity gaps anchored on visited nodes, before item filters. This can
   * be non-empty while `summary.gapCount` is zero when gaps are filtered out.
   */
  gaps: LineageGap[];
  graph: LineageGraph;
}

const CONFIDENCE_LABELS: Record<LineageConfidence, string> = {
  source: 'Named in metadata',
  derived: 'Derived by DCAT',
  missing: 'Missing reference',
};

export { CONFIDENCE_LABELS as IMPACT_CONFIDENCE_LABELS };

const GROUP_LABELS: Record<ImpactGroup, string> = {
  mappings: 'Mappings to review',
  transforms: 'Transforms to review',
  objects: 'Objects affected',
  streams: 'Streams & sources',
  relationships: 'Relationships to review',
  insights: 'Insights to review',
  audiences: 'Audiences to review',
  profiles: 'Profiles and graphs to review',
  actions: 'Actions to review',
  gaps: 'Integrity gaps',
};

export { GROUP_LABELS as IMPACT_GROUP_LABELS };

const ALL_CONFIDENCE_VALUES: LineageConfidence[] = ['source', 'derived', 'missing'];

function key(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? '';
}

function text(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed || fallback;
}

function objectEntries(inventory: InventorySnapshot): { kind: 'dlo' | 'dmo'; object: InventorySnapshot['dlos'][number] | InventorySnapshot['dmos'][number] }[] {
  return [
    ...inventory.dlos.map((object) => ({ kind: 'dlo' as const, object })),
    ...inventory.dmos.map((object) => ({ kind: 'dmo' as const, object })),
  ];
}

/** Every selectable object, field, and relationship in the active snapshot. */
export function buildImpactTargets(inventory: InventorySnapshot): ImpactTarget[] {
  const targets: ImpactTarget[] = [];

  for (const { kind, object } of objectEntries(inventory)) {
    const label = text(object.label, object.apiName);
    targets.push({
      id: `${kind}:${object.apiName}`,
      kind: 'object',
      label,
      anchorLabel: object.apiName,
      subtitle: `${kind.toUpperCase()} · ${object.dataSpace || 'No data space'}`,
      apiName: object.apiName,
      objectKind: kind,
      objectApiName: object.apiName,
      fieldApiName: null,
      relationshipId: null,
      dataSpace: object.dataSpace ?? null,
      nodeId: `${kind}:${object.apiName}`,
      edgeId: null,
    });

    for (const field of object.fields) {
      const fieldLabel = text(field.label, field.apiName);
      targets.push({
        id: `field:${kind}:${object.apiName}:${field.apiName}`,
        kind: 'field',
        label: fieldLabel,
        anchorLabel: `${object.apiName}.${field.apiName}`,
        subtitle: `${label} · ${kind.toUpperCase()} field · ${field.apiName}`,
        apiName: field.apiName,
        objectKind: kind,
        objectApiName: object.apiName,
        fieldApiName: field.apiName,
        relationshipId: null,
        dataSpace: object.dataSpace ?? null,
        nodeId: `${kind}:${object.apiName}`,
        edgeId: null,
      });
    }
  }

  for (const relationship of inventory.relationships) {
    const label = text(relationship.label, relationship.id);
    targets.push({
      id: `relationship:${relationship.id}`,
      kind: 'relationship',
      label,
      anchorLabel: `${relationship.source} → ${relationship.target}`,
      subtitle: `${relationship.certainty} · ${relationship.source} → ${relationship.target}`,
      apiName: relationship.id,
      objectKind: null,
      objectApiName: null,
      fieldApiName: null,
      relationshipId: relationship.id,
      dataSpace: null,
      nodeId: null,
      edgeId: `relationship:${relationship.id}`,
    });
  }

  const order: Record<ImpactTargetKind, number> = { object: 0, field: 1, relationship: 2 };
  return targets.sort((left, right) =>
    order[left.kind] - order[right.kind]
    || left.label.localeCompare(right.label)
    || left.anchorLabel.localeCompare(right.anchorLabel));
}

/** Resolves a persisted or deep-linked target id without trusting its contents. */
export function resolveImpactTarget(inventory: InventorySnapshot, id: string | null | undefined): ImpactTarget | null {
  if (!id?.trim()) return null;
  const targets = buildImpactTargets(inventory);
  return targets.find((target) => target.id === id)
    ?? targets.find((target) => key(target.id) === key(id))
    ?? null;
}

interface ExactFieldMatch {
  edge: LineageEdge;
  link: LineageFieldLink;
  side: 'source' | 'target';
}

function findExactFieldMatches(graph: LineageGraph, target: ImpactTarget): ExactFieldMatch[] {
  if (target.kind !== 'field' || !target.nodeId || !target.fieldApiName) return [];
  const matches: ExactFieldMatch[] = [];
  for (const edge of graph.edges) {
    for (const link of edge.fieldLinks) {
      if (edge.source === target.nodeId && key(link.sourceField) === key(target.fieldApiName)) {
        matches.push({ edge, link, side: 'source' });
        continue;
      }
      if (edge.target === target.nodeId && key(link.targetField) === key(target.fieldApiName)) {
        matches.push({ edge, link, side: 'target' });
      }
    }
  }
  return matches;
}

function nodeLabel(node: LineageNode | undefined, id: string): string {
  return node ? text(node.label, node.apiName) : id.split(':').slice(1).join(':') || id;
}

function explorerForNode(node: LineageNode | undefined): ImpactExplorer {
  if (!node) return 'lineage';
  if (node.kind === 'dlo') return 'dlos';
  if (node.kind === 'dmo') return 'dmos';
  if (node.kind === 'stream' || node.kind === 'connector') return 'data-streams';
  if (node.kind === 'transform') return 'data-transforms';
  if (node.kind === 'segment' || node.kind === 'activation' || node.kind === 'target'
    || node.kind === 'identity' || node.kind === 'graph'
    || node.kind === 'dataaction' || node.kind === 'actiontarget') return 'audiences';
  return 'lineage';
}

function groupForEdge(edge: LineageEdge): ImpactGroup {
  if (edge.kind === 'mapping') return 'mappings';
  if (edge.kind === 'transform-input' || edge.kind === 'transform-output') return 'transforms';
  if (edge.kind === 'relationship') return 'relationships';
  if (edge.kind === 'insight-input') return 'insights';
  if (edge.kind === 'segment-source' || edge.kind === 'activation-segment' || edge.kind === 'activation-target') return 'audiences';
  if (edge.kind === 'identity-input' || edge.kind === 'identity-output' || edge.kind === 'graph-input') return 'profiles';
  if (edge.kind === 'action-source' || edge.kind === 'action-graph' || edge.kind === 'action-target') return 'actions';
  return 'streams';
}

function groupForNode(node: LineageNode | undefined): ImpactGroup {
  if (!node || node.kind === 'external') return 'gaps';
  if (node.kind === 'dlo' || node.kind === 'dmo') return 'objects';
  if (node.kind === 'transform') return 'transforms';
  if (node.kind === 'insight') return 'insights';
  if (node.kind === 'segment' || node.kind === 'activation' || node.kind === 'target') return 'audiences';
  if (node.kind === 'identity' || node.kind === 'graph') return 'profiles';
  if (node.kind === 'dataaction' || node.kind === 'actiontarget') return 'actions';
  return 'streams';
}

function edgeItemLabel(edge: LineageEdge, next: LineageNode | undefined): string {
  if (edge.kind === 'mapping') return text(edge.label, 'Data mapping');
  if (edge.kind === 'relationship') return `Relationship · ${text(edge.label, edge.relationshipCertainty ?? 'unspecified')}`;
  if (edge.kind === 'transform-input') return `Input · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'transform-output') return `Output · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'insight-input') return `Insight · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'segment-source') return `Segment · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'activation-segment') return `Activation · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'activation-target') return `Activation target · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'identity-input') return `Identity input · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'identity-output') return `Unified profile · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'graph-input') return `Data graph · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'action-source' || edge.kind === 'action-graph') return `Data action · ${nodeLabel(next, edge.target)}`;
  if (edge.kind === 'action-target') return `Action target · ${nodeLabel(next, edge.target)}`;
  return `${text(edge.label, 'Ingestion')} · ${nodeLabel(next, edge.target)}`;
}

function makeChain(anchor: string, steps: ImpactEvidenceStep[]): string {
  // Each step label already ends with the node it reaches, so appending the
  // final node again would only duplicate it.
  return [anchor, ...steps.map((step) => step.label)].filter(Boolean).join(' → ');
}

/**
 * Builds a depth-aware, evidence-carrying impact summary from a snapshot.
 * Exact field links are never widened by name similarity; object-level paths
 * remain visible but are marked derived when starting from a field.
 */
export function analyzeImpact(
  inventory: InventorySnapshot,
  target: ImpactTarget,
  options: ImpactAnalysisOptions = {},
): ImpactAnalysis {
  const direction = options.direction ?? 'both';
  const depth = options.depth ?? 'direct';
  const sort = options.sort ?? 'group';
  const maxHops = resolveMaxHops(depth, options.maxHops);
  const baseGraph = options.graph ?? buildLineageGraph(inventory);
  const graph = options.dataSpace
    ? filterLineageGraph(baseGraph, { dataSpace: options.dataSpace })
    : baseGraph;

  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const edgeById = new Map(graph.edges.map((edge) => [edge.id, edge]));
  const items: ImpactItem[] = [];
  const itemKeys = new Set<string>();
  // Best reach wins: the downstream walk completes before the upstream
  // walk starts, so first-reach would keep a deep downstream reach even
  // when the node is one hop upstream. Keep the smallest hop; on a tie the
  // earlier direction (downstream walks first) is kept. Gaps anchored on a
  // node inherit this best reach.
  const visited = new Map<string, { hop: number; dir: 'upstream' | 'downstream' }>();
  const markVisited = (nodeId: string, hop: number, dir: 'upstream' | 'downstream') => {
    const existing = visited.get(nodeId);
    if (!existing || hop < existing.hop) visited.set(nodeId, { hop, dir });
  };
  if (target.nodeId) {
    markVisited(target.nodeId, 0, direction === 'upstream' ? 'upstream' : 'downstream');
  }
  const exactMatches = findExactFieldMatches(graph, target);

  const addItem = (item: ImpactItem) => {
    const itemKey = `${item.id}:${item.direction}:${item.group}`;
    if (itemKeys.has(itemKey)) return;
    itemKeys.add(itemKey);
    items.push(item);
  };

  const addEdgeItem = (
    edge: LineageEdge,
    steps: ImpactEvidenceStep[],
    next: LineageNode | undefined,
    dir: 'upstream' | 'downstream',
  ) => {
    const lastStep = steps[steps.length - 1];
    if (!lastStep) return;
    const confidence = lastStep.objectLevelOnly ? 'derived' : edge.confidence;
    const group = groupForEdge(edge);
    const explorer: ImpactExplorer = group === 'relationships'
      ? 'erd'
      : group === 'mappings'
        ? 'mappings'
        : group === 'transforms'
          ? 'data-transforms'
          : group === 'audiences' || group === 'profiles' || group === 'actions'
            ? 'audiences'
            : group === 'insights'
              ? 'lineage'
              : 'data-streams';
    addItem({
      id: edge.id,
      kind: edge.kind === 'relationship' ? 'relationship' : (next?.kind ?? 'external'),
      group,
      label: edgeItemLabel(edge, next),
      subtitle: `${nodeLabel(nodeById.get(edge.source), edge.source)} → ${nodeLabel(nodeById.get(edge.target), edge.target)}`,
      direction: dir,
      hop: lastStep.hop,
      confidence,
      certainty: edge.relationshipCertainty,
      cardinality: edge.kind === 'relationship' ? (edge.cardinality ?? null) : null,
      why: makeChain(target.anchorLabel, steps),
      steps,
      explorer,
      dataSpace: next?.dataSpace ?? null,
      gapId: confidence === 'missing' ? `gap:${edge.id}` : null,
    });
  };

  const addNodeItem = (node: LineageNode | undefined, steps: ImpactEvidenceStep[], dir: 'upstream' | 'downstream') => {
    const lastStep = steps[steps.length - 1];
    if (!node || node.kind === 'transform' || !lastStep) return;
    addItem({
      id: node.id,
      kind: node.kind,
      group: groupForNode(node),
      label: nodeLabel(node, node.id),
      subtitle: text(node.subtitle, node.kind.toUpperCase()),
      direction: dir,
      hop: lastStep.hop,
      confidence: lastStep.objectLevelOnly ? 'derived' : lastStep.confidence,
      certainty: null,
      cardinality: null,
      why: makeChain(target.anchorLabel, steps),
      steps,
      explorer: explorerForNode(node),
      dataSpace: node.dataSpace,
      gapId: node.kind === 'external' ? `gap:${lastStep.edgeId}` : null,
    });
  };

  const makeStep = (
    edge: LineageEdge,
    directionOfEdge: 'upstream' | 'downstream',
    hop: number,
    match: ExactFieldMatch | null,
  ): ImpactEvidenceStep => {
    const nextId = directionOfEdge === 'downstream' ? edge.target : edge.source;
    const objectLevelOnly = target.kind !== 'object' && !match;
    let label = `${text(edge.label, edge.kind)} → ${nodeLabel(nodeById.get(nextId), nextId)}`;
    let detail = edge.detail;
    if (match) {
      const fieldPair = `${match.link.sourceField} → ${match.link.targetField}`;
      label = edge.kind === 'relationship'
        ? `Join hint ${fieldPair}`
        : `${text(edge.label, 'Mapping')} · ${fieldPair}`;
      detail = match.link.transformation
        ? `${edge.detail} Transformation: ${match.link.transformation}.`
        : `${edge.detail} Exact field link named in the current snapshot for ${target.anchorLabel}.`;
    } else if (objectLevelOnly) {
      detail = `${edge.detail} Reached through object-level lineage; field continuity is not recorded past this point.`;
      label = `Object-level · ${label}`;
    }
    return {
      id: `${edge.id}:${directionOfEdge}:${match ? 'field' : 'object'}`,
      edgeId: edge.id,
      kind: match ? (edge.kind === 'relationship' ? 'join-hint' : 'field-mapping') : edge.kind,
      label,
      detail,
      confidence: objectLevelOnly ? 'derived' : edge.confidence,
      hop,
      source: edge.source,
      target: nextId,
      provenance: edge.provenance,
      objectLevelOnly,
    };
  };

  // Exact field matches are added before the general walk so their evidence,
  // rather than the object-level label, wins when both reach the same edge.
  for (const match of exactMatches) {
    const dir = match.side === 'source' ? 'downstream' : 'upstream';
    if (direction !== 'both' && direction !== dir) continue;
    const step = makeStep(match.edge, dir, 1, match);
    const nextId = step.target;
    const next = nodeById.get(nextId);
    addEdgeItem(match.edge, [step], next, dir);
    markVisited(nextId, 1, dir);
    addNodeItem(next, [step], dir);
  }

  const relationshipEdge = target.kind === 'relationship' && target.edgeId
    ? edgeById.get(target.edgeId)
    : null;
  // The relationship step itself seeds each directional walk, so items past
  // either endpoint carry the relationship in their evidence chain.
  const relationshipSteps = new Map<'downstream' | 'upstream', ImpactEvidenceStep>();
  if (relationshipEdge) {
    for (const dir of ['downstream', 'upstream'] as const) {
      if (direction !== 'both' && direction !== dir) continue;
      const step = makeStep(relationshipEdge, dir, 1, null);
      relationshipSteps.set(dir, step);
      const nextId = step.target;
      const next = nodeById.get(nextId);
      addEdgeItem(relationshipEdge, [step], next, dir);
      markVisited(nextId, 1, dir);
      addNodeItem(next, [step], dir);
    }
  }

  const forward = new Map<string, LineageEdge[]>();
  const backward = new Map<string, LineageEdge[]>();
  const pushEdge = (map: Map<string, LineageEdge[]>, key: string, edge: LineageEdge) => {
    const list = map.get(key);
    if (list) list.push(edge);
    else map.set(key, [edge]);
  };
  for (const edge of graph.edges) {
    pushEdge(forward, edge.source, edge);
    pushEdge(backward, edge.target, edge);
  }

  interface QueueEntry {
    nodeId: string;
    hop: number;
    steps: ImpactEvidenceStep[];
    dir: 'upstream' | 'downstream';
  }

  const walk = (
    dir: 'upstream' | 'downstream',
    seeds: { nodeId: string; hop: number; steps: ImpactEvidenceStep[] }[],
  ) => {
    const adjacency = dir === 'downstream' ? forward : backward;
    const seen = new Set(seeds.map((seed) => seed.nodeId));
    const queue: QueueEntry[] = seeds.map((seed) => ({ ...seed, dir }));
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      for (const edge of adjacency.get(current.nodeId) ?? []) {
        const nextId = dir === 'downstream' ? edge.target : edge.source;
        const hop = current.hop + 1;
        if (maxHops !== null && hop > maxHops) continue;
        if (seen.has(nextId)) {
          // Converged node: the node item already exists, but this edge is
          // a distinct dependency (e.g. the second mapping into a diamond's
          // sink, or a cycle back edge). Record the edge item with the
          // chain that reaches it here; do not re-queue the node.
          const seenMatch = exactMatches.find((candidate) => candidate.edge.id === edge.id) ?? null;
          const seenStep = makeStep(edge, dir, hop, seenMatch);
          const seenNext = nodeById.get(nextId);
          addEdgeItem(edge, [...current.steps, seenStep], seenNext, dir);
          continue;
        }
        seen.add(nextId);
        markVisited(nextId, hop, dir);
        const match = exactMatches.find((candidate) => candidate.edge.id === edge.id) ?? null;
        const step = makeStep(edge, dir, hop, match);
        const chain = [...current.steps, step];
        const next = nodeById.get(nextId);
        addEdgeItem(edge, chain, next, dir);
        addNodeItem(next, chain, dir);
        queue.push({ nodeId: nextId, hop, steps: chain, dir });
      }
    }
  };

  const startIds = target.nodeId ? [target.nodeId] : [];
  if (target.kind === 'relationship' && relationshipEdge) {
    if (direction === 'both' || direction === 'downstream') {
      const seedStep = relationshipSteps.get('downstream');
      walk('downstream', [{
        nodeId: relationshipEdge.target,
        hop: seedStep ? 1 : 0,
        steps: seedStep ? [seedStep] : [],
      }]);
    }
    if (direction === 'both' || direction === 'upstream') {
      const seedStep = relationshipSteps.get('upstream');
      walk('upstream', [{
        nodeId: relationshipEdge.source,
        hop: seedStep ? 1 : 0,
        steps: seedStep ? [seedStep] : [],
      }]);
    }
  } else {
    const seeds = startIds.map((nodeId) => ({ nodeId, hop: 0, steps: [] as ImpactEvidenceStep[] }));
    if (direction === 'both' || direction === 'downstream') walk('downstream', seeds);
    if (direction === 'both' || direction === 'upstream') walk('upstream', seeds);
  }

  const gaps = graph.gaps.filter((gap) => gap.focusNodeId && visited.has(gap.focusNodeId));
  for (const gap of gaps) {
    const reach = gap.focusNodeId ? visited.get(gap.focusNodeId) : undefined;
    addItem({
      id: gap.id,
      kind: 'gap',
      group: 'gaps',
      label: gap.label,
      subtitle: gap.severity === 'warning' ? 'Needs review' : 'Informational',
      direction: reach?.dir ?? 'downstream',
      hop: reach?.hop ?? 1,
      confidence: 'missing',
      certainty: null,
      cardinality: null,
      why: gap.detail,
      steps: [],
      explorer: 'lineage',
      dataSpace: null,
      gapId: gap.id,
    });
  }

  const filtered = filterItems(items, target, options);
  filtered.sort(compareItems(sort));

  const downstreamCount = filtered.filter((item) => item.direction === 'downstream').length;
  const upstreamCount = filtered.length - downstreamCount;
  const exactFieldMatchCount = countExactFieldMatches(filtered);
  // "Reached" excludes the target seed and any seed a data-space filter
  // removed from the graph entirely.
  let visitedNodeCount = 0;
  for (const nodeId of visited.keys()) {
    if (nodeId !== target.nodeId && nodeById.has(nodeId)) visitedNodeCount += 1;
  }
  const summary = summarizeItems(filtered, items, visitedNodeCount, exactFieldMatchCount);
  // Explicitly listing every value is semantically "no filter"; echoed
  // filter lists are deduped into canonical order.
  const normalizedConfidences = options.confidences
    ? ALL_CONFIDENCE_VALUES.filter((confidence) => options.confidences!.includes(confidence))
    : null;
  const normalizedGroups = options.groups
    ? (Object.keys(GROUP_ORDER) as ImpactGroup[]).filter((group) => options.groups!.includes(group))
    : null;
  const filters: ImpactFilters = {
    confidences: normalizedConfidences && normalizedConfidences.length < ALL_CONFIDENCE_VALUES.length
      ? normalizedConfidences
      : null,
    groups: normalizedGroups && normalizedGroups.length < Object.keys(GROUP_ORDER).length
      ? normalizedGroups
      : null,
    exactFieldOnly: target.kind === 'field' && Boolean(options.exactFieldOnly),
    query: options.query?.trim() ?? '',
    dataSpace: options.dataSpace ?? null,
  };
  return {
    target,
    direction,
    depth,
    maxHops,
    sort,
    items: filtered,
    directCount: filtered.filter((item) => item.hop === 1).length,
    totalCount: filtered.length,
    downstreamCount,
    upstreamCount,
    exactFieldMatchCount,
    summary,
    filters,
    snapshotComplete: impactSnapshotComplete(inventory),
    gaps,
    graph,
  };
}

export const IMPACT_MAX_HOPS_LIMIT = 50;

/**
 * Effective hop cap. `Infinity` is the explicit unbounded sentinel (as is
 * null/undefined); every other finite value is floored and clamped to
 * 1..50. `NaN` is treated as the safest bound, 1, never as unbounded.
 */
function resolveMaxHops(depth: ImpactDepth, requested: number | null | undefined): number | null {
  if (depth === 'direct') return 1;
  if (requested === null || requested === undefined || requested === Infinity) return null;
  if (Number.isNaN(requested) || requested === -Infinity) return 1;
  return Math.min(IMPACT_MAX_HOPS_LIMIT, Math.max(1, Math.floor(requested)));
}

function isExactStep(step: ImpactEvidenceStep): boolean {
  return step.kind === 'field-mapping' || step.kind === 'join-hint';
}

/**
 * Items are filtered after traversal: confidence/group/query filters narrow
 * what is reviewed without severing paths, while the hop cap above bounds
 * the walk itself. `exactFieldOnly` only applies to field targets.
 */
function filterItems(
  items: ImpactItem[],
  target: ImpactTarget,
  options: ImpactAnalysisOptions,
): ImpactItem[] {
  const query = options.query?.trim().toLowerCase() ?? '';
  return items.filter((item) => {
    if (options.confidences && !options.confidences.includes(item.confidence)) return false;
    if (options.groups && !options.groups.includes(item.group)) return false;
    // Only direct items whose final step is the exact link count here;
    // items further downstream still carry that step in their chain but are
    // reached through object-level lineage beyond it.
    if (options.exactFieldOnly && target.kind === 'field') {
      const lastStep = item.steps[item.steps.length - 1];
      if (!lastStep || !isExactStep(lastStep)) return false;
    }
    if (query) {
      // `why` is deliberately excluded: it always begins with the target
      // anchor, so searching the anchor would match every walked item.
      const haystack = [
        item.label,
        item.subtitle,
        item.dataSpace ?? '',
        ...item.steps.map((step) => `${step.label} ${step.detail}`),
      ].join('\n').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

/**
 * Distinct edges carrying an exact field link anywhere in the chains of the
 * kept items. This is a deliberate, documented definition: it counts exact
 * edges represented in the reviewed paths, which can differ from the
 * direct-only `exactFieldOnly` filter (whose items end in an exact step).
 */
function countExactFieldMatches(items: ImpactItem[]): number {
  const edgeIds = new Set<string>();
  for (const item of items) {
    for (const step of item.steps) {
      if (isExactStep(step)) edgeIds.add(step.edgeId);
    }
  }
  return edgeIds.size;
}

function countItems(items: ImpactItem[]): {
  byGroup: Record<ImpactGroup, number>;
  byConfidence: Record<LineageConfidence, number>;
} {
  const byGroup: Record<ImpactGroup, number> = {
    mappings: 0, transforms: 0, streams: 0, objects: 0, relationships: 0,
    insights: 0, audiences: 0, profiles: 0, actions: 0, gaps: 0,
  };
  const byConfidence: Record<LineageConfidence, number> = { source: 0, derived: 0, missing: 0 };
  for (const item of items) {
    byGroup[item.group] += 1;
    byConfidence[item.confidence] += 1;
  }
  return { byGroup, byConfidence };
}

function summarizeItems(
  items: ImpactItem[],
  scopeItems: ImpactItem[],
  visitedNodeCount: number,
  exactFieldMatchCount: number,
): ImpactSummary {
  const { byGroup, byConfidence } = countItems(items);
  let directDownstreamCount = 0;
  let directUpstreamCount = 0;
  let maxHop = 0;
  for (const item of items) {
    if (item.hop === 1 && item.direction === 'downstream') directDownstreamCount += 1;
    if (item.hop === 1 && item.direction === 'upstream') directUpstreamCount += 1;
    if (item.hop > maxHop) maxHop = item.hop;
  }
  return {
    byGroup,
    byConfidence,
    scope: countItems(scopeItems),
    directDownstreamCount,
    directUpstreamCount,
    exactFieldMatchCount,
    gapCount: byGroup.gaps,
    maxHop,
    visitedNodeCount,
  };
}

const GROUP_ORDER: Record<ImpactGroup, number> = {
  mappings: 0,
  transforms: 1,
  streams: 2,
  objects: 3,
  relationships: 4,
  insights: 5,
  audiences: 6,
  profiles: 7,
  actions: 8,
  gaps: 9,
};

const CONFIDENCE_ORDER: Record<LineageConfidence, number> = { source: 0, derived: 1, missing: 2 };

function compareItems(sort: ImpactSort): (left: ImpactItem, right: ImpactItem) => number {
  const byGroup = (left: ImpactItem, right: ImpactItem) =>
    GROUP_ORDER[left.group] - GROUP_ORDER[right.group]
    || left.hop - right.hop
    || left.label.localeCompare(right.label)
    || left.direction.localeCompare(right.direction);
  switch (sort) {
    case 'hop':
      return (left, right) =>
        left.hop - right.hop
        || GROUP_ORDER[left.group] - GROUP_ORDER[right.group]
        || left.label.localeCompare(right.label);
    case 'label':
      return (left, right) =>
        left.label.localeCompare(right.label)
        || left.hop - right.hop
        || GROUP_ORDER[left.group] - GROUP_ORDER[right.group];
    case 'confidence':
      return (left, right) =>
        CONFIDENCE_ORDER[left.confidence] - CONFIDENCE_ORDER[right.confidence]
        || byGroup(left, right);
    case 'group':
      return byGroup;
  }
}

/** A compact, shareable summary of why an item appeared. */
export function impactEvidenceText(item: ImpactItem): string {
  return item.steps.map((step) => step.label).join(' · ') || item.why;
}

/**
 * Families whose rows feed the impact walk, in inventory-path order. The
 * audiences/profile/action families are included because downstream items
 * from them are part of the result; `data-spaces` is excluded because no
 * edge or item is derived from its rows.
 */
export const IMPACT_REQUIRED_FAMILIES: readonly ResourceFamily[] = [
  'data-streams', 'dlos', 'mappings', 'dmos', 'data-transforms',
  'identity-resolutions', 'data-graphs', 'data-actions', 'data-action-targets',
  'calculated-insights', 'segments', 'activations', 'activation-targets',
];

/**
 * Required families that are failed, partial, or still in flight. A family
 * with no capability row, or one that simply has not started, is not listed:
 * a settled snapshot whose optional families were never started (for
 * example disabled in Settings) is complete for the families in play,
 * while a failed or in-flight required family is not.
 */
export function impactIncompleteFamilies(inventory: InventorySnapshot): ResourceFamily[] {
  const incomplete = new Set<ResourceFamily>();
  for (const family of IMPACT_REQUIRED_FAMILIES) {
    const capability = inventory.capabilities.find((entry) => entry.family === family);
    if (capability && capability.status !== 'available' && capability.status !== 'not-started') {
      incomplete.add(family);
    }
  }
  for (const familyProgress of inventory.progress?.families ?? []) {
    if (familyProgress.hasMore && (IMPACT_REQUIRED_FAMILIES as readonly string[]).includes(familyProgress.family)) {
      incomplete.add(familyProgress.family);
    }
  }
  return IMPACT_REQUIRED_FAMILIES.filter((family) => incomplete.has(family));
}

/**
 * Whether the snapshot has enough family data to trust an impact result.
 * Family-level `hasMore` only blocks completeness for required families
 * (consistent with `impactIncompleteFamilies`); an in-flight overall
 * refresh blocks it regardless, because any family may still deliver rows.
 */
export function impactSnapshotComplete(inventory: InventorySnapshot): boolean {
  if (inventory.progress?.state === 'running') return false;
  return impactIncompleteFamilies(inventory).length === 0;
}

/**
 * Whether loading has settled enough to act on absence — for example to
 * drop a stale deep-linked target. Unlike completeness, a required family
 * that failed permanently still counts as settled: the snapshot will not
 * change until the next refresh, so waiting for it would keep stale links
 * alive forever.
 */
export function impactSnapshotSettled(inventory: InventorySnapshot): boolean {
  if (inventory.progress?.state === 'running') return false;
  return !inventory.progress?.families.some((family) =>
    family.hasMore && (IMPACT_REQUIRED_FAMILIES as readonly string[]).includes(family.family));
}

function cardinalityText(item: ImpactItem): string {
  if (!item.cardinality) return '';
  return item.cardinality.canonical ?? cardinalityLabel(item.cardinality);
}

function depthText(analysis: ImpactAnalysis): string {
  if (analysis.depth === 'direct') return '1 hop (direct)';
  return analysis.maxHops === null
    ? 'All paths (unbounded)'
    : `All paths (up to ${analysis.maxHops} hop${analysis.maxHops === 1 ? '' : 's'})`;
}

function directionText(analysis: ImpactAnalysis): string {
  if (analysis.direction === 'downstream') return 'Downstream';
  if (analysis.direction === 'upstream') return 'Upstream';
  return 'Both directions';
}

function groupedItems(analysis: ImpactAnalysis): { group: ImpactGroup; items: ImpactItem[] }[] {
  return (Object.keys(GROUP_ORDER) as ImpactGroup[])
    .map((group) => ({ group, items: analysis.items.filter((item) => item.group === group) }))
    .filter((entry) => entry.items.length > 0);
}

/** One-line rendering for plain-text exports: control characters become spaces. */
function singleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

/** Human-readable effective filters, for export/report headers. */
export function describeImpactFilters(analysis: ImpactAnalysis): string {
  const parts: string[] = [];
  if (analysis.filters.confidences) {
    parts.push(`grounding: ${analysis.filters.confidences.map((confidence) => CONFIDENCE_LABELS[confidence]).join(', ') || '(none)'}`);
  }
  if (analysis.filters.groups) {
    parts.push(`groups: ${analysis.filters.groups.map((group) => GROUP_LABELS[group]).join(', ') || '(none)'}`);
  }
  if (analysis.filters.exactFieldOnly) parts.push('exact field links only');
  if (analysis.filters.query) parts.push(`search: "${analysis.filters.query}"`);
  if (analysis.filters.dataSpace) parts.push(`data space: ${analysis.filters.dataSpace}`);
  return parts.length > 0 ? parts.join('; ') : 'none';
}

/**
 * Empty-result wording that never claims "no dependencies" when the
 * traversal reached nodes but filters excluded every item.
 */
function emptyResultText(analysis: ImpactAnalysis): string {
  if (analysis.items.length === 0 && analysis.summary.visitedNodeCount > 0) {
    return `The traversal reached ${analysis.summary.visitedNodeCount} node${analysis.summary.visitedNodeCount === 1 ? '' : 's'} beyond the target, but the active filters (${describeImpactFilters(analysis)}) exclude every item. Clear the filters to review them.`;
  }
  return 'No grounded dependencies were found in the current snapshot for this selection and scope.';
}

/** Checklist lines a reviewer should clear before shipping the change. */
export function impactReviewChecklist(analysis: ImpactAnalysis): string[] {
  const lines: string[] = [];
  const exactItems = analysis.items.filter((item) => item.steps.some((step) => isExactStep(step)));
  const seenExactEdges = new Set<string>();
  for (const item of exactItems) {
    const firstExact = item.steps.find((step) => isExactStep(step));
    if (!firstExact || seenExactEdges.has(firstExact.edgeId)) continue;
    seenExactEdges.add(firstExact.edgeId);
    lines.push(`Update the exact field link: ${firstExact.label}.`);
  }
  if (analysis.summary.directDownstreamCount > 0) {
    lines.push(`Review ${analysis.summary.directDownstreamCount} direct downstream item${analysis.summary.directDownstreamCount === 1 ? '' : 's'} before changing ${analysis.target.anchorLabel}.`);
  }
  if (analysis.summary.directUpstreamCount > 0) {
    lines.push(`Check ${analysis.summary.directUpstreamCount} direct upstream item${analysis.summary.directUpstreamCount === 1 ? '' : 's'} that feed this target.`);
  }
  // One relationship edge can appear as both a downstream and an upstream
  // item; count distinct edges so the checklist does not double-report it.
  const inferredEdges = new Set(
    analysis.items
      .filter((item) => item.confidence === 'derived' && item.certainty !== null && item.certainty !== 'confirmed')
      .map((item) => item.id),
  );
  if (inferredEdges.size > 0) {
    lines.push(`Verify ${inferredEdges.size} inferred or derived link${inferredEdges.size === 1 ? '' : 's'} — these are not source-confirmed.`);
  }
  const objectLevel = analysis.items.filter((item) =>
    item.steps.length > 0 && item.steps.every((step) => step.objectLevelOnly));
  if (objectLevel.length > 0) {
    lines.push(`${objectLevel.length} item${objectLevel.length === 1 ? '' : 's'} reached only through object-level lineage, so field continuity is not recorded for them.`);
  }
  const gaps = analysis.items.filter((item) => item.group === 'gaps');
  if (gaps.length > 0) {
    lines.push(`Resolve or accept ${gaps.length} missing-reference gap${gaps.length === 1 ? '' : 's'} in this snapshot.`);
  }
  if (!analysis.snapshotComplete) {
    lines.push('Treat this result as partial: one or more metadata families are unavailable or still loading.');
  }
  if (lines.length === 0) {
    if (analysis.items.length > 0) {
      lines.push(`Review the ${analysis.items.length} item${analysis.items.length === 1 ? '' : 's'} below before changing ${analysis.target.anchorLabel}.`);
    } else {
      lines.push(emptyResultText(analysis));
    }
  }
  return lines;
}

function itemLine(item: ImpactItem): string {
  const hopText = item.hop === 0 ? 'at target' : item.hop === 1 ? '1 hop' : `${item.hop} hops`;
  const parts = [
    `- [${item.direction} · ${hopText} · ${CONFIDENCE_LABELS[item.confidence]}] ${singleLine(item.label)}`,
    item.subtitle ? `— ${singleLine(item.subtitle)}` : '',
    item.cardinality ? `· Cardinality: ${singleLine(cardinalityText(item))}` : '',
  ].filter(Boolean).join(' ');
  const evidence = impactEvidenceText(item);
  return evidence && evidence !== item.why ? `${parts}\n  Evidence: ${singleLine(evidence)}` : parts;
}

/** Plain-text impact report suitable for a change ticket or PR description. */
export function exportImpactText(analysis: ImpactAnalysis): string {
  const lines = [
    `Change impact: ${singleLine(analysis.target.label)} (${singleLine(analysis.target.anchorLabel)})`,
    `Org: ${singleLine(analysis.graph.org.alias)} · Snapshot: ${singleLine(analysis.graph.org.generatedAt)}`,
    `Direction: ${directionText(analysis)} · Depth: ${depthText(analysis)} · Sort: ${analysis.sort}`,
    `Filters: ${singleLine(describeImpactFilters(analysis))}`,
    `Snapshot complete: ${analysis.snapshotComplete ? 'yes' : 'no — treat as partial'}`,
    `Reviewed: ${analysis.totalCount} items (${analysis.directCount} direct, ${analysis.downstreamCount} downstream, ${analysis.upstreamCount} upstream, ${analysis.exactFieldMatchCount} exact field links, ${analysis.summary.gapCount} gaps)`,
    '',
    'Review checklist:',
    ...impactReviewChecklist(analysis).map((line) => `- ${singleLine(line)}`),
    '',
    'By group:',
    ...(Object.entries(analysis.summary.byGroup)
      .filter(([, count]) => count > 0)
      .map(([group, count]) => `- ${GROUP_LABELS[group as ImpactGroup]}: ${count}`)),
  ];
  const groups = groupedItems(analysis);
  if (groups.length === 0) {
    lines.push('', singleLine(emptyResultText(analysis)));
  } else {
    for (const { group, items } of groups) {
      lines.push('', `${GROUP_LABELS[group]} (${items.length}):`, ...items.map((item) => itemLine(item)));
    }
  }
  lines.push(
    '',
    'Computed from the current inventory snapshot. Metadata can reveal internal architecture. Review before sharing.',
    '',
  );
  return lines.join('\n');
}

/** Review-friendly Markdown impact report. */
export function exportImpactMarkdown(analysis: ImpactAnalysis): string {
  const lines = [
    `# Change impact — ${mdCell(analysis.target.label)}`,
    '',
    `> Target ${mdCell(analysis.target.anchorLabel)} · ${directionText(analysis)} · ${depthText(analysis)}`,
    `> Filters: ${mdCell(describeImpactFilters(analysis))}`,
    `> Org ${mdCell(analysis.graph.org.alias)} · Snapshot ${mdCell(analysis.graph.org.generatedAt)} · Snapshot complete: ${analysis.snapshotComplete ? 'yes' : 'no'}`,
    '',
  ];
  if (!analysis.snapshotComplete) {
    lines.push(
      '> Partial snapshot: one or more metadata families this analysis depends on are unavailable or incomplete. Review the gaps before treating this report as exhaustive.',
      '',
    );
  }
  lines.push(
    '## Summary',
    '',
    mdTable(
      ['Metric', 'Count'],
      [
        ['Items to review', analysis.totalCount],
        ['Direct (1 hop)', analysis.directCount],
        ['Downstream', analysis.downstreamCount],
        ['Upstream', analysis.upstreamCount],
        ['Exact field links', analysis.exactFieldMatchCount],
        ['Integrity gaps', analysis.summary.gapCount],
        ['Named in metadata', analysis.summary.byConfidence.source],
        ['Derived by DCAT', analysis.summary.byConfidence.derived],
        ['Missing reference', analysis.summary.byConfidence.missing],
        ['Longest path (hops)', analysis.summary.maxHop],
      ],
    ),
    '',
    '## Review checklist',
    '',
    ...impactReviewChecklist(analysis).map((line) => `- ${mdCell(line)}`),
    '',
  );
  const groups = groupedItems(analysis);
  if (groups.length === 0) {
    lines.push('## Items', '', mdCell(emptyResultText(analysis)), '');
  } else {
    for (const { group, items } of groups) {
      lines.push(
        `## ${GROUP_LABELS[group]}`,
        '',
        mdTable(
          ['Item', 'Detail', 'Direction', 'Hops', 'Confidence', 'Cardinality', 'Evidence'],
          items.map((item) => [
            item.label,
            item.subtitle,
            item.direction === 'downstream' ? 'Downstream' : 'Upstream',
            item.hop === 0 ? 'At target' : item.hop,
            CONFIDENCE_LABELS[item.confidence],
            item.cardinality ? cardinalityText(item) : null,
            impactEvidenceText(item),
          ]),
        ),
        '',
      );
    }
  }
  lines.push('---', '', 'Metadata can reveal internal architecture. Review before sharing.', '');
  return lines.join('\n');
}

/** Machine-readable impact report (CSV-safe via the shared table exporter). */
export function exportImpactCsv(analysis: ImpactAnalysis): string {
  return exportCsvTable(
    ['Group', 'Label', 'Detail', 'Kind', 'Direction', 'Hop', 'Confidence', 'Certainty', 'Cardinality', 'Data space', 'Explorer', 'Evidence'],
    analysis.items.map((item) => [
      GROUP_LABELS[item.group],
      item.label,
      item.subtitle,
      item.kind,
      item.direction,
      item.hop,
      CONFIDENCE_LABELS[item.confidence],
      item.certainty ?? '',
      item.cardinality ? cardinalityText(item) : '',
      item.dataSpace ?? '',
      item.explorer,
      impactEvidenceText(item),
    ]),
  );
}

/** Machine-readable impact report (JSON). */
export function exportImpactJson(analysis: ImpactAnalysis): string {
  return `${JSON.stringify({
    target: analysis.target,
    direction: analysis.direction,
    depth: analysis.depth,
    maxHops: analysis.maxHops,
    sort: analysis.sort,
    snapshotComplete: analysis.snapshotComplete,
    filters: analysis.filters,
    summary: analysis.summary,
    counts: {
      total: analysis.totalCount,
      direct: analysis.directCount,
      downstream: analysis.downstreamCount,
      upstream: analysis.upstreamCount,
      exactFieldLinks: analysis.exactFieldMatchCount,
    },
    checklist: impactReviewChecklist(analysis),
    items: analysis.items,
  }, null, 2)}\n`;
}
