import { describe, expect, it } from 'vitest';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';
import {
  buildLineageGraph,
  buildLineageSvgLayout,
  exportLineageJson,
  exportLineageMarkdown,
  exportLineageMermaid,
  exportLineageSvg,
  filterLineageGraph,
  lineageNeighborhood,
} from './lineage.ts';
import type { LineagePalette } from './lineage.ts';

const palette: LineagePalette = {
  surface: '#ffffff',
  surfaceAlt: '#f8fafc',
  ink: '#101828',
  inkSoft: '#475467',
  inkFaint: '#7b879b',
  line: '#e6ebf3',
  brand: '#2457d6',
  brandSoft: '#eef3ff',
  warning: '#9a5b00',
  success: '#087a53',
  danger: '#bd2f2f',
};

function cloneDemo(): InventorySnapshot {
  return structuredClone(demoInventory);
}

describe('lineage graph model', () => {
  it('joins all seven demo metadata families into one grounded graph', () => {
    const graph = buildLineageGraph(demoInventory);
    expect(graph.org.alias).toBe('demo-uat');
    expect(graph.org.mode).toBe('demo');
    expect(graph.nodes).toHaveLength(34);
    expect(graph.edges).toHaveLength(49);
    // One deliberate demo gap: Credit_Limit_Risk names a missing source.
    expect(graph.gaps).toHaveLength(1);
    expect(graph.dataSpaces).toEqual(['default', 'sales_space']);

    const byKind = (kind: string) => graph.nodes.filter((node) => node.kind === kind).length;
    expect(byKind('connector')).toBe(3);
    expect(byKind('stream')).toBe(6);
    expect(byKind('dlo')).toBe(9);
    expect(byKind('transform')).toBe(5);
    expect(byKind('dmo')).toBe(8);
    expect(byKind('insight')).toBe(2);
    expect(byKind('external')).toBe(1);

    const edgeKinds = (kind: string) => graph.edges.filter((edge) => edge.kind === kind).length;
    expect(edgeKinds('ingestion')).toBe(12);
    expect(edgeKinds('mapping')).toBe(8);
    expect(edgeKinds('transform-input')).toBe(10);
    expect(edgeKinds('transform-output')).toBe(6);
    expect(edgeKinds('relationship')).toBe(10);
    // Two sources on Account_Engagement_Score plus the missing Credit_Limit_Risk source.
    expect(edgeKinds('insight-input')).toBe(3);
    expect(graph.nodes.every((node) => node.degree > 0)).toBe(true);
  });

  it('keeps field-level mapping detail and marks Derived by DCAT links', () => {
    const graph = buildLineageGraph(demoInventory);
    const mapping = graph.edges.find((edge) => edge.kind === 'mapping' && edge.label === 'OrderItem_MAP__dlm');
    expect(mapping?.confidence).toBe('source');
    expect(mapping?.source).toBe('dlo:OrderItem_DLO__dll');
    expect(mapping?.target).toBe('dmo:OrderItem_DMO__dlm');
    expect(mapping?.fieldLinks.length).toBeGreaterThan(2);
    expect(mapping?.fieldLinks[0]).toMatchObject({ sourceField: 'Id', targetField: 'Id' });
    expect(mapping?.detail).toContain('field mappings');

    const inferred = graph.edges.find((edge) => edge.id === 'relationship:order-account');
    expect(inferred?.confidence).toBe('derived');
    expect(inferred?.relationshipCertainty).toBe('inferred');
    expect(inferred?.detail).toContain('Not a source fact');
    const confirmed = graph.edges.find((edge) => edge.id === 'relationship:order-item-order');
    expect(confirmed?.confidence).toBe('source');
    expect(confirmed?.relationshipCertainty).toBe('confirmed');
  });

  it('keeps source relationship status explicit instead of deriving it', () => {
    const inventory = cloneDemo();
    const relationship = inventory.relationships[0]!;
    relationship.status = 'ACTIVE';
    relationship.targetField = 'Id';
    const graph = buildLineageGraph(inventory);
    const edge = graph.edges.find((candidate) => candidate.id === `relationship:${relationship.id}`);

    expect(edge?.relationshipStatus).toBe('ACTIVE');
    expect(edge?.detail).toContain('status ACTIVE');
    expect(edge?.fieldLinks[0]).toMatchObject({ targetField: 'Id', transformation: null });
  });

  it('carries structured cardinality on relationship edges only', () => {
    const inventory = cloneDemo();
    const relationship = inventory.relationships[0]!;
    relationship.cardinality = 'ManyToOne';
    const graph = buildLineageGraph(inventory);
    const edge = graph.edges.find((candidate) => candidate.id === `relationship:${relationship.id}`);

    expect(edge?.cardinality).toEqual({ canonical: 'N:1', raw: 'ManyToOne' });
    expect(edge?.detail).toContain('Cardinality N:1');
    expect(edge?.detail).not.toContain('ManyToOne');

    const mapping = graph.edges.find((candidate) => candidate.kind === 'mapping');
    expect(mapping?.cardinality).toBeNull();

    relationship.cardinality = null;
    const without = buildLineageGraph(inventory)
      .edges.find((candidate) => candidate.id === `relationship:${relationship.id}`);
    expect(without?.cardinality).toEqual({ canonical: null, raw: null });
    expect(without?.detail).toContain('Cardinality not provided');
  });

  it('connects Calculated Insights to their DMO sources and gaps missing ones', () => {
    const graph = buildLineageGraph(demoInventory);
    const score = graph.nodes.find((node) => node.kind === 'insight' && node.apiName === 'Account_Engagement_Score');
    expect(score).toBeDefined();

    const scoreEdges = graph.edges.filter((edge) => edge.kind === 'insight-input' && edge.target === score!.id);
    expect(scoreEdges.map((edge) => edge.source).sort()).toEqual(['dmo:Account_DMO__dlm', 'dmo:Contact_DMO__dlm']);
    expect(scoreEdges.every((edge) => edge.confidence === 'source' && edge.cardinality === null)).toBe(true);

    const risk = graph.nodes.find((node) => node.apiName === 'Credit_Limit_Risk')!;
    const riskEdges = graph.edges.filter((edge) => edge.kind === 'insight-input' && edge.target === risk.id);
    expect(riskEdges).toHaveLength(1);
    expect(riskEdges[0]).toMatchObject({ source: 'external:object:Missing_Source_DMO__dlm', confidence: 'missing' });
    expect(graph.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Unresolved OBJECT: Missing_Source_DMO__dlm',
        focusNodeId: 'external:object:Missing_Source_DMO__dlm',
      }),
    ]));
  });

  it('serializes structured cardinality in the lineage JSON export', () => {
    const inventory = cloneDemo();
    inventory.relationships[0]!.cardinality = 'OneToOne';
    const parsed = JSON.parse(exportLineageJson(buildLineageGraph(inventory))) as {
      edges: Array<{ kind: string; cardinality?: unknown }>;
    };
    const edge = parsed.edges.find((candidate) => candidate.kind === 'relationship');
    expect(edge?.cardinality).toEqual({ canonical: '1:1', raw: 'OneToOne' });
  });

  it('labels unresolved transform outputs as OBJECT instead of guessing DLO or DMO', () => {
    const inventory = cloneDemo();
    inventory.dataTransforms[0]!.outputs = ['Missing_Output__dlm'];
    inventory.dataTransforms[0]!.inputs = ['Missing_Input__dlm'];
    const graph = buildLineageGraph(inventory);
    const external = graph.nodes.find((node) => node.apiName === 'Missing_Output__dlm');

    expect(external?.kind).toBe('external');
    expect(external?.expectedKind).toBeNull();
    expect(external?.id).toBe('external:object:Missing_Output__dlm');
    expect(external?.subtitle).toContain('Referenced object not in this snapshot');
    // Gap labels name the missing object itself, for both missing outputs
    // (target side) and missing inputs (source side), with no id prefix echo.
    expect(graph.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Unresolved OBJECT: Missing_Output__dlm',
        focusNodeId: 'external:object:Missing_Output__dlm',
      }),
      expect.objectContaining({
        label: 'Unresolved OBJECT: Missing_Input__dlm',
        focusNodeId: 'external:object:Missing_Input__dlm',
      }),
    ]));
  });

  it('does not echo the source join field as a target field when none was supplied', () => {
    const inventory = cloneDemo();
    const relationship = inventory.relationships[0]!;
    relationship.targetField = null;
    const graph = buildLineageGraph(inventory);
    const edge = graph.edges.find((candidate) => candidate.id === `relationship:${relationship.id}`);

    expect(edge?.fieldLinks).toHaveLength(0);
  });

  it('shows unresolved references and orphan objects as gaps instead of dropping them', () => {
    const inventory = cloneDemo();
    inventory.dataStreams.push({
      apiName: 'Ghost_Stream',
      label: 'Ghost Stream',
      sourceConnector: 'Ghost Connector',
      targetDlo: 'Missing_DLO__dll',
      status: 'Active',
      refreshMetadata: null,
      provenance: demoInventory.dataStreams[0]!.provenance,
    });
    inventory.dlos.push({
      apiName: 'Unused_DLO__dll',
      label: 'Unused DLO',
      category: null,
      dataSpace: 'default',
      source: null,
      fields: [],
      provenance: demoInventory.dlos[0]!.provenance,
    });

    const graph = buildLineageGraph(inventory);
    const external = graph.nodes.find((node) => node.kind === 'external');
    expect(external?.apiName).toBe('Missing_DLO__dll');
    expect(external?.unresolved).toBe(true);
    expect(graph.edges.some((edge) => edge.confidence === 'missing' && edge.target === external?.id)).toBe(true);
    expect(graph.gaps.some((gap) => gap.kind === 'missing-reference' && gap.severity === 'warning')).toBe(true);
    expect(graph.gaps.some((gap) => gap.kind === 'orphan' && gap.label.includes('Unused DLO'))).toBe(true);
  });

  it('reports a stream with no target object', () => {
    const inventory = cloneDemo();
    inventory.dataStreams = inventory.dataStreams.filter((stream) => stream.apiName !== 'Accounts_Stream');
    const graph = buildLineageGraph(inventory);
    expect(graph.gaps.some((gap) => gap.kind === 'missing-target')).toBe(false);

    const untargeted = cloneDemo();
    untargeted.dataStreams[0]!.targetDlo = null;
    const untargetedGraph = buildLineageGraph(untargeted);
    expect(untargetedGraph.gaps.some((gap) =>
      gap.kind === 'missing-target' && gap.focusNodeId === 'stream:Accounts_Stream')).toBe(true);
  });

  it('filters by step kind, link confidence, and Data Space', () => {
    const graph = buildLineageGraph(demoInventory);
    const withoutTransforms = filterLineageGraph(graph, {
      kinds: graph.nodes.filter((node) => node.kind !== 'transform').map((node) => node.kind),
    });
    expect(withoutTransforms.nodes.some((node) => node.kind === 'transform')).toBe(false);
    expect(withoutTransforms.edges.some((edge) => edge.kind === 'transform-input')).toBe(false);

    const derivedOnly = filterLineageGraph(graph, { confidences: ['derived'] });
    expect(derivedOnly.edges.length).toBeGreaterThan(0);
    expect(derivedOnly.edges.every((edge) => edge.confidence === 'derived')).toBe(true);
    expect(derivedOnly.nodes.every((node) => node.degree > 0 || derivedOnly.edges.some((edge) =>
      edge.source === node.id || edge.target === node.id))).toBe(true);

    const sales = filterLineageGraph(graph, { dataSpace: 'sales_space' });
    const account = sales.nodes.find((node) => node.id === 'dlo:Account_DLO__dll');
    const webClick = sales.nodes.find((node) => node.id === 'dlo:WebClick_DLO__dll');
    expect(account).toBeUndefined();
    expect(webClick?.dataSpace).toBe('sales_space');
    // Connector and stream steps remain for context because they have no Data Space.
    expect(sales.nodes.some((node) => node.kind === 'connector')).toBe(true);
  });

  it('traces upstream and downstream paths from a selected step', () => {
    const graph = buildLineageGraph(demoInventory);
    const upstream = lineageNeighborhood(graph, 'dlo:Order_DLO__dll', 'upstream');
    expect(upstream.nodes.has('stream:Orders_Stream')).toBe(true);
    expect(upstream.nodes.has('connector:Salesforce CRM')).toBe(true);
    expect(upstream.nodes.has('dmo:Order_DMO__dlm')).toBe(false);
    expect(upstream.upstreamCount).toBeGreaterThan(0);
    expect(upstream.downstreamCount).toBe(0);

    const downstream = lineageNeighborhood(graph, 'dlo:Order_DLO__dll', 'downstream');
    expect(downstream.nodes.has('dmo:Order_DMO__dlm')).toBe(true);
    expect(downstream.nodes.has('transform:Enrich_Order_Items__dtm')).toBe(true);
    expect(downstream.nodes.has('stream:Orders_Stream')).toBe(false);

    const both = lineageNeighborhood(graph, 'dlo:Order_DLO__dll', 'both');
    expect(both.nodes.has('connector:Salesforce CRM')).toBe(true);
    expect(both.nodes.has('dmo:Order_DMO__dlm')).toBe(true);
    expect(both.edges.size).toBeGreaterThan(upstream.edges.size);
  });
});

