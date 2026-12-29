import type {
  Activation,
  ActivationTarget,
  CalculatedInsight,
  DataAction,
  DataActionTarget,
  DataGraph,
  DataLakeObject,
  DataModelObject,
  DataStream,
  DataTransform,
  IdentityResolution,
  InventorySnapshot,
  NormalizedCardinality,
  ResourceProvenance,
  Segment,
} from '@dcat/core';
import { cardinalityLabel, normalizeCardinality } from '@dcat/core';
import type { ErdPalette } from './erd.ts';

/**
 * The lineage model is deliberately framework-agnostic and shared by the React
 * Flow canvas and the exporters. Every link comes from a reference that exists
 * in the current snapshot; only DCAT's own discovery step may mark a link as
 * derived, and missing references stay visible as gaps.
 */

export type LineageNodeKind =
  | 'connector' | 'stream' | 'dlo' | 'transform' | 'identity' | 'dmo' | 'graph'
  | 'dataaction' | 'actiontarget' | 'insight' | 'segment' | 'activation' | 'target' | 'external';
export type LineageEdgeKind =
  | 'ingestion' | 'mapping' | 'transform-input' | 'transform-output' | 'relationship' | 'insight-input'
  | 'segment-source' | 'activation-segment' | 'activation-target'
  | 'identity-input' | 'identity-output' | 'graph-input'
  | 'action-source' | 'action-graph' | 'action-target';
export type LineageConfidence = 'source' | 'derived' | 'missing';
export type LineageTraceMode = 'off' | 'both' | 'upstream' | 'downstream';
export type LineageLayoutDirection = 'LR' | 'TB';

export interface LineageEntity {
  kind: LineageNodeKind;
  value:
    | DataStream | DataLakeObject | DataTransform | DataModelObject | CalculatedInsight
    | Segment | Activation | ActivationTarget | IdentityResolution | DataGraph | DataAction | DataActionTarget
    | { name: string };
}

export interface LineageNode {
  id: string;
  kind: LineageNodeKind;
  apiName: string;
  label: string;
  subtitle: string;
  dataSpace: string | null;
  status: string | null;
  provenance: ResourceProvenance | null;
  unresolved: boolean;
  expectedKind: 'dlo' | 'dmo' | null;
  degree: number;
  entity: LineageEntity | null;
}

export interface LineageFieldLink {
  sourceField: string;
  targetField: string;
  transformation: string | null;
}

export interface LineageEdge {
  id: string;
  kind: LineageEdgeKind;
  source: string;
  target: string;
  label: string;
  detail: string;
  confidence: LineageConfidence;
  relationshipCertainty: 'confirmed' | 'inferred' | 'unknown' | null;
  /** Source status for relationship edges; never inferred by DCAT. */
  relationshipStatus?: string | null;
  /** Structured cardinality; set only on relationship edges (null elsewhere). */
  cardinality?: NormalizedCardinality | null;
  fieldLinks: LineageFieldLink[];
  provenance: ResourceProvenance | null;
}

export interface LineageGap {
  id: string;
  kind: 'missing-reference' | 'missing-target' | 'orphan';
  severity: 'warning' | 'info';
  label: string;
  detail: string;
  focusNodeId: string | null;
}

export interface LineageGraph {
  org: {
    alias: string;
    mode: 'demo' | 'live';
    generatedAt: string;
    apiVersion: string | null;
  };
  nodes: LineageNode[];
  edges: LineageEdge[];
  gaps: LineageGap[];
  dataSpaces: string[];
}

export const LINEAGE_STAGES: { kind: LineageNodeKind; label: string }[] = [
  { kind: 'connector', label: 'Source systems' },
  { kind: 'stream', label: 'Data Streams' },
  { kind: 'dlo', label: 'Data Lake Objects' },
  { kind: 'transform', label: 'Data Transforms' },
  { kind: 'identity', label: 'Identity Resolution' },
  { kind: 'dmo', label: 'Data Model Objects' },
  { kind: 'graph', label: 'Data Graphs' },
  { kind: 'dataaction', label: 'Data Actions' },
  { kind: 'actiontarget', label: 'Data Action Targets' },
  { kind: 'insight', label: 'Calculated Insights' },
  { kind: 'segment', label: 'Segments' },
  { kind: 'activation', label: 'Activations' },
  { kind: 'target', label: 'Activation Targets' },
  { kind: 'external', label: 'Missing references' },
];

export const ALL_LINEAGE_NODE_KINDS: LineageNodeKind[] = LINEAGE_STAGES.map((stage) => stage.kind);
export const ALL_LINEAGE_CONFIDENCES: LineageConfidence[] = ['source', 'derived', 'missing'];

export interface LineagePalette extends ErdPalette {
  danger: string;
}

