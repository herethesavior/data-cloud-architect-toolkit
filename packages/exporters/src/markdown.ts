import type { InventorySnapshot } from '@dcat/core';
import { normalizeCardinality } from '@dcat/core';

function cardinalityCell(raw: string | null | undefined): string {
  const normalized = normalizeCardinality(raw);
  if (normalized.canonical) {
    return normalized.raw && normalized.raw !== normalized.canonical
      ? `${normalized.canonical} (${normalized.raw})`
      : normalized.canonical;
  }
  return normalized.raw ? `Unrecognised (raw: ${normalized.raw})` : 'Not provided';
}

export function mdCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  // Backslash first: escaping only the pipe turns a literal `\|` into an
  // escaped backslash plus a real column delimiter. CR is a line ending too,
  // and raw `<` would let org-controlled labels inject HTML into renderers.
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/</g, '&lt;')
    // Brackets/backticks would let org-controlled labels inject Markdown
    // links, images, or code spans into exported reports.
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/`/g, '\\`');
}

export function mdTable(headers: string[], rows: (string | number | boolean | null | undefined)[][]): string {
  const divider = headers.map(() => '---').join(' | ');
  return [
    `| ${headers.join(' | ')} |`,
    `| ${divider} |`,
    ...rows.map((row) => `| ${row.map(mdCell).join(' | ')} |`),
  ].join('\n');
}

/** Escape a free-text value interpolated outside a table cell (title/quote lines). */
function mdText(value: string | null | undefined): string {
  if (!value) return '';
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/`/g, '\\`');
}