describe('lineage exports', () => {
  it('lays out themed stages deterministically', () => {
    const graph = buildLineageGraph(demoInventory);
    const leftToRight = buildLineageSvgLayout(graph, 'LR');
    const again = buildLineageSvgLayout(graph, 'LR');
    expect(leftToRight.columns.map((column) => column.label)).toEqual([
      'Source systems',
      'Data Streams',
      'Data Lake Objects',
      'Data Transforms',
      'Data Model Objects',
      'Calculated Insights',
      'Missing references',
    ]);
    expect(leftToRight.nodes).toHaveLength(34);
    expect(leftToRight.edges).toHaveLength(49);
    expect(leftToRight.nodes[0]?.x).toBe(again.nodes[0]?.x);
    expect(buildLineageSvgLayout(graph, 'TB').columns[1]!.offset).toBeGreaterThan(
      buildLineageSvgLayout(graph, 'TB').columns[0]!.offset,
    );
  });

  it('exports an accessible SVG with confidence styling and escaped text', () => {
    const inventory = cloneDemo();
    inventory.dataStreams.push({
      ...inventory.dataStreams[0]!,
      apiName: 'Amp_Stream',
      label: 'R&D & Co Stream',
      targetDlo: null,
    });
    const svg = exportLineageSvg(buildLineageGraph(inventory), palette, 'LR');
    expect(svg).toContain('<title>demo-uat — Data 360 lineage</title>');
    expect(svg).toContain('Source systems');
    expect(svg).toContain('R&amp;D &amp; Co Stream');
    expect(svg).toContain('stroke-dasharray="7 5"');
    expect(svg).toContain('stroke-dasharray="2 4"');
    expect(svg).toContain('Named in metadata');
    expect(svg).toContain('Missing reference');
    expect(svg.trimEnd().endsWith('</svg>')).toBe(true);
  });

  it('exports a portable Mermaid flowchart with grounded and derived links', () => {
    const mermaid = exportLineageMermaid(buildLineageGraph(demoInventory), 'LR');
    expect(mermaid).toContain('flowchart LR');
    expect(mermaid).toContain('accTitle: Data lineage for demo-uat');
    expect(mermaid).toContain('subgraph dlo["Data Lake Objects"]');
    expect(mermaid).toContain('-->|"ingests"|');
    expect(mermaid).toContain('-.->|"derived:');
    expect(mermaid).not.toContain('undefined');
    expect(mermaid).toMatch(/n\d+ -->\|"source system"\| n\d+/);
  });

  it('exports review-friendly Markdown with explicit certainty semantics', () => {
    const markdown = exportLineageMarkdown(buildLineageGraph(demoInventory));
    expect(markdown).toContain('# Data lineage — demo-uat');
    expect(markdown).toContain('DCAT does not infer lineage from similar names');
    expect(markdown).toContain('| Source systems | 3 |');
    expect(markdown).toContain('| Named in metadata');
    expect(markdown).toContain('not a source fact');
    expect(markdown).toContain('## Integrity gaps');
    // The demo deliberately names one missing insight source.
    expect(markdown).toContain('Missing_Source_DMO__dlm');
    expect(markdown).not.toContain('No unresolved references or unconnected objects in this view.');
  });

  it('escapes Markdown characters in gap details', () => {
    const inventory = cloneDemo();
    inventory.dataStreams[0]!.targetDlo = null;
    inventory.dataStreams[0]!.label = 'A | B';
    const markdown = exportLineageMarkdown(buildLineageGraph(inventory));
    expect(markdown).toContain('A \\| B');
    expect(markdown).toContain('| warning |');
  });

  it('exports a machine-readable graph without raw metadata payloads', () => {
    const json = exportLineageJson(buildLineageGraph(demoInventory));
    const parsed: unknown = JSON.parse(json);
    const graph = parsed as {
      org: { alias: string; mode: string };
      stages: { kind: string; label: string }[];
      nodes: Record<string, unknown>[];
      edges: unknown[];
      gaps: unknown[];
    };
    expect(graph.org).toMatchObject({ alias: 'demo-uat', mode: 'demo' });
    expect(graph.stages[0]).toEqual({ kind: 'connector', label: 'Source systems' });
    expect(graph.nodes).toHaveLength(34);
    expect(graph.nodes[0]).not.toHaveProperty('entity');
    expect(graph.edges).toHaveLength(49);
    expect(graph.gaps).toHaveLength(1);
  });
});
