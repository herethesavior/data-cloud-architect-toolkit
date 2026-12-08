import type { InventorySnapshot } from '@dcat/core';
import type { IconName } from '../components/Icon.tsx';
import { matchesQuery } from './inventory.ts';
import { streamSearchValues } from './streamDetail.ts';

export type CommandResultKind = 'data-space' | 'dlo' | 'dmo' | 'stream' | 'mapping' | 'transform' | 'insight' | 'segment' | 'activation' | 'activation-target' | 'identity-resolution' | 'data-graph' | 'data-action' | 'data-action-target';

export interface CommandResult {
  id: string;
  kind: CommandResultKind;
  typeLabel: string;
  label: string;
  apiName: string;
  dataSpace: string | null;
  icon: IconName;
  raw: unknown;
  searchText?: string;
}

export const COMMAND_RESULT_LIMIT = 20;

/** Inventory-derived search index; nothing is fetched from an arbitrary URL. */
export function buildCommandResults(inventory: InventorySnapshot | null): CommandResult[] {
  if (!inventory) return [];
  return [
    ...inventory.dataSpaces.map<CommandResult>((space) => ({
      id: `space:${space.apiName}`,
      kind: 'data-space',
      typeLabel: 'Data Space',
      label: space.label ?? space.apiName,
      apiName: space.apiName,
      dataSpace: null,
      icon: 'layers',
      raw: space,
    })),
    ...inventory.dlos.map<CommandResult>((object) => ({
      id: `dlo:${object.apiName}`,
      kind: 'dlo',
      typeLabel: 'DLO',
      label: object.label ?? object.apiName,
      apiName: object.apiName,
      dataSpace: object.dataSpace ?? null,
      icon: 'database',
      raw: object,
    })),
    ...inventory.dmos.map<CommandResult>((object) => ({
      id: `dmo:${object.apiName}`,
      kind: 'dmo',
      typeLabel: 'DMO',
      label: object.label ?? object.apiName,
      apiName: object.apiName,
      dataSpace: object.dataSpace ?? null,
      icon: 'cube',
      raw: object,
    })),
    ...inventory.dataStreams.map<CommandResult>((stream) => ({
      id: `stream:${stream.apiName}`,
      kind: 'stream',
      typeLabel: 'Data Stream',
      label: stream.label ?? stream.apiName,
      apiName: stream.apiName,
      dataSpace: null,
      icon: 'plug',
      raw: stream,
      searchText: streamSearchValues(inventory, stream).join(' '),
    })),
    ...inventory.mappings.map<CommandResult>((mapping) => ({
      id: `mapping:${mapping.apiName ?? `${mapping.sourceObject}-${mapping.targetObject}`}`,
      kind: 'mapping',
      typeLabel: 'Mapping',
      label: `${mapping.sourceObject} → ${mapping.targetObject}`,
      apiName: mapping.apiName ?? mapping.sourceObject,
      dataSpace: null,
      icon: 'route',
      raw: mapping,
    })),
    ...inventory.dataTransforms.map<CommandResult>((transform) => ({
      id: `transform:${transform.apiName}`,
      kind: 'transform',
      typeLabel: 'Data Transform',
      label: transform.label ?? transform.apiName,
      apiName: transform.apiName,
      dataSpace: null,
      icon: 'sparkles',
      raw: transform,
    })),
    ...(inventory.calculatedInsights ?? []).map<CommandResult>((insight) => ({
      id: `insight:${insight.apiName}`,
      kind: 'insight',
      typeLabel: 'Calculated Insight',
      label: insight.label ?? insight.apiName,
      apiName: insight.apiName,
      dataSpace: insight.dataSpace ?? null,
      icon: 'sparkles',
      raw: insight,
    })),
    ...(inventory.segments ?? []).map<CommandResult>((segment) => ({
      id: `segment:${segment.apiName}`,
      kind: 'segment',
      typeLabel: 'Segment',
      label: segment.displayName ?? segment.apiName,
      apiName: segment.apiName,
      dataSpace: segment.dataSpace ?? null,
      icon: 'layers',
      raw: segment,
    })),
    ...(inventory.activations ?? []).map<CommandResult>((activation) => {
      const apiName = activation.developerName ?? activation.name ?? activation.id ?? 'activation';
      return {
        id: `activation:${apiName}`,
        kind: 'activation' as const,
        typeLabel: 'Activation',
        label: activation.name ?? apiName,
        apiName,
        dataSpace: activation.dataSpaceName ?? null,
        icon: 'stream' as const,
        raw: activation,
      };
    }),
    ...(inventory.activationTargets ?? []).map<CommandResult>((target) => {
      const apiName = target.name ?? target.id ?? 'activation-target';
      return {
        id: `activation-target:${apiName}`,
        kind: 'activation-target' as const,
        typeLabel: 'Activation Target',
        label: target.name ?? apiName,
        apiName,
        dataSpace: target.dataSpaceName ?? null,
        icon: 'plug' as const,
        raw: target,
      };
    }),
    ...(inventory.identityResolutions ?? []).map<CommandResult>((ruleset) => {
      const apiName = ruleset.rulesetId ?? ruleset.id ?? ruleset.label ?? 'identity-resolution';
      return {
        id: `identity-resolution:${apiName}`,
        kind: 'identity-resolution' as const,
        typeLabel: 'Identity Resolution',
        label: ruleset.label ?? apiName,
        apiName,
        dataSpace: ruleset.dataSpaceName ?? null,
        icon: 'graph' as const,
        raw: ruleset,
      };
    }),
    ...(inventory.dataGraphs ?? []).map<CommandResult>((graph) => ({
      id: `data-graph:${graph.developerName}`,
      kind: 'data-graph' as const,
      typeLabel: 'Data Graph',
      label: graph.developerName,
      apiName: graph.developerName,
      dataSpace: graph.dataspaceName ?? null,
      icon: 'graph' as const,
      raw: graph,
    })),
    ...(inventory.dataActions ?? []).map<CommandResult>((action) => ({
      id: `data-action:${action.developerName}`,
      kind: 'data-action' as const,
      typeLabel: 'Data Action',
      label: action.label ?? action.developerName,
      apiName: action.developerName,
      dataSpace: action.dataSpace ?? null,
      icon: 'sparkles' as const,
      raw: action,
    })),
    ...(inventory.dataActionTargets ?? []).map<CommandResult>((target) => ({
      id: `data-action-target:${target.apiName}`,
      kind: 'data-action-target' as const,
      typeLabel: 'Data Action Target',
      label: target.label ?? target.apiName,
      apiName: target.apiName,
      dataSpace: null,
      icon: 'plug' as const,
      raw: target,
    })),
  ];
}

