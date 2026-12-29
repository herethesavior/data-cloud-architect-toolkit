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
import { buildCommandResults, filterCommandResults } from '../commandSearch.ts';
import type { CommandResultKind } from '../commandSearch.ts';
import { sameName } from '../inventory.ts';
import { formatRef, resolveRef } from './citations.ts';
import type { CitableKind } from './citations.ts';
import type { ToolSpec } from './types.ts';

/**
 * Read-only tools the assistant can call. They run in this browser against the
 * inventory snapshot already loaded and change nothing. They never contact the AI
 * provider. One exception to "snapshot only": explaining a transform may first
 * fetch that transform's detail through DCAT's existing read-only connection (the
 * same request the Data Transform Explorer makes, usually already cached). Each result is small and ranked by design: the model is given the
 * evidence it needs, not the snapshot.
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

/** Roughly 1,500 tokens. A result larger than this is narrowed, never silently cut. */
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

function ok(data: unknown, evidence: string[], summary: string): ToolOutcome {
  let content = JSON.stringify(data);
  if (content.length > MAX_TOOL_RESULT_CHARS) {
    content = JSON.stringify({
      truncated: true,
      note: 'The result was too large to return. Ask for a narrower item (a specific object, field, or fewer results).',
      preview: content.slice(0, MAX_TOOL_RESULT_CHARS - 300),
    });
  }
  return { content, evidence: [...new Set(evidence)], isError: false, summary };
}

function failure(message: string, summary = message): ToolOutcome {
  return { content: JSON.stringify({ error: message }), evidence: [], isError: true, summary };
}

const KIND_FOR_RESULT: Partial<Record<CommandResultKind, CitableKind>> = {
  dlo: 'dlo',
  dmo: 'dmo',
  transform: 'transform',
  insight: 'insight',
  segment: 'segment',
  stream: 'stream',
  'data-graph': 'data-graph',
  'identity-resolution': 'identity-resolution',
  activation: 'activation',
};

function refFor(inventory: InventorySnapshot, kind: CitableKind, apiName: string): string | null {
  const resolved = resolveRef(inventory, { kind, apiName });
  return resolved ? formatRef(resolved.ref) : null;
}

// ---------------------------------------------------------------------------

const findObjects: AskTool = {
  spec: {
    name: 'find_objects',
    description:
      'Search this org by name or label across data lake objects, data model objects, streams, transforms, calculated insights, segments, activations, identity rules, and data graphs. Use it first to turn a name the user mentioned into an exact API name. Returns up to 10 matches, each with a ref you can cite.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words from the name or label, for example "order item".' },
        limit: { type: 'integer', description: 'Maximum matches, 1 to 10. Default 6.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  async run(input, { inventory }) {
    const query = text(input, 'query', 120);
    if (!query) return failure('A search query is required.');
    const limit = limitOf(input, 6, 10);
    const results = filterCommandResults(buildCommandResults(inventory), query).slice(0, limit);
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
    return ok(
      { matches, shown: matches.length, note: matches.length === 0 ? 'Nothing in this snapshot matches. It may be absent or not loaded yet.' : undefined },
      matches.flatMap((match) => (match.ref ? [match.ref] : [])),
      matches.length === 0 ? `Searched for "${query}": no matches` : `Searched for "${query}": ${matches.length} match${matches.length === 1 ? '' : 'es'}`,
    );
  },
};

const describeObject: AskTool = {
  spec: {
    name: 'describe_object',
    description:
      'Describe one data lake object (DLO) or data model object (DMO): its fields, the mappings that read or write it, the transforms that read or write it, and its relationships.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['dlo', 'dmo'] },
        apiName: { type: 'string', description: 'Exact API name from find_objects.' },
      },
      required: ['kind', 'apiName'],
      additionalProperties: false,
    },
  },
  async run(input, { inventory }) {
    const kind = input.kind === 'dlo' ? 'dlo' : input.kind === 'dmo' ? 'dmo' : null;
    const apiName = text(input, 'apiName');
    if (!kind || !apiName) return failure('Both kind (dlo or dmo) and apiName are required.');
    const object = (kind === 'dlo' ? inventory.dlos : inventory.dmos).find((candidate) => sameName(candidate.apiName, apiName));
    if (!object) return failure(`No ${kind.toUpperCase()} named ${apiName} in this snapshot.`, `${apiName} not found`);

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

    const self = refFor(inventory, kind, object.apiName)!;
    const data = {
      ref: self,
      label: clean(object.label ?? object.apiName, 80),
      dataSpace: object.dataSpace ?? null,
      fieldCount: object.fields.length,
      fields: object.fields.slice(0, 40).map((field) => `${field.apiName}${field.dataType ? ` (${field.dataType})` : ''}${field.isPrimaryKey ? ' [key]' : ''}`),
      moreFields: Math.max(0, object.fields.length - 40),
      mappings,
      transformsThatRead: reading.slice(0, 6).map(transformRef),
      transformsThatWrite: writing.slice(0, 6).map(transformRef),
      relationships,
    };
    const evidence = [self, ...[...reading.slice(0, 6), ...writing.slice(0, 6)].flatMap((transform) => refFor(inventory, 'transform', transform.apiName) ?? [])];
    return ok(data, evidence, `Read ${kind.toUpperCase()} ${object.apiName}: ${object.fields.length} fields, ${mappings.length} mapping${mappings.length === 1 ? '' : 's'}`);
  },
};

