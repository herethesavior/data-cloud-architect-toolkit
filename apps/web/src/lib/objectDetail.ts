import type { DataLakeObject, DataModelObject, DataStream, InventorySnapshot, RelationshipEdge } from '@dcat/core';
import { sameName } from './inventory.ts';

export type ExplorerObject = DataLakeObject | DataModelObject;
export type ExplorerKind = 'dlo' | 'dmo';

/**
 * Request from search or a cross-family link to open a specific item after
 * navigation. `apiName` holds the native key for the target explorer: an object
 * or stream API name, a mapping key, a relationship id, or a lineage node/edge id.
 */
export type FocusKind =
  | ExplorerKind
  | 'data-space'
  | 'stream'
  | 'transform'
  | 'mapping'
  | 'relationship'
  | 'insight'
  | 'segment'
  | 'activation'
  | 'activation-target'
  | 'identity-resolution'
  | 'data-graph'
  | 'data-action'
  | 'data-action-target'
  | 'lineage-node'
  | 'lineage-edge';

export interface FocusObject {
  kind: FocusKind;
  apiName: string;
}

export interface ObjectLinks {
  mappings: InventorySnapshot['mappings'];
  relationships: RelationshipEdge[];
  streams: DataStream[];
}

/** Linkages are derived only from fields present in the current snapshot. */
export function objectLinks(inventory: InventorySnapshot, object: ExplorerObject): ObjectLinks {
  const apiName = object.apiName;
  return {
    mappings: inventory.mappings.filter(
      (mapping) => sameName(mapping.sourceObject, apiName) || sameName(mapping.targetObject, apiName),
    ),
    relationships: inventory.relationships.filter(
      (edge) => sameName(edge.source, apiName) || sameName(edge.target, apiName),
    ),
    streams: inventory.dataStreams.filter((stream) => sameName(stream.targetDlo, apiName)),
  };
}

/** Category text for a list row; a custom DMO keeps its real category. */
export function objectCategory(object: ExplorerObject, kind: ExplorerKind): string {
  if (kind === 'dmo') {
    const custom = 'isCustom' in object && object.isCustom;
    return [object.category ?? 'DMO', custom ? 'Custom' : null].filter(Boolean).join(' · ');
  }
  return 'source' in object ? object.source ?? object.category ?? '—' : '—';
}

/** Inline markdown text: one line, never raw HTML from org-controlled names. */
function mdText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, ' ').replace(/</g, '&lt;');
}

/** Code-span content: backticks and line breaks would break out of the span. */
function mdCode(value: string): string {
  return value.replace(/`/g, "'").replace(/\r\n|\r|\n/g, ' ');
}

/** A sanitized, user-initiated summary. Never includes session or credential data. */
export function objectMarkdown(object: ExplorerObject, kind: ExplorerKind, links: ObjectLinks): string {
  const lines = [
    `# ${mdText(object.label ?? object.apiName)}`,
    '',
    `- Type: ${kind.toUpperCase()}`,
    `- API name: \`${mdCode(object.apiName)}\``,
    `- Data space: ${object.dataSpace ? mdText(object.dataSpace) : 'Not recorded'}`,
    `- Fields: ${object.fields.length}`,
    `- Mappings: ${links.mappings.length}`,
    `- Relationships: ${links.relationships.length}`,
    `- Streams: ${links.streams.length}`,
    '',
    '## Fields',
    ...object.fields.map((field) => {
      const detail = [field.label, field.description].filter(Boolean).map((part) => mdText(String(part))).join(' — ');
      return `- \`${mdCode(field.apiName)}\`${detail ? ` — ${detail}` : ''}`;
    }),
  ];
  return `${lines.join('\n')}\n`;
}
