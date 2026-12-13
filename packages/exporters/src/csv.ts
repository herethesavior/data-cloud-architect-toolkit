import type { InventorySnapshot } from '@dcat/core';

const headers = [
  'Object type',
  'Object API name',
  'Object label',
  'Data space',
  'Field API name',
  'Field label',
  'Description',
  'Data type',
  'Primary key',
  'Nullable',
  'Source endpoint',
];

function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value);
  // Org-controlled values can be opened as spreadsheets. Neutralize formulas
  // before quoting so exports cannot execute code in Excel or Sheets.
  // Leading whitespace/control characters are stripped by spreadsheet apps
  // before formula detection, so the check looks at the first significant
  // character, not character 0.
  // JS \s misses C0 controls (e.g. \u0001, \u0085) and format characters
  // (zero-width, directional overrides) that spreadsheet apps also skip
  // before formula detection, so the strip set must cover them explicitly.
  const firstSignificant = text.replace(/^[\s\u0000-\u001F\u007F\u0085\u200B-\u200F\u202A-\u202E\uFEFF]+/u, '');
  const safe = typeof value === 'string' && /^[=+\-@|%]/.test(firstSignificant) ? `'${text}` : text;
  // Quote on tab/semicolon too: semicolon-locale imports split on ';',
  // which would turn the tail of an unquoted cell into a new formula cell.
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export type CsvCell = string | number | boolean | null | undefined;

/** Serialize an arbitrary table with the same formula neutralization as inventory exports. */
export function exportCsvTable(headers: string[], rows: CsvCell[][]): string {
  const lines = [headers, ...rows].map((row) => row.map(csvCell).join(','));
  return `${lines.join('\n')}\n`;
}

export function exportInventoryCsv(inventory: InventorySnapshot): string {
  const rows: CsvCell[][] = [];

  for (const object of inventory.dlos) {
    const fields = object.fields.length > 0 ? object.fields : [null];
    for (const field of fields) {
      rows.push([
        'DLO',
        object.apiName,
        object.label ?? object.apiName,
        object.dataSpace,
        field?.apiName,
        field?.label,
        field?.description,
        field?.dataType,
        field ? (field.isPrimaryKey ? 'Yes' : 'No') : null,
        field?.isNullable === null || field?.isNullable === undefined ? null : field.isNullable ? 'Yes' : 'No',
        field?.provenance.sourceEndpoint ?? object.provenance.sourceEndpoint,
      ]);
    }
  }

  for (const object of inventory.dmos) {
    const fields = object.fields.length > 0 ? object.fields : [null];
    for (const field of fields) {
      rows.push([
        'DMO',
        object.apiName,
        object.label ?? object.apiName,
        object.dataSpace,
        field?.apiName,
        field?.label,
        field?.description,
        field?.dataType,
        field ? (field.isPrimaryKey ? 'Yes' : 'No') : null,
        field?.isNullable === null || field?.isNullable === undefined ? null : field.isNullable ? 'Yes' : 'No',
        field?.provenance.sourceEndpoint ?? object.provenance.sourceEndpoint,
      ]);
    }
  }

  // Definition families have no fields; emit one row per definition so the
  // dictionary export covers them without inventing field data.
  const definitions: Array<{
    type: string;
    name: string | null | undefined;
    label: string | null | undefined;
    dataSpace: string | null | undefined;
    endpoint: string;
  }> = [
    ...(inventory.calculatedInsights ?? []).map((insight) => ({
      type: 'Calculated Insight', name: insight.apiName, label: insight.label,
      dataSpace: insight.dataSpace, endpoint: insight.provenance.sourceEndpoint,
    })),
    ...(inventory.segments ?? []).map((segment) => ({
      type: 'Segment', name: segment.apiName, label: segment.displayName,
      dataSpace: segment.dataSpace, endpoint: segment.provenance.sourceEndpoint,
    })),
    ...(inventory.activations ?? []).map((activation) => ({
      type: 'Activation', name: activation.developerName ?? activation.name ?? activation.id,
      label: activation.name, dataSpace: activation.dataSpaceName,
      endpoint: activation.provenance.sourceEndpoint,
    })),
    ...(inventory.activationTargets ?? []).map((target) => ({
      type: 'Activation Target', name: target.name ?? target.id, label: target.name,
      dataSpace: target.dataSpaceName, endpoint: target.provenance.sourceEndpoint,
    })),
    ...(inventory.identityResolutions ?? []).map((ruleset) => ({
      type: 'Identity Resolution', name: ruleset.rulesetId ?? ruleset.id ?? ruleset.label,
      label: ruleset.label, dataSpace: ruleset.dataSpaceName,
      endpoint: ruleset.provenance.sourceEndpoint,
    })),
    ...(inventory.dataGraphs ?? []).map((graph) => ({
      type: 'Data Graph', name: graph.developerName, label: graph.developerName,
      dataSpace: graph.dataspaceName, endpoint: graph.provenance.sourceEndpoint,
    })),
    ...(inventory.dataActions ?? []).map((action) => ({
      type: 'Data Action', name: action.developerName, label: action.label,
      dataSpace: action.dataSpace, endpoint: action.provenance.sourceEndpoint,
    })),
    ...(inventory.dataActionTargets ?? []).map((target) => ({
      type: 'Data Action Target', name: target.apiName, label: target.label,
      dataSpace: null, endpoint: target.provenance.sourceEndpoint,
    })),
  ];
  for (const definition of definitions) {
    rows.push([
      definition.type,
      definition.name,
      definition.label ?? definition.name,
      definition.dataSpace,
      null, null, null, null, null, null,
      definition.endpoint,
    ]);
  }

  return exportCsvTable(headers, rows);
}