function text(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function key(value: string): string {
  return value.trim().toLowerCase();
}

function nodeId(kind: LineageNodeKind, apiName: string): string {
  return `${kind}:${apiName}`;
}

function byLabel(a: { label?: string | null; apiName: string }, b: { label?: string | null; apiName: string }): number {
  return text(a.label, a.apiName).localeCompare(text(b.label, b.apiName)) || a.apiName.localeCompare(b.apiName);
}

interface ObjectIndex {
  dlos: Map<string, DataLakeObject>;
  dmos: Map<string, DataModelObject>;
}

function buildObjectIndex(inventory: InventorySnapshot): ObjectIndex {
  const dlos = new Map<string, DataLakeObject>();
  const dmos = new Map<string, DataModelObject>();
  for (const dlo of inventory.dlos) dlos.set(key(dlo.apiName), dlo);
  for (const dmo of inventory.dmos) dmos.set(key(dmo.apiName), dmo);
  return { dlos, dmos };
}

function resolveObject(index: ObjectIndex, name: string | null | undefined):
  { kind: 'dlo' | 'dmo'; value: DataLakeObject | DataModelObject } | null {
  const apiName = text(name, '');
  if (!apiName) return null;
  const dlo = index.dlos.get(key(apiName));
  if (dlo) return { kind: 'dlo', value: dlo };
  const dmo = index.dmos.get(key(apiName));
  if (dmo) return { kind: 'dmo', value: dmo };
  return null;
}

function streamDataSpace(index: ObjectIndex, stream: DataStream): string | null {
  const direct = stream.dataSpace?.trim();
  if (direct) return direct;
  if (!stream.targetDlo) return null;
  // Resolve through the index built for this snapshot instead of scanning
  // every DLO per stream (quadratic on large orgs).
  const target = index.dlos.get(key(stream.targetDlo));
  return target?.dataSpace?.trim() || null;
}

/** Keeps one very wide transform from bloating every lineage export. */
const MAX_TRANSFORM_EDGE_LINKS = 500;

function baseEdge(edge: Omit<LineageEdge, 'fieldLinks' | 'relationshipCertainty' | 'cardinality'>): LineageEdge {
  return { ...edge, fieldLinks: [], relationshipCertainty: null, cardinality: null };
}

/** Derives one grounded flow graph from the metadata families in a snapshot. */
export function buildLineageGraph(inventory: InventorySnapshot): LineageGraph {
  const index = buildObjectIndex(inventory);
  const nodes: LineageNode[] = [];
  const edges: LineageEdge[] = [];
  const gaps: LineageGap[] = [];
  const edgeIds = new Set<string>();
  const externals = new Map<string, LineageNode>();

  const addEdge = (edge: LineageEdge) => {
    if (edgeIds.has(edge.id)) return;
    edgeIds.add(edge.id);
    edges.push(edge);
  };

  const ensureExternal = (
    name: string,
    expectedKind: 'dlo' | 'dmo' | null,
    provenance: ResourceProvenance | null,
  ): LineageNode => {
    const externalKey = `${expectedKind ?? 'object'}:${key(name)}`;
    const existing = externals.get(externalKey);
    if (existing) return existing;
    const node: LineageNode = {
      id: nodeId('external', `${expectedKind ?? 'object'}:${name}`),
      kind: 'external',
      apiName: name,
      label: name,
      subtitle: `Referenced ${expectedKind ? expectedKind.toUpperCase() : 'object'} not in this snapshot`,
      dataSpace: null,
      status: null,
      provenance,
      unresolved: true,
      expectedKind,
      degree: 0,
      entity: { kind: 'external', value: { name } },
    };
    externals.set(externalKey, node);
    nodes.push(node);
    return node;
  };

  const connectorNames = new Set<string>();
  for (const stream of inventory.dataStreams) {
    const connector = text(stream.sourceConnector, '');
    if (connector) connectorNames.add(connector);
  }
  for (const name of [...connectorNames].sort((left, right) => left.localeCompare(right))) {
    nodes.push({
      id: nodeId('connector', name),
      kind: 'connector',
      apiName: name,
      label: name,
      subtitle: 'Source system named by stream metadata',
      dataSpace: null,
      status: null,
      provenance: null,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'connector', value: { name } },
    });
  }

  const streamNameOccurrences = new Map<string, number>();
  for (const stream of [...inventory.dataStreams].sort(byLabel)) {
    const id = nodeId('stream', stream.apiName);
    // Duplicate stream names merge into one step below, but each stream's
    // connector edge must survive: only the first occurrence keeps the plain
    // edge id, later ones carry their connector so addEdge cannot drop them.
    const occurrence = streamNameOccurrences.get(key(stream.apiName)) ?? 0;
    streamNameOccurrences.set(key(stream.apiName), occurrence + 1);
    nodes.push({
      id,
      kind: 'stream',
      apiName: stream.apiName,
      label: text(stream.label, stream.apiName),
      subtitle: text(stream.sourceConnector, 'Ingestion stream'),
      dataSpace: streamDataSpace(index, stream),
      status: stream.status?.trim() ?? null,
      provenance: stream.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'stream', value: stream },
    });

    const connector = text(stream.sourceConnector, '');
    if (connector) {
      addEdge(baseEdge({
        id: occurrence === 0
          ? `ingest:${stream.apiName}:source`
          : `ingest:${stream.apiName}:source:${connector}`,
        kind: 'ingestion',
        source: nodeId('connector', connector),
        target: id,
        label: 'source system',
        detail: `Stream metadata names ${connector} as the source connector.`,
        confidence: 'source',
        provenance: stream.provenance,
      }));
    }

    const targetName = text(stream.targetDlo, '');
    if (!targetName) {
      gaps.push({
        id: `gap:stream-target:${stream.apiName}`,
        kind: 'missing-target',
        severity: 'warning',
        label: `${text(stream.label, stream.apiName)} has no target object`,
        detail: 'The stream metadata does not name a target DLO, so no downstream path can be shown.',
        focusNodeId: id,
      });
      continue;
    }
    const target = resolveObject(index, targetName);
    const targetNode = target
      ? nodeId(target.kind, target.value.apiName)
      : ensureExternal(targetName, 'dlo', stream.provenance).id;
    addEdge(baseEdge({
      id: `ingest:${stream.apiName}:${targetName}`,
      kind: 'ingestion',
      source: id,
      target: targetNode,
      label: 'ingests',
      detail: target
        ? `Stream target ${targetName} is present in the snapshot${stream.refreshMetadata ? ` · cadence ${stream.refreshMetadata}` : ''}.`
        : `Stream names target ${targetName}, but that object is not in the snapshot.`,
      confidence: target ? 'source' : 'missing',
      provenance: stream.provenance,
    }));
  }

  for (const dlo of [...inventory.dlos].sort(byLabel)) {
    nodes.push({
      id: nodeId('dlo', dlo.apiName),
      kind: 'dlo',
      apiName: dlo.apiName,
      label: text(dlo.label, dlo.apiName),
      subtitle: text(dlo.category, 'Data Lake Object'),
      dataSpace: dlo.dataSpace?.trim() || null,
      status: null,
      provenance: dlo.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'dlo', value: dlo },
    });
  }

  for (const transform of [...inventory.dataTransforms].sort(byLabel)) {
    const id = nodeId('transform', transform.apiName);
    nodes.push({
      id,
      kind: 'transform',
      apiName: transform.apiName,
      label: text(transform.label, transform.apiName),
      subtitle: text(transform.type, text(transform.status, 'Data Transform')),
      dataSpace: transform.dataSpace?.trim() || null,
      status: transform.status?.trim() ?? null,
      provenance: transform.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'transform', value: transform },
    });

    const fieldFlow = transform.fieldFlow ?? [];

    for (const input of transform.inputs ?? []) {
      const name = text(input, '');
      if (!name) continue;
      const resolved = resolveObject(index, name);
      const inputName = resolved ? resolved.value.apiName : name;
      const inputLinks: LineageFieldLink[] = fieldFlow
        .filter((flow) => key(flow.fromObject) === key(inputName))
        .slice(0, MAX_TRANSFORM_EDGE_LINKS)
        .map((flow) => ({
          sourceField: flow.fromField,
          targetField: `${flow.toObject}.${flow.toField}`,
          transformation: flow.via,
        }));
      const inputNode = resolved
        ? nodeId(resolved.kind, resolved.value.apiName)
        : ensureExternal(name, null, transform.provenance).id;
      addEdge({ ...baseEdge({
        // Canonical resolved name in the id: the same input listed under
        // different casings resolves to one node and must stay one edge.
        id: `transform-input:${transform.apiName}:${resolved ? resolved.value.apiName : name}`,
        kind: 'transform-input',
        source: inputNode,
        target: id,
        label: 'input',
        detail: resolved
          ? `Transform metadata names ${name} as an input, and the object is present in the snapshot.`
          : `Transform names input ${name}, but that object is not in the snapshot.`,
        confidence: resolved ? 'source' : 'missing',
        provenance: transform.provenance,
      }), fieldLinks: inputLinks });
    }

    for (const output of transform.outputs ?? []) {
      const name = text(output, '');
      if (!name) continue;
      const resolved = resolveObject(index, name);
      const outputName = resolved ? resolved.value.apiName : name;
      const outputLinks: LineageFieldLink[] = fieldFlow
        .filter((flow) => key(flow.toObject) === key(outputName))
        .slice(0, MAX_TRANSFORM_EDGE_LINKS)
        .map((flow) => ({
          sourceField: `${flow.fromObject}.${flow.fromField}`,
          targetField: flow.toField,
          transformation: flow.via,
        }));
      const outputNode = resolved
        ? nodeId(resolved.kind, resolved.value.apiName)
        : ensureExternal(name, null, transform.provenance).id;
      addEdge({ ...baseEdge({
        id: `transform-output:${transform.apiName}:${resolved ? resolved.value.apiName : name}`,
        kind: 'transform-output',
        source: id,
        target: outputNode,
        label: 'output',
        detail: resolved
          ? `Transform metadata names ${name} as an output, and the object is present in the snapshot.`
          : `Transform names output ${name}, but that object is not in the snapshot.`,
        confidence: resolved ? 'source' : 'missing',
        provenance: transform.provenance,
      }), fieldLinks: outputLinks });
    }
  }

  const mappingIdOccurrences = new Map<string, number>();
  for (const mapping of [...inventory.mappings].sort((left, right) =>
    text(left.apiName, left.sourceObject).localeCompare(text(right.apiName, right.sourceObject)))) {
    // Unnamed mappings synthesize their id from the endpoints, so a second
    // unnamed mapping for the same pair would collide and be dropped by
    // addEdge. Carry an occurrence suffix like duplicate stream edges do.
    const synthesizedId = `mapping:${text(mapping.apiName, `${mapping.sourceObject}:${mapping.targetObject}`)}`;
    const occurrence = mappingIdOccurrences.get(synthesizedId) ?? 0;
    mappingIdOccurrences.set(synthesizedId, occurrence + 1);
    const mappingEdgeId = occurrence === 0 ? synthesizedId : `${synthesizedId}:${occurrence + 1}`;
    const source = resolveObject(index, mapping.sourceObject);
    const target = resolveObject(index, mapping.targetObject);
    const sourceNode = source
      ? nodeId(source.kind, source.value.apiName)
      : ensureExternal(mapping.sourceObject, 'dlo', mapping.provenance).id;
    const targetNode = target
      ? nodeId(target.kind, target.value.apiName)
      : ensureExternal(mapping.targetObject, 'dmo', mapping.provenance).id;
    const fieldLinks: LineageFieldLink[] = mapping.fieldMappings.map((field) => ({
      sourceField: field.sourceField,
      targetField: field.targetField,
      transformation: field.transformation?.trim() || null,
    }));
    const preview = fieldLinks.slice(0, 4)
      .map((field) => `${field.sourceField} → ${field.targetField}`)
      .join(', ');
    addEdge({
      ...baseEdge({
        id: mappingEdgeId,
        kind: 'mapping',
        source: sourceNode,
        target: targetNode,
        label: text(mapping.apiName, fieldLinks.length ? `${fieldLinks.length} fields` : 'mapping'),
        detail: fieldLinks.length
          ? `${fieldLinks.length} field mappings: ${preview}${fieldLinks.length > 4 ? '…' : ''}`
          : 'Mapping metadata has no field-level detail.',
        confidence: source && target ? 'source' : 'missing',
        provenance: mapping.provenance,
      }),
      fieldLinks,
    });
  }

  for (const dmo of [...inventory.dmos].sort(byLabel)) {
    nodes.push({
      id: nodeId('dmo', dmo.apiName),
      kind: 'dmo',
      apiName: dmo.apiName,
      label: text(dmo.label, dmo.apiName),
      subtitle: text(dmo.category, 'Data Model Object'),
      dataSpace: dmo.dataSpace?.trim() || null,
      status: null,
      provenance: dmo.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'dmo', value: dmo },
    });
  }

  for (const relationship of inventory.relationships) {
    const source = resolveObject(index, relationship.source);
    const target = resolveObject(index, relationship.target);
    const sourceNode = source
      ? nodeId(source.kind, source.value.apiName)
      : ensureExternal(relationship.source, 'dmo', relationship.provenance).id;
    const targetNode = target
      ? nodeId(target.kind, target.value.apiName)
      : ensureExternal(relationship.target, 'dmo', relationship.provenance).id;
    const cardinality = normalizeCardinality(relationship.cardinality);
    const cardinalityText = cardinality.canonical
      ? `Cardinality ${cardinality.canonical}`
      : cardinalityLabel(cardinality);
    addEdge({
      ...baseEdge({
        id: `relationship:${relationship.id}`,
        kind: 'relationship',
        source: sourceNode,
        target: targetNode,
        label: text(relationship.label, relationship.certainty),
        detail: relationship.certainty === 'confirmed'
          ? `Source-confirmed relationship${relationship.status ? ` · status ${relationship.status}` : ''} · ${cardinalityText}.`
          : `Relationship derived by DCAT (${relationship.certainty})${relationship.status ? ` · status ${relationship.status}` : ''} · ${cardinalityText}. Not a source fact.`,
        confidence: relationship.certainty === 'confirmed' ? 'source' : 'derived',
        provenance: relationship.provenance,
      }),
      cardinality,
      relationshipCertainty: relationship.certainty,
      relationshipStatus: relationship.status ?? null,
      fieldLinks: relationship.label && relationship.targetField
        ? [{
          sourceField: relationship.label,
          targetField: relationship.targetField,
          transformation: null,
        }]
        : [],
    });
  }

  for (const insight of [...inventory.calculatedInsights].sort(byLabel)) {
    const id = nodeId('insight', insight.apiName);
    nodes.push({
      id,
      kind: 'insight',
      apiName: insight.apiName,
      label: text(insight.label, insight.apiName),
      subtitle: text(insight.status, 'Calculated Insight'),
      dataSpace: insight.dataSpace?.trim() || null,
      status: insight.calculatedInsightStatus?.trim() ?? null,
      provenance: insight.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'insight', value: insight },
    });
    for (const sourceName of insight.sources) {
      const resolved = resolveObject(index, sourceName);
      const sourceNode = resolved
        ? nodeId(resolved.kind, resolved.value.apiName)
        : ensureExternal(sourceName, null, insight.provenance).id;
      addEdge(baseEdge({
        id: `insight-input:${insight.apiName}:${sourceName}`,
        kind: 'insight-input',
        source: sourceNode,
        target: id,
        label: 'input',
        detail: resolved
          ? `Calculated Insight metadata names ${sourceName} as a source, and the object is present in the snapshot.`
          : `Calculated Insight names source ${sourceName}, but that object is not in the snapshot.`,
        confidence: resolved ? 'source' : 'missing',
        provenance: insight.provenance,
      }));
    }
  }

  // --- Deferred families -------------------------------------------------
  // Every edge below comes from a name stored on the row itself. Unresolved
  // names become external nodes with expectedKind null (never inferred from
  // similar names), and generated id/values table names get no edge at all.

  const segmentsByKey = new Map<string, Segment>();
  for (const segment of inventory.segments ?? []) segmentsByKey.set(key(segment.apiName), segment);
  const activationTargetsById = new Map<string, ActivationTarget>();
  const activationTargetsByName = new Map<string, ActivationTarget>();
  for (const target of inventory.activationTargets ?? []) {
    if (target.id) activationTargetsById.set(key(target.id), target);
    if (target.name) activationTargetsByName.set(key(target.name), target);
  }
  const graphsByKey = new Map<string, DataGraph>();
  for (const graph of inventory.dataGraphs ?? []) graphsByKey.set(key(graph.developerName), graph);
  const insightsByKey = new Map<string, CalculatedInsight>();
  for (const insight of inventory.calculatedInsights ?? []) insightsByKey.set(key(insight.apiName), insight);
  const actionTargetsByKey = new Map<string, DataActionTarget>();
  for (const target of inventory.dataActionTargets ?? []) actionTargetsByKey.set(key(target.apiName), target);

  const activationIdentity = (activation: Activation): string =>
    text(activation.developerName, text(activation.id, text(activation.name, 'activation')));
  const identityKeyOf = (ruleset: IdentityResolution): string =>
    text(ruleset.rulesetId, text(ruleset.id, text(ruleset.label, 'identity-resolution')));

  const resolveTo = (
    name: string | null | undefined,
    provenance: ResourceProvenance | null,
  ): { id: string; resolved: boolean } => {
    const trimmed = text(name, '');
    if (!trimmed) return { id: '', resolved: false };
    const resolved = resolveObject(index, trimmed);
    return resolved
      ? { id: nodeId(resolved.kind, resolved.value.apiName), resolved: true }
      : { id: ensureExternal(trimmed, null, provenance).id, resolved: false };
  };

  for (const segment of [...(inventory.segments ?? [])].sort(byLabel)) {
    const id = nodeId('segment', segment.apiName);
    nodes.push({
      id,
      kind: 'segment',
      apiName: segment.apiName,
      label: text(segment.displayName, segment.apiName),
      subtitle: text(segment.segmentStatus, 'Segment'),
      dataSpace: segment.dataSpace?.trim() || null,
      status: segment.publishStatus?.trim() ?? null,
      provenance: segment.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'segment', value: segment },
    });
    const sourceName = text(segment.segmentOnApiName, '');
    if (sourceName) {
      const source = resolveTo(sourceName, segment.provenance);
      addEdge(baseEdge({
        id: `segment-source:${segment.apiName}:${sourceName}`,
        kind: 'segment-source',
        source: source.id,
        target: id,
        label: 'built on',
        detail: source.resolved
          ? `Segment metadata names ${sourceName} as the object it is built on, and the object is present in the snapshot.`
          : `Segment names ${sourceName} as its source object, but that object is not in the snapshot.`,
        confidence: source.resolved ? 'source' : 'missing',
        provenance: segment.provenance,
      }));
    }
  }

  for (const activation of [...(inventory.activations ?? [])].sort(
    (left, right) => activationIdentity(left).localeCompare(activationIdentity(right)),
  )) {
    const identity = activationIdentity(activation);
    const id = nodeId('activation', identity);
    nodes.push({
      id,
      kind: 'activation',
      apiName: identity,
      label: text(activation.name, identity),
      subtitle: text(activation.status, 'Activation'),
      dataSpace: activation.dataSpaceName?.trim() || null,
      status: activation.status?.trim() ?? null,
      provenance: activation.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'activation', value: activation },
    });

    const segmentName = text(activation.segmentApiName, '');
    if (segmentName) {
      const segment = segmentsByKey.get(key(segmentName));
      addEdge(baseEdge({
        id: `activation-segment:${identity}:${segmentName}`,
        kind: 'activation-segment',
        source: segment ? nodeId('segment', segment.apiName) : ensureExternal(segmentName, null, activation.provenance).id,
        target: id,
        label: 'activates',
        detail: segment
          ? `Activation metadata names segment ${segmentName}, and the segment is present in the snapshot.`
          : `Activation names segment ${segmentName}, but that segment is not in the snapshot.`,
        confidence: segment ? 'source' : 'missing',
        provenance: activation.provenance,
      }));
    }

    const target = (activation.activationTargetId
      ? activationTargetsById.get(key(activation.activationTargetId))
      : undefined)
      ?? (activation.activationTargetName
        ? activationTargetsByName.get(key(activation.activationTargetName))
        : undefined);
    const targetName = text(activation.activationTargetName, text(activation.activationTargetId, ''));
    if (target) {
      addEdge(baseEdge({
        id: `activation-target:${identity}:${targetName || target.id || target.name || 'target'}`,
        kind: 'activation-target',
        source: id,
        target: nodeId('target', text(target.id, text(target.name, 'target'))),
        label: 'sends to',
        detail: `Activation metadata names target ${targetName || 'the activation target'}, and the target is present in the snapshot.`,
        confidence: 'source',
        provenance: activation.provenance,
      }));
    } else if (targetName) {
      addEdge(baseEdge({
        id: `activation-target:${identity}:${targetName}`,
        kind: 'activation-target',
        source: id,
        target: ensureExternal(targetName, null, activation.provenance).id,
        label: 'sends to',
        detail: `Activation names target ${targetName}, but that target is not in the snapshot.`,
        confidence: 'missing',
        provenance: activation.provenance,
      }));
    }
  }

  for (const target of [...(inventory.activationTargets ?? [])].sort(
    (left, right) => text(left.name, left.id ?? '').localeCompare(text(right.name, right.id ?? '')),
  )) {
    const identity = text(target.id, text(target.name, 'target'));
    nodes.push({
      id: nodeId('target', identity),
      kind: 'target',
      apiName: identity,
      label: text(target.name, identity),
      subtitle: text(target.platformName, 'Activation Target'),
      dataSpace: target.dataSpaceName?.trim() || null,
      status: target.status?.trim() ?? null,
      provenance: target.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'target', value: target },
    });
  }

  for (const ruleset of [...(inventory.identityResolutions ?? [])].sort(
    (left, right) => identityKeyOf(left).localeCompare(identityKeyOf(right)),
  )) {
    const identity = identityKeyOf(ruleset);
    const id = nodeId('identity', identity);
    nodes.push({
      id,
      kind: 'identity',
      apiName: identity,
      label: text(ruleset.label, identity),
      subtitle: text(ruleset.rulesetStatus, 'Identity Resolution'),
      dataSpace: ruleset.dataSpaceName?.trim() || null,
      status: ruleset.lastJobStatus?.trim() ?? ruleset.rulesetStatus?.trim() ?? null,
      provenance: ruleset.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'identity', value: ruleset },
    });

    const inputNames = new Set<string>();
    const addInput = (name: string | null | undefined) => {
      const trimmed = text(name, '');
      if (trimmed) inputNames.add(trimmed);
    };
    addInput(ruleset.objectApiName);
    addInput(ruleset.secondaryDmo);
    for (const rule of ruleset.matchRules ?? []) {
      for (const criterion of rule.criteria ?? []) addInput(criterion.entityName);
    }
    for (const rule of ruleset.reconciliationRules ?? []) {
      addInput(rule.entityName);
      for (const sourceName of rule.sourceNames ?? []) addInput(sourceName);
    }
    for (const name of [...inputNames].sort((left, right) => left.localeCompare(right))) {
      const source = resolveTo(name, ruleset.provenance);
      addEdge(baseEdge({
        id: `identity-input:${identity}:${name}`,
        kind: 'identity-input',
        source: source.id,
        target: id,
        label: 'input',
        detail: source.resolved
          ? `Identity Resolution metadata names ${name} as an input, and the object is present in the snapshot.`
          : `Identity Resolution names input ${name}, but that object is not in the snapshot.`,
        confidence: source.resolved ? 'source' : 'missing',
        provenance: ruleset.provenance,
      }));
    }

    const outputNames = new Set<string>();
    for (const rule of ruleset.reconciliationRules ?? []) {
      if (rule.unifiedDmoName?.trim()) outputNames.add(rule.unifiedDmoName.trim());
      if (rule.linkDmoName?.trim()) outputNames.add(rule.linkDmoName.trim());
    }
    for (const name of [...outputNames].sort((left, right) => left.localeCompare(right))) {
      const targetNode = resolveTo(name, ruleset.provenance);
      addEdge(baseEdge({
        id: `identity-output:${identity}:${name}`,
        kind: 'identity-output',
        source: id,
        target: targetNode.id,
        label: 'unifies into',
        detail: targetNode.resolved
          ? `Identity Resolution metadata names ${name} as an output, and the object is present in the snapshot.`
          : `Identity Resolution names output ${name}, but that object is not in the snapshot.`,
        confidence: targetNode.resolved ? 'source' : 'missing',
        provenance: ruleset.provenance,
      }));
    }
  }

  for (const graph of [...(inventory.dataGraphs ?? [])].sort(
    (left, right) => left.developerName.localeCompare(right.developerName),
  )) {
    const id = nodeId('graph', graph.developerName);
    nodes.push({
      id,
      kind: 'graph',
      apiName: graph.developerName,
      label: graph.developerName,
      subtitle: text(graph.status, 'Data Graph'),
      dataSpace: graph.dataspaceName?.trim() || null,
      status: graph.status?.trim() ?? null,
      provenance: graph.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'graph', value: graph },
    });
    // idDmoName/valuesDmoName name generated tables: plain text, never edges.
    const inputNames = new Set<string>();
    for (const name of [graph.primaryObjectName, graph.memberDmoName, ...(graph.relatedObjectNames ?? [])]) {
      const trimmed = text(name, '');
      if (trimmed) inputNames.add(trimmed);
    }
    for (const name of [...inputNames].sort((left, right) => left.localeCompare(right))) {
      const source = resolveTo(name, graph.provenance);
      addEdge(baseEdge({
        id: `graph-input:${graph.developerName}:${name}`,
        kind: 'graph-input',
        source: source.id,
        target: id,
        label: 'participates',
        detail: source.resolved
          ? `Data Graph metadata names ${name} as a participating object, and the object is present in the snapshot.`
          : `Data Graph names participating object ${name}, but that object is not in the snapshot.`,
        confidence: source.resolved ? 'source' : 'missing',
        provenance: graph.provenance,
      }));
    }
  }

  for (const action of [...(inventory.dataActions ?? [])].sort(
    (left, right) => left.developerName.localeCompare(right.developerName),
  )) {
    const id = nodeId('dataaction', action.developerName);
    nodes.push({
      id,
      kind: 'dataaction',
      apiName: action.developerName,
      label: text(action.label, action.developerName),
      subtitle: text(action.dataActionStatus, 'Data Action'),
      dataSpace: action.dataSpace?.trim() || null,
      status: action.dataActionStatus?.trim() ?? null,
      provenance: action.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'dataaction', value: action },
    });

    for (const source of action.sources ?? []) {
      const name = text(source.objectName, '');
      if (!name) continue;
      const isModelObject = /model/i.test(source.objectType ?? '');
      let sourceId: string;
      let resolved: boolean;
      if (isModelObject || !source.objectType?.trim()) {
        const found = resolveTo(name, action.provenance);
        sourceId = found.id;
        resolved = found.resolved;
      } else {
        const insight = insightsByKey.get(key(name));
        sourceId = insight
          ? nodeId('insight', insight.apiName)
          : ensureExternal(name, null, action.provenance).id;
        resolved = Boolean(insight);
      }
      addEdge(baseEdge({
        id: `action-source:${action.developerName}:${name}`,
        kind: 'action-source',
        source: sourceId,
        target: id,
        label: 'triggers from',
        detail: resolved
          ? `Data Action metadata names ${name} as a source, and the object is present in the snapshot.`
          : `Data Action names source ${name}, but that object is not in the snapshot.`,
        confidence: resolved ? 'source' : 'missing',
        provenance: action.provenance,
      }));
    }

    for (const graphName of action.dataGraphNames ?? []) {
      const name = text(graphName, '');
      if (!name) continue;
      const graph = graphsByKey.get(key(name));
      addEdge(baseEdge({
        id: `action-graph:${action.developerName}:${name}`,
        kind: 'action-graph',
        source: graph ? nodeId('graph', graph.developerName) : ensureExternal(name, null, action.provenance).id,
        target: id,
        label: 'enriched by',
        detail: graph
          ? `Data Action metadata names data graph ${name}, and the graph is present in the snapshot.`
          : `Data Action names data graph ${name}, but that graph is not in the snapshot.`,
        confidence: graph ? 'source' : 'missing',
        provenance: action.provenance,
      }));
    }

    for (const targetName of action.targetNames ?? []) {
      const name = text(targetName, '');
      if (!name) continue;
      const target = actionTargetsByKey.get(key(name));
      addEdge(baseEdge({
        id: `action-target:${action.developerName}:${name}`,
        kind: 'action-target',
        source: id,
        target: target ? nodeId('actiontarget', target.apiName) : ensureExternal(name, null, action.provenance).id,
        label: 'sends to',
        detail: target
          ? `Data Action metadata names target ${name}, and the target is present in the snapshot.`
          : `Data Action names target ${name}, but that target is not in the snapshot.`,
        confidence: target ? 'source' : 'missing',
        provenance: action.provenance,
      }));
    }
  }

  for (const target of [...(inventory.dataActionTargets ?? [])].sort(
    (left, right) => left.apiName.localeCompare(right.apiName),
  )) {
    nodes.push({
      id: nodeId('actiontarget', target.apiName),
      kind: 'actiontarget',
      apiName: target.apiName,
      label: text(target.label, target.apiName),
      subtitle: text(target.type, 'Data Action Target'),
      dataSpace: null,
      status: target.status?.trim() ?? null,
      provenance: target.provenance,
      unresolved: false,
      expectedKind: null,
      degree: 0,
      entity: { kind: 'actiontarget', value: target },
    });
  }

  // Duplicate API names (streams above all) merge into one step: node ids
  // must be unique for the canvas and the exports, so keep the first node
  // per id and let every edge reference the merged step.
  const seenNodeIds = new Set<string>();
  const uniqueNodes = nodes.filter((node) => {
    if (seenNodeIds.has(node.id)) return false;
    seenNodeIds.add(node.id);
    return true;
  });
  nodes.length = 0;
  nodes.push(...uniqueNodes);
  const seenGapIds = new Set<string>();
  const uniqueGaps = gaps.filter((gap) => {
    if (seenGapIds.has(gap.id)) return false;
    seenGapIds.add(gap.id);
    return true;
  });
  gaps.length = 0;
  gaps.push(...uniqueGaps);

  const degree = new Map<string, number>();
  for (const edge of edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  for (const node of nodes) node.degree = degree.get(node.id) ?? 0;

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  for (const edge of edges) {
    if (edge.confidence !== 'missing') continue;
    // Name the missing endpoint itself (it may be the source, e.g. a
    // transform input), not whichever node the edge points at.
    const missing = [nodeById.get(edge.source), nodeById.get(edge.target)]
      .find((node) => node?.kind === 'external');
    const expected = missing?.expectedKind?.toUpperCase() ?? 'OBJECT';
    gaps.push({
      id: `gap:${edge.id}`,
      kind: 'missing-reference',
      severity: 'warning',
      label: `Unresolved ${expected}: ${missing?.apiName ?? edge.target}`,
      detail: edge.detail,
      focusNodeId: missing?.id ?? edge.target,
    });
  }
  for (const node of nodes) {
    if (node.kind === 'external' || node.kind === 'connector' || node.degree > 0) continue;
    gaps.push({
      id: `gap:orphan:${node.id}`,
      kind: 'orphan',
      severity: 'info',
      label: `Unconnected ${node.kind.toUpperCase()}: ${node.label}`,
      detail: 'This object is in the snapshot but no stream, mapping, transform, or relationship references it.',
      focusNodeId: node.id,
    });
  }
  gaps.sort((left, right) => {
    if (left.severity !== right.severity) return left.severity === 'warning' ? -1 : 1;
    return left.label.localeCompare(right.label);
  });

  // Dedupe spaces case-insensitively (keeping the first spelling): the same
  // space stamped with different casing must appear once in the filter list.
  const spaces = new Map<string, string>();
  for (const space of inventory.dataSpaces) {
    const trimmed = space.apiName.trim();
    if (trimmed && !spaces.has(key(trimmed))) spaces.set(key(trimmed), trimmed);
  }
  for (const node of nodes) {
    if (node.dataSpace && !spaces.has(key(node.dataSpace))) spaces.set(key(node.dataSpace), node.dataSpace);
  }

  return {
    org: {
      alias: inventory.org.alias,
      mode: inventory.mode,
      generatedAt: inventory.generatedAt,
      apiVersion: inventory.apiVersion ?? null,
    },
    nodes,
    edges,
    gaps,
    dataSpaces: [...spaces.values()].sort((left, right) => left.localeCompare(right)),
  };
}

