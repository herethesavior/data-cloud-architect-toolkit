import type { InventorySnapshot } from '@dcat/core';
import type { IconName } from '../components/Icon.tsx';
import { matchesQuery } from './inventory.ts';
import { mappingFocusKey } from './focusLink.ts';
import { streamRowKey, streamSearchValues } from './streamDetail.ts';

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
      // Row key, not the plain API name: duplicate stream names from
      // different connectors/targets must stay distinct results (and keys).
      id: `stream:${streamRowKey(stream)}`,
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
      id: `mapping:${mappingFocusKey(mapping)}`,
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

/** Lower rank wins; exact names must survive the result cap. */
function commandResultRank(result: CommandResult, needle: string): number {
  const apiName = result.apiName.toLowerCase();
  const label = result.label.toLowerCase();
  if (apiName === needle) return 0;
  if (apiName.startsWith(needle)) return 1;
  if (label.startsWith(needle)) return 2;
  if (apiName.includes(needle)) return 3;
  if (label.includes(needle)) return 4;
  return 5;
}

export function filterCommandResults(results: CommandResult[], query: string): CommandResult[] {
  if (!query.trim()) return results.slice(0, COMMAND_RESULT_LIMIT);
  const needle = query.trim().toLowerCase();
  return results
    .map((result, index) => ({ result, index }))
    .filter(({ result }) => matchesQuery(query, [
      result.typeLabel,
      result.label,
      result.apiName,
      result.dataSpace ?? '',
      result.searchText ?? '',
    ]))
    // Rank before capping: build order is family-major, so an exact match in
    // a later family would otherwise be squeezed out by earlier families.
    .sort((left, right) => commandResultRank(left.result, needle) - commandResultRank(right.result, needle)
      || left.index - right.index)
    .slice(0, COMMAND_RESULT_LIMIT)
    .map(({ result }) => result);
}