export function filterCommandResults(results: CommandResult[], query: string): CommandResult[] {
  if (!query.trim()) return results.slice(0, COMMAND_RESULT_LIMIT);
  return results
    .filter((result) => matchesQuery(query, [
      result.typeLabel,
      result.label,
      result.apiName,
      result.dataSpace ?? '',
      result.searchText ?? '',
    ]))
    .slice(0, COMMAND_RESULT_LIMIT);
}

export interface CommandResultDetail {
  label: string;
  value: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** Detail-only results get a compact, read-only summary before the raw metadata. */
export function commandResultDetails(result: CommandResult): CommandResultDetail[] {
  const raw = asRecord(result.raw);
  const provenance = asRecord(raw.provenance);
  const details: CommandResultDetail[] = [];

  if (result.kind === 'data-space') {
    const description = text(raw.description);
    if (description) details.push({ label: 'Description', value: description });
    details.push({ label: 'Default space', value: raw.isDefault === true ? 'Yes' : 'No' });
  } else if (result.kind === 'stream') {
    const rawType = text(raw.sourceConnector);
    const sourceLabel = text(raw.sourceConnectorLabel) ?? rawType;
    if (sourceLabel) details.push({ label: 'Source connector', value: sourceLabel });
    if (sourceLabel && rawType && sourceLabel !== rawType) {
      details.push({ label: 'Connector type', value: rawType });
    }
    const connection = text(raw.sourceConnectionLabel) ?? text(raw.sourceConnectionName) ?? text(raw.sourceDataSource);
    if (connection) details.push({ label: 'Configured connection', value: connection });
    for (const [label, key] of [
      ['Target DLO', 'targetDlo'],
      ['Status', 'status'],
      ['Refresh', 'refreshMetadata'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
  } else if (result.kind === 'mapping') {
    details.push({ label: 'Source object', value: text(raw.sourceObject) ?? '—' });
    details.push({ label: 'Target object', value: text(raw.targetObject) ?? '—' });
    details.push({ label: 'Field mappings', value: String(Array.isArray(raw.fieldMappings) ? raw.fieldMappings.length : 0) });
  } else if (result.kind === 'insight') {
    for (const [label, key] of [
      ['Status', 'status'],
      ['Last run status', 'lastRunStatus'],
      ['Sources', 'sources'],
    ] as const) {
      const value = raw[key];
      const textValue = Array.isArray(value) ? value.map((entry) => text(entry)).filter(Boolean).join(', ') : text(value);
      if (textValue) details.push({ label, value: textValue });
    }
  } else if (result.kind === 'segment') {
    for (const [label, key] of [
      ['Status', 'segmentStatus'],
      ['Publish status', 'publishStatus'],
      ['Built on', 'segmentOnApiName'],
      ['Description', 'description'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
  } else if (result.kind === 'activation') {
    for (const [label, key] of [
      ['Status', 'status'],
      ['Segment', 'segmentApiName'],
      ['Target', 'activationTargetName'],
      ['Data Space', 'dataSpaceName'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
  } else if (result.kind === 'activation-target') {
    for (const [label, key] of [
      ['Status', 'status'],
      ['Platform', 'platformName'],
      ['Platform type', 'platformType'],
      ['Description', 'description'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
  } else if (result.kind === 'identity-resolution') {
    for (const [label, key] of [
      ['Status', 'rulesetStatus'],
      ['Primary object', 'objectApiName'],
      ['Secondary DMO', 'secondaryDmo'],
      ['Data Space', 'dataSpaceName'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
    const rules = Array.isArray(raw.reconciliationRules) ? raw.reconciliationRules : [];
    const unified = rules
      .map((rule) => text(asRecord(rule).unifiedDmoName))
      .filter(Boolean)
      .join(', ');
    if (unified) details.push({ label: 'Unified DMO', value: unified });
  } else if (result.kind === 'data-graph') {
    for (const [label, key] of [
      ['Status', 'status'],
      ['Primary object', 'primaryObjectName'],
      ['Member DMO', 'memberDmoName'],
      ['Data Space', 'dataspaceName'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
  } else if (result.kind === 'data-action') {
    for (const [label, key] of [
      ['Status', 'dataActionStatus'],
      ['Data Space', 'dataSpace'],
      ['Description', 'description'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
    const sources = Array.isArray(raw.sources) ? raw.sources : [];
    const sourceNames = sources.map((source) => text(asRecord(source).objectName)).filter(Boolean).join(', ');
    if (sourceNames) details.push({ label: 'Sources', value: sourceNames });
  } else if (result.kind === 'data-action-target') {
    for (const [label, key] of [
      ['Status', 'status'],
      ['Type', 'type'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
  } else if (result.kind === 'transform') {
    for (const [label, key] of [
      ['Transform type', 'type'],
      ['Transform status', 'status'],
      ['Last run status', 'lastRunStatus'],
      ['Description', 'description'],
    ] as const) {
      const value = text(raw[key]);
      if (value) details.push({ label, value });
    }
  }

  const endpoint = text(provenance.sourceEndpoint);
  const confidence = text(provenance.confidence);
  if (endpoint) details.push({ label: 'Source endpoint', value: endpoint });
  if (confidence) details.push({ label: 'Confidence', value: confidence });
  return details;
}