export interface LineageFilterOptions {
  kinds?: LineageNodeKind[];
  confidences?: LineageConfidence[];
  dataSpace?: string | null;
}

/** Filters nodes first, then keeps only links whose endpoints survived. */
export function filterLineageGraph(
  graph: LineageGraph,
  options: LineageFilterOptions = {},
): LineageGraph {
  const kinds = options.kinds ?? ALL_LINEAGE_NODE_KINDS;
  const confidences = options.confidences ?? ALL_LINEAGE_CONFIDENCES;
  const dataSpace = options.dataSpace?.trim() || null;

  const nodes = graph.nodes.filter((node) => {
    if (!kinds.includes(node.kind)) return false;
    // Unassigned objects stay visible as context; objects explicitly assigned
    // to another Data Space are hidden by the Data Space filter.
    if (dataSpace && node.dataSpace && key(node.dataSpace) !== key(dataSpace)) return false;
    return true;
  });
  const nodeIds = new Set(nodes.map((node) => node.id));
  let edges = graph.edges.filter((edge) =>
    confidences.includes(edge.confidence) && nodeIds.has(edge.source) && nodeIds.has(edge.target));

  // With a link-type filter active, isolated nodes are noise rather than
  // context. Keep all nodes when nothing matched so the view is not blank.
  if (confidences.length < ALL_LINEAGE_CONFIDENCES.length && edges.length > 0) {
    const connected = new Set<string>();
    for (const edge of edges) {
      connected.add(edge.source);
      connected.add(edge.target);
    }
    const connectedNodes = nodes.filter((node) => connected.has(node.id));
    const connectedIds = new Set(connectedNodes.map((node) => node.id));
    edges = edges.filter((edge) => connectedIds.has(edge.source) && connectedIds.has(edge.target));
    return {
      ...graph,
      nodes: connectedNodes,
      edges,
      gaps: graph.gaps.filter((gap) => !gap.focusNodeId || connectedIds.has(gap.focusNodeId)),
    };
  }

  return {
    ...graph,
    nodes,
    edges,
    gaps: graph.gaps.filter((gap) => !gap.focusNodeId || nodeIds.has(gap.focusNodeId)),
  };
}