const explainTransform: AskTool = {
  spec: {
    name: 'explain_transform',
    description:
      'Explain how a data transform builds its output: each step in plain language (filters with their exact conditions, joins with their keys, formulas, summaries), and where every output field comes from. Use this for any question about how something is calculated, filtered, or combined.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Transform API name or label, from find_objects.' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  async run(input, { inventory, loadExplanation }) {
    const name = text(input, 'name');
    if (!name) return failure('A transform name is required.');
    const transform = inventory.dataTransforms.find((candidate) => sameName(candidate.apiName, name) || sameName(candidate.label, name));
    if (!transform) return failure(`No transform named ${name} in this snapshot. Use find_objects to look for it.`, `Transform ${name} not found`);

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

    const steps = explanation.steps.slice(0, 30).map((step, index) => ({ n: index + 1, kind: step.kind, name: clean(step.label, 60), does: clean(step.sentence, 320) }));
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
    }));
    return ok(
      {
        ...header,
        stepCount: explanation.steps.length,
        steps,
        moreSteps: Math.max(0, explanation.steps.length - steps.length),
        outputs,
        untranslatedSteps: explanation.unexplained,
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
      'Follow one field backwards to where its value comes from, or forwards to what uses it, across mappings, transforms, calculated insights, and segment rules. Each link says how the value changes and whether it is named in metadata or derived. It also says where field-level detail runs out.',
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string', description: 'DLO or DMO API name.' },
        field: { type: 'string', description: 'Field API name.' },
        direction: { type: 'string', enum: ['upstream', 'downstream', 'both'], description: 'upstream = where it comes from. Default upstream.' },
      },
      required: ['object', 'field'],
      additionalProperties: false,
    },
  },
  async run(input, { inventory, graph }) {
    const object = text(input, 'object');
    const field = text(input, 'field');
    if (!object || !field) return failure('Both object and field are required.');
    const direction = input.direction === 'downstream' || input.direction === 'both' ? input.direction : 'upstream';
    const trace = traceFieldLineage(graph, { object, field }, direction);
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
        ? `Traced ${object}.${field}: no field-level links`
        : `Traced ${object}.${field} ${direction}: ${trace.hops.length} link${trace.hops.length === 1 ? '' : 's'}`,
    );
  },
};

const analyzeChange: AskTool = {
  spec: {
    name: 'analyze_impact',
    description:
      'List what depends on, or feeds, an object or field: mappings, transforms, streams, relationships, calculated insights, segments, activations, and data actions, grouped and grounded. Use it for "what breaks if I change X" questions.',
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string', description: 'DLO or DMO API name.' },
        field: { type: 'string', description: 'Optional field API name. Omit to analyse the whole object.' },
        direction: { type: 'string', enum: ['downstream', 'upstream', 'both'], description: 'downstream = what depends on it. Default downstream.' },
      },
      required: ['object'],
      additionalProperties: false,
    },
  },
  async run(input, { inventory, graph }) {
    const object = text(input, 'object');
    const field = text(input, 'field');
    if (!object) return failure('An object API name is required.');
    const direction = input.direction === 'upstream' || input.direction === 'both' ? input.direction : 'downstream';
    const kind = inventory.dmos.some((candidate) => sameName(candidate.apiName, object))
      ? 'dmo'
      : inventory.dlos.some((candidate) => sameName(candidate.apiName, object)) ? 'dlo' : null;
    if (!kind) return failure(`No DLO or DMO named ${object} in this snapshot.`, `${object} not found`);
    const canonical = (kind === 'dmo' ? inventory.dmos : inventory.dlos).find((candidate) => sameName(candidate.apiName, object))!.apiName;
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
      'Read how a calculated insight (KPI) is calculated, or the rule that decides who is in a segment (audience), in the org\'s own words and formulas.',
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
      const insight = (inventory.calculatedInsights ?? []).find((candidate) => sameName(candidate.apiName, name) || sameName(candidate.label, name));
      if (!insight) return failure(`No calculated insight named ${name}.`, `Insight ${name} not found`);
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
      const segment = (inventory.segments ?? []).find((candidate) => sameName(candidate.apiName, name) || sameName(candidate.displayName, name));
      if (!segment) return failure(`No segment named ${name}.`, `Segment ${name} not found`);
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