export function exportInventoryMarkdown(inventory: InventorySnapshot): string {
  const sections: string[] = [
    `# ${mdText(inventory.org.alias)} — Data 360 inventory`,
    '',
    `> ${inventory.mode === 'demo' ? 'Demo fixture' : 'Live metadata'} · API version ${mdText(inventory.apiVersion ?? 'unknown')} · Generated ${mdText(inventory.generatedAt)}`,
    '',
    '## Summary',
    '',
    mdTable(
      ['Family', 'Count'],
      [
        ['Data Spaces', inventory.dataSpaces.length],
        ['Data Lake Objects', inventory.dlos.length],
        ['Data Model Objects', inventory.dmos.length],
        ['Mappings', inventory.mappings.length],
        ['Data Streams', inventory.dataStreams.length],
        ['Transforms', inventory.dataTransforms.length],
        ['Calculated Insights', (inventory.calculatedInsights ?? []).length],
        ['Segments', (inventory.segments ?? []).length],
        ['Activations', (inventory.activations ?? []).length],
        ['Activation Targets', (inventory.activationTargets ?? []).length],
        ['Identity Resolutions', (inventory.identityResolutions ?? []).length],
        ['Data Graphs', (inventory.dataGraphs ?? []).length],
        ['Data Actions', (inventory.dataActions ?? []).length],
        ['Data Action Targets', (inventory.dataActionTargets ?? []).length],
        ['Relationships', inventory.relationships.length],
      ],
    ),
    '',
    '## Data Spaces',
    '',
    mdTable(
      ['API name', 'Label', 'Default', 'Description'],
      inventory.dataSpaces.map((space) => [space.apiName, space.label, space.isDefault ? 'Yes' : 'No', space.description]),
    ),
    '',
    '## Data Lake Objects',
    '',
    mdTable(
      ['API name', 'Label', 'Data space', 'Fields'],
      inventory.dlos.map((object) => [object.apiName, object.label, object.dataSpace, object.fields.length]),
    ),
    '',
    '## Data Model Objects',
    '',
    mdTable(
      ['API name', 'Label', 'Data space', 'Custom', 'Fields'],
      inventory.dmos.map((object) => [object.apiName, object.label, object.dataSpace, object.isCustom ? 'Yes' : 'No', object.fields.length]),
    ),
    '',
    '## Mappings',
    '',
    mdTable(
      ['Name', 'Source', 'Target', 'Field mappings'],
      inventory.mappings.map((mapping) => [
        mapping.apiName,
        mapping.sourceObject,
        mapping.targetObject,
        mapping.fieldMappings.length,
      ]),
    ),
    '',
    '## Field reference',
    '',
    mdTable(
      ['Object', 'Type', 'Field', 'Data type', 'Primary key'],
      [
        ...inventory.dlos.flatMap((object) =>
          object.fields.map((field) => [object.apiName, 'DLO', field.apiName, field.dataType, field.isPrimaryKey ? 'Yes' : 'No']),
        ),
        ...inventory.dmos.flatMap((object) =>
          object.fields.map((field) => [object.apiName, 'DMO', field.apiName, field.dataType, field.isPrimaryKey ? 'Yes' : 'No']),
        ),
      ],
    ),
    '',
    '## Relationships',
    '',
    mdTable(
      ['Source', 'Target', 'Field', 'Cardinality', 'Certainty'],
      inventory.relationships.map((relationship) => [
        relationship.source,
        relationship.target,
        relationship.label,
        cardinalityCell(relationship.cardinality),
        relationship.certainty,
      ]),
    ),
    '',
    '## Calculated Insights',
    '',
    mdTable(
      ['API name', 'Label', 'Data space', 'Status', 'Sources'],
      (inventory.calculatedInsights ?? []).map((insight) => [
        insight.apiName, insight.label, insight.dataSpace, insight.status, insight.sources.join(', '),
      ]),
    ),
    '',
    '## Segments',
    '',
    mdTable(
      ['API name', 'Label', 'Data space', 'Status', 'Built on', 'Membership table'],
      (inventory.segments ?? []).map((segment) => [
        segment.apiName, segment.displayName, segment.dataSpace, segment.segmentStatus,
        segment.segmentOnApiName, segment.segmentMembershipTable,
      ]),
    ),
    '',
    '## Activations',
    '',
    mdTable(
      ['Name', 'Developer name', 'Data space', 'Status', 'Segment', 'Target'],
      (inventory.activations ?? []).map((activation) => [
        activation.name, activation.developerName, activation.dataSpaceName, activation.status,
        activation.segmentApiName, activation.activationTargetName,
      ]),
    ),
    '',
    '## Activation Targets',
    '',
    mdTable(
      ['Name', 'Platform', 'Type', 'Data space', 'Status'],
      (inventory.activationTargets ?? []).map((target) => [
        target.name, target.platformName, target.platformType, target.dataSpaceName, target.status,
      ]),
    ),
    '',
    '## Identity Resolutions',
    '',
    mdTable(
      ['Ruleset', 'Label', 'Data space', 'Status', 'Primary object', 'Unified DMOs'],
      (inventory.identityResolutions ?? []).map((ruleset) => [
        ruleset.rulesetId ?? ruleset.id, ruleset.label, ruleset.dataSpaceName, ruleset.rulesetStatus,
        ruleset.objectApiName,
        ruleset.reconciliationRules.map((rule) => rule.unifiedDmoName).filter(Boolean).join(', '),
      ]),
    ),
    '',
    '## Data Graphs',
    '',
    mdTable(
      ['Developer name', 'Data space', 'Status', 'Primary object', 'Member DMO', 'Related objects'],
      (inventory.dataGraphs ?? []).map((graph) => [
        graph.developerName, graph.dataspaceName, graph.status, graph.primaryObjectName,
        graph.memberDmoName, graph.relatedObjectNames.join(', '),
      ]),
    ),
    '',
    '## Data Actions',
    '',
    mdTable(
      ['Developer name', 'Label', 'Data space', 'Status', 'Sources', 'Data graphs', 'Targets'],
      (inventory.dataActions ?? []).map((action) => [
        action.developerName, action.label, action.dataSpace, action.dataActionStatus,
        action.sources.map((source) => source.objectName).filter(Boolean).join(', '),
        action.dataGraphNames.join(', '), action.targetNames.join(', '),
      ]),
    ),
    '',
    '## Data Action Targets',
    '',
    mdTable(
      ['API name', 'Label', 'Type', 'Status'],
      (inventory.dataActionTargets ?? []).map((target) => [
        target.apiName, target.label, target.type, target.status,
      ]),
    ),
    '',
    'N:1 reads source → target: many source rows per one target row.',
    '',
    '## Retrieval notes',
    '',
    mdTable(
      ['Family', 'Status', 'Items', 'Message'],
      inventory.capabilities.map((capability) => [
        capability.family,
        capability.status,
        capability.itemCount,
        capability.message,
      ]),
    ),
  ];

  if (inventory.warnings.length > 0) {
    sections.push('', '## Warnings', '', mdTable(
      ['Family', 'Severity', 'Message'],
      inventory.warnings.map((warning) => [warning.family, warning.severity, warning.message]),
    ));
  }

  sections.push('', '---', '', 'Metadata can reveal internal architecture. Review before sharing.', '');
  return sections.join('\n');
}