export interface LineageNeighborhood {
  nodes: Set<string>;
  edges: Set<string>;
  upstreamCount: number;
  downstreamCount: number;
}

function walk(
  startId: string,
  adjacency: Map<string, LineageEdge[]>,
  direction: 'upstream' | 'downstream',
): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set<string>([startId]);
  const edges = new Set<string>();
  const queue = [startId];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    for (const edge of adjacency.get(current) ?? []) {
      const next = direction === 'downstream' ? edge.target : edge.source;
      // Record the edge even when its other end was already reached: the
      // second leg of a diamond (and any self-loop) is on the traced path.
      edges.add(edge.id);
      if (nodes.has(next)) continue;
      nodes.add(next);
      queue.push(next);
    }
  }
  return { nodes, edges };
}

/** BFS trace of every path into and/or out of a selected step. */
export function lineageNeighborhood(
  graph: LineageGraph,
  nodeIdValue: string,
  mode: Exclude<LineageTraceMode, 'off'>,
): LineageNeighborhood {
  // A filtered-out selection is not a one-node trace: seeding the walk with
  // an absent id would leave every visible node outside the trace (dimmed).
  if (!graph.nodes.some((node) => node.id === nodeIdValue)) {
    return { nodes: new Set(), edges: new Set(), upstreamCount: 0, downstreamCount: 0 };
  }
  const forward = new Map<string, LineageEdge[]>();
  const backward = new Map<string, LineageEdge[]>();
  for (const edge of graph.edges) {
    const out = forward.get(edge.source);
    if (out) out.push(edge);
    else forward.set(edge.source, [edge]);
    const into = backward.get(edge.target);
    if (into) into.push(edge);
    else backward.set(edge.target, [edge]);
  }

  if (mode === 'upstream' || mode === 'downstream') {
    const result = walk(nodeIdValue, mode === 'upstream' ? backward : forward, mode);
    return {
      ...result,
      upstreamCount: mode === 'upstream' ? result.nodes.size - 1 : 0,
      downstreamCount: mode === 'downstream' ? result.nodes.size - 1 : 0,
    };
  }

  const upstream = walk(nodeIdValue, backward, 'upstream');
  const downstream = walk(nodeIdValue, forward, 'downstream');
  return {
    nodes: new Set([...upstream.nodes, ...downstream.nodes]),
    edges: new Set([...upstream.edges, ...downstream.edges]),
    upstreamCount: upstream.nodes.size - 1,
    downstreamCount: downstream.nodes.size - 1,
  };
}

function escapeXml(value: string): string {
  // XML 1.0 forbids most C0 controls outright; one raw control byte makes
  // strict parsers reject the whole SVG instead of just that label.
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export interface LineageSvgNode {
  node: LineageNode;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LineageSvgEdge {
  edge: LineageEdge;
  path: string;
  labelX: number;
  labelY: number;
}

export interface LineageSvgLayout {
  width: number;
  height: number;
  columns: { kind: LineageNodeKind; label: string; offset: number }[];
  nodes: LineageSvgNode[];
  edges: LineageSvgEdge[];
}

const SVG_NODE_WIDTH = 200;
const SVG_NODE_HEIGHT = 66;

/** Deterministic stage layout for static exports; the canvas uses dagre. */
export function buildLineageSvgLayout(
  graph: LineageGraph,
  direction: LineageLayoutDirection = 'LR',
): LineageSvgLayout {
  const stageGap = direction === 'LR' ? 100 : 78;
  const rowGap = 20;
  const margin = 48;
  const header = 76;
  const nodes: LineageSvgNode[] = [];
  const columns: LineageSvgLayout['columns'] = [];
  const positions = new Map<string, LineageSvgNode>();
  let maxRows = 1;

  LINEAGE_STAGES.forEach((stage, stageIndex) => {
    const stageNodes = graph.nodes
      .filter((node) => node.kind === stage.kind)
      .sort((left, right) => right.degree - left.degree || left.label.localeCompare(right.label));
    maxRows = Math.max(maxRows, stageNodes.length);
    const offset = direction === 'LR'
      ? margin + stageIndex * (SVG_NODE_WIDTH + stageGap)
      : header + stageIndex * (SVG_NODE_HEIGHT + stageGap);
    columns.push({ kind: stage.kind, label: stage.label, offset });

    stageNodes.forEach((node, rowIndex) => {
      const placed: LineageSvgNode = {
        node,
        x: direction === 'LR' ? offset : margin + rowIndex * (SVG_NODE_WIDTH + rowGap),
        y: direction === 'LR' ? header + rowIndex * (SVG_NODE_HEIGHT + rowGap) : offset,
        width: SVG_NODE_WIDTH,
        height: SVG_NODE_HEIGHT,
      };
      nodes.push(placed);
      positions.set(node.id, placed);
    });
  });

  const edges: LineageSvgEdge[] = [];
  const pairCounts = new Map<string, number>();
  graph.edges.forEach((edge, index) => {
    const source = positions.get(edge.source);
    const target = positions.get(edge.target);
    if (!source || !target) return;
    const pairKey = `${edge.source}->${edge.target}`;
    const parallel = pairCounts.get(pairKey) ?? 0;
    pairCounts.set(pairKey, parallel + 1);
    let path: string;
    let labelX: number;
    let labelY: number;
    if (edge.source === edge.target) {
      // Self-links loop outside the box instead of running through it and
      // being covered by the node rect drawn afterwards.
      if (direction === 'LR') {
        const x1 = source.x + source.width * 0.72;
        const x2 = source.x + source.width * 0.28;
        path = `M ${x1} ${source.y} C ${x1} ${source.y - 44}, ${x2} ${source.y - 44}, ${x2} ${source.y}`;
        labelX = (x1 + x2) / 2;
        labelY = source.y - 44;
      } else {
        const y1 = source.y + source.height * 0.72;
        const y2 = source.y + source.height * 0.28;
        const x = source.x + source.width;
        path = `M ${x} ${y1} C ${x + 44} ${y1}, ${x + 44} ${y2}, ${x} ${y2}`;
        labelX = x + 44;
        labelY = (y1 + y2) / 2;
      }
    } else if (direction === 'LR') {
      const x1 = source.x + source.width;
      const y1 = source.y + source.height / 2;
      const x2 = target.x;
      const y2 = target.y + target.height / 2;
      const bend = Math.max(36, Math.abs(x2 - x1) / 2) * (1 + parallel * 0.5);
      path = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
      labelX = (x1 + x2) / 2;
      labelY = (y1 + y2) / 2 + (index % 3 - 1) * 12;
    } else {
      const x1 = source.x + source.width / 2;
      const y1 = source.y + source.height;
      const x2 = target.x + target.width / 2;
      const y2 = target.y;
      const bend = Math.max(30, Math.abs(y2 - y1) / 2) * (1 + parallel * 0.5);
      path = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
      labelX = (x1 + x2) / 2 + (index % 3 - 1) * 12;
      labelY = (y1 + y2) / 2;
    }
    edges.push({ edge, path, labelX, labelY });
  });

  const width = direction === 'LR'
    ? margin * 2 + LINEAGE_STAGES.length * SVG_NODE_WIDTH + (LINEAGE_STAGES.length - 1) * stageGap
    : Math.max(900, margin * 2 + maxRows * SVG_NODE_WIDTH + (maxRows - 1) * rowGap);
  const height = direction === 'LR'
    ? Math.max(360, header + maxRows * SVG_NODE_HEIGHT + (maxRows - 1) * rowGap + 64)
    : header + LINEAGE_STAGES.length * SVG_NODE_HEIGHT + (LINEAGE_STAGES.length - 1) * stageGap + 64;

  return { width, height, columns, nodes, edges };
}

function stageColor(kind: LineageNodeKind, palette: LineagePalette): string {
  if (kind === 'dlo') return palette.success;
  if (kind === 'transform') return palette.warning;
  if (kind === 'dmo') return palette.brand;
  if (kind === 'segment' || kind === 'graph') return palette.success;
  if (kind === 'activation' || kind === 'target' || kind === 'dataaction' || kind === 'actiontarget') return palette.warning;
  if (kind === 'external') return palette.danger;
  return palette.brand;
}

/** Soft cap for auto-visible lineage steps; exports always carry the full graph. */
export const LINEAGE_NODE_SOFT_LIMIT = 200;

/** Optional kinds hidden first when a graph grows past the soft limit. */
const LINEAGE_HIDE_ORDER: readonly LineageNodeKind[] = [
  'actiontarget', 'dataaction', 'activation', 'target', 'segment', 'insight', 'graph', 'identity',
];

/**
 * Kinds visible by default: everything at or under the soft limit; above it,
 * optional kinds are hidden in a fixed order until the visible step count
 * fits. Core kinds are never hidden, and a kind holding a focused/selected
 * node is never hidden.
 */
export function defaultVisibleKinds(
  graph: LineageGraph,
  focusedNodeIds: ReadonlySet<string> = new Set<string>(),
): LineageNodeKind[] {
  if (graph.nodes.length <= LINEAGE_NODE_SOFT_LIMIT) return [...ALL_LINEAGE_NODE_KINDS];
  const counts = new Map<LineageNodeKind, number>();
  const focusedKinds = new Set<LineageNodeKind>();
  for (const node of graph.nodes) {
    counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
    if (focusedNodeIds.has(node.id)) focusedKinds.add(node.kind);
  }
  const visible = new Set<LineageNodeKind>(ALL_LINEAGE_NODE_KINDS);
  let visibleCount = graph.nodes.length;
  for (const kind of LINEAGE_HIDE_ORDER) {
    if (visibleCount <= LINEAGE_NODE_SOFT_LIMIT) break;
    if (focusedKinds.has(kind)) continue;
    visible.delete(kind);
    visibleCount -= counts.get(kind) ?? 0;
  }
  return ALL_LINEAGE_NODE_KINDS.filter((kind) => visible.has(kind));
}

function confidenceColor(confidence: LineageConfidence, palette: LineagePalette): string {
  if (confidence === 'missing') return palette.danger;
  if (confidence === 'derived') return palette.warning;
  return palette.brand;
}

/** Static, themed SVG of the derived flow graph. */
export function exportLineageSvg(
  graph: LineageGraph,
  palette: LineagePalette,
  direction: LineageLayoutDirection = 'LR',
): string {
  const layout = buildLineageSvgLayout(graph, direction);
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" role="img">`,
    `<title>${escapeXml(graph.org.alias)} — Data 360 lineage</title>`,
    `<desc>${layout.nodes.length} steps and ${layout.edges.length} links derived from snapshot ${escapeXml(graph.org.generatedAt)}.</desc>`,
    '<style>text { font-family: Inter, ui-sans-serif, system-ui, sans-serif; }</style>',
    `<rect width="100%" height="100%" fill="${escapeXml(palette.surface)}"/>`,
    '<defs>',
  ];
  for (const confidence of ALL_LINEAGE_CONFIDENCES) {
    lines.push(
      `<marker id="dcat-lineage-${confidence}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${escapeXml(confidenceColor(confidence, palette))}"/></marker>`,
    );
  }
  lines.push('</defs>');

  for (const column of layout.columns) {
    lines.push(
      `<text x="${direction === 'LR' ? column.offset : 48}" y="${direction === 'LR' ? 48 : column.offset - 10}" font-size="12" font-weight="700" fill="${escapeXml(palette.inkSoft)}">${escapeXml(column.label)}</text>`,
    );
  }

  for (const placed of layout.edges) {
    const color = confidenceColor(placed.edge.confidence, palette);
    const dash = placed.edge.confidence === 'source'
      ? ''
      : placed.edge.confidence === 'derived' ? ' stroke-dasharray="7 5"' : ' stroke-dasharray="2 4"';
    lines.push(
      `<path d="${placed.path}" fill="none" stroke="${escapeXml(color)}" stroke-width="1.8"${dash} marker-end="url(#dcat-lineage-${placed.edge.confidence})"/>`,
      `<text x="${placed.labelX}" y="${placed.labelY}" text-anchor="middle" font-size="10" fill="${escapeXml(palette.inkSoft)}" stroke="${escapeXml(palette.surface)}" stroke-width="3" paint-order="stroke">${escapeXml(truncate(placed.edge.label, 24))}</text>`,
    );
  }

  for (const placed of layout.nodes) {
    const color = stageColor(placed.node.kind, palette);
    lines.push(
      '<g>',
      `<rect x="${placed.x}" y="${placed.y}" width="${placed.width}" height="${placed.height}" rx="10" fill="${escapeXml(palette.surface)}" stroke="${escapeXml(placed.node.unresolved ? palette.danger : palette.line)}"/>`,
      `<rect x="${placed.x}" y="${placed.y}" width="4" height="${placed.height}" rx="2" fill="${escapeXml(color)}"/>`,
      `<text x="${placed.x + 14}" y="${placed.y + 26}" font-size="12" font-weight="600" fill="${escapeXml(palette.ink)}">${escapeXml(truncate(placed.node.label, 28))}</text>`,
      `<text x="${placed.x + 14}" y="${placed.y + 46}" font-size="10" fill="${escapeXml(palette.inkFaint)}">${escapeXml(truncate(placed.node.subtitle, 32))}</text>`,
      '</g>',
    );
  }

  const legendY = layout.height - 22;
  const legend: { confidence: LineageConfidence; label: string }[] = [
    { confidence: 'source', label: 'Named in metadata' },
    { confidence: 'derived', label: 'Derived by DCAT' },
    { confidence: 'missing', label: 'Missing reference' },
  ];
  legend.forEach((item, index) => {
    const x = 48 + index * 220;
    const dash = item.confidence === 'source'
      ? ''
      : item.confidence === 'derived' ? ' stroke-dasharray="6 5"' : ' stroke-dasharray="2 4"';
    lines.push(
      `<line x1="${x}" y1="${legendY - 4}" x2="${x + 28}" y2="${legendY - 4}" stroke="${escapeXml(confidenceColor(item.confidence, palette))}" stroke-width="2"${dash}/>`,
      `<text x="${x + 36}" y="${legendY}" font-size="11" fill="${escapeXml(palette.inkSoft)}">${escapeXml(item.label)}</text>`,
    );
  });
  lines.push('</svg>');
  return `${lines.join('\n')}\n`;
}

function mermaidQuoted(value: string): string {
  return value.replace(/["\r\n|]/g, ' ').replace(/\s+/g, ' ').trim();
}

function mermaidLink(confidence: LineageConfidence, label: string): string {
  const arrow = confidence === 'source' ? '-->' : '-.->';
  return `${arrow}|"${mermaidQuoted(label)}"|`;
}

/** Portable Mermaid flowchart. No Mermaid runtime is bundled in DCAT. */
export function exportLineageMermaid(
  graph: LineageGraph,
  direction: LineageLayoutDirection = 'LR',
): string {
  const ids = new Map<string, string>();
  const ordered = LINEAGE_STAGES.flatMap((stage) => graph.nodes
    .filter((node) => node.kind === stage.kind)
    .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id)));
  ordered.forEach((node, index) => ids.set(node.id, `n${index + 1}`));

  const lines = [
    `flowchart ${direction}`,
    `  accTitle: ${mermaidQuoted(`Data lineage for ${graph.org.alias}`)}`,
    `  accDescr: ${ordered.length} steps and ${graph.edges.length} links. Solid links are Named in metadata, dashed links are Derived by DCAT, and dotted links name objects missing from the snapshot. ${graph.gaps.filter((gap) => gap.severity === 'warning').length} integrity gaps.`,
    '',
  ];
  for (const stage of LINEAGE_STAGES) {
    const stageNodes = ordered.filter((node) => node.kind === stage.kind);
    if (stageNodes.length === 0) continue;
    lines.push(`  subgraph ${stage.kind}["${mermaidQuoted(stage.label)}"]`);
    for (const node of stageNodes) {
      lines.push(`    ${ids.get(node.id)}["${mermaidQuoted(node.unresolved ? `Missing ${node.expectedKind?.toUpperCase() ?? 'object'}: ${node.label}` : node.label)}"]`);
    }
    lines.push('  end', '');
  }
  for (const edge of graph.edges) {
    const source = ids.get(edge.source);
    const target = ids.get(edge.target);
    if (!source || !target) continue;
    const label = edge.confidence === 'missing'
      ? `missing: ${edge.label}`
      : edge.confidence === 'derived' ? `derived: ${edge.label}` : edge.label;
    lines.push(`  ${source} ${mermaidLink(edge.confidence, label)} ${target}`);
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** Machine-readable graph without the raw metadata payloads. */
export function exportLineageJson(graph: LineageGraph): string {
  const payload = {
    org: graph.org,
    stages: LINEAGE_STAGES,
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      apiName: node.apiName,
      label: node.label,
      subtitle: node.subtitle,
      dataSpace: node.dataSpace,
      status: node.status,
      unresolved: node.unresolved,
      expectedKind: node.expectedKind,
      degree: node.degree,
      provenance: node.provenance,
    })),
    edges: graph.edges,
    gaps: graph.gaps,
    dataSpaces: graph.dataSpaces,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function markdownCell(value: string): string {
  // Same table-cell contract as the inventory markdown exporter: escape
  // backslashes before pipes so a literal `\|` stays text, flatten every
  // line ending, and never emit raw HTML from org-controlled names.
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/</g, '&lt;')
    // Same link/code-span guard as the inventory exporter's mdCell: this
    // output is shared and rendered, so labels must stay text.
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/`/g, '\\`')
    .trim();
}

const LINEAGE_CONFIDENCE_LABELS: Record<LineageConfidence, string> = {
  source: 'Named in metadata',
  derived: 'Derived by DCAT',
  missing: 'Missing reference',
};

/** Review-friendly architecture notes that keep the same certainty semantics. */
export function exportLineageMarkdown(graph: LineageGraph): string {
  const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
  const lines = [
    `# Data lineage — ${markdownCell(graph.org.alias)}`,
    '',
    `Derived from the ${graph.org.mode} snapshot retrieved ${markdownCell(graph.org.generatedAt)}.`,
    graph.org.apiVersion ? `API version: ${markdownCell(graph.org.apiVersion)}.` : '',
    '',
    '> Links below come only from references in the current metadata snapshot. DCAT does not infer lineage from similar names. Dashed/derived links are marked explicitly, and missing references remain visible as gaps.',
    '',
    '## Summary',
    '',
    `- ${graph.nodes.length} steps across ${LINEAGE_STAGES.length} stages`,
    `- ${graph.edges.length} grounded or explicitly marked links`,
    `- ${graph.gaps.filter((gap) => gap.severity === 'warning').length} integrity gaps`,
    `- ${graph.dataSpaces.length} Data Space${graph.dataSpaces.length === 1 ? '' : 's'}`,
    '',
    '## Steps by stage',
    '',
    '| Stage | Steps |',
    '| --- | ---: |',
  ];
  for (const stage of LINEAGE_STAGES) {
    lines.push(`| ${markdownCell(stage.label)} | ${graph.nodes.filter((node) => node.kind === stage.kind).length} |`);
  }

  lines.push('', '## Links', '', '| From | To | Link | Grounding | Field mappings |', '| --- | --- | --- | --- | ---: |');
  for (const edge of graph.edges) {
    const grounding = edge.relationshipCertainty && edge.relationshipCertainty !== 'confirmed'
      ? `${LINEAGE_CONFIDENCE_LABELS[edge.confidence]} (${edge.relationshipCertainty}; not a source fact)`
      : LINEAGE_CONFIDENCE_LABELS[edge.confidence];
    lines.push(
      `| ${markdownCell(labels.get(edge.source) ?? edge.source)} | ${markdownCell(labels.get(edge.target) ?? edge.target)} | ${markdownCell(edge.label)} | ${markdownCell(grounding)} | ${edge.fieldLinks.length} |`,
    );
  }

  lines.push('', '## Integrity gaps', '');
  if (graph.gaps.length === 0) {
    lines.push('No unresolved references or unconnected objects in this view.');
  } else {
    lines.push('| Severity | Finding | Detail |', '| --- | --- | --- |');
    for (const gap of graph.gaps) {
      lines.push(`| ${markdownCell(gap.severity)} | ${markdownCell(gap.label)} | ${markdownCell(gap.detail)} |`);
    }
  }

  return `${lines.filter((line, index) => line !== '' || lines[index - 1] !== '').join('\n')}\n`;
}
