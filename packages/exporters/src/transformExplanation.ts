import type { TransformExplanation, TransformOutput, TransformOutputField } from '@dcat/core';
import { exportCsvTable } from './csv.ts';

const DERIVATION_LABELS: Record<TransformOutputField['derivation'], string> = {
  passthrough: 'Copied as is',
  renamed: 'Renamed',
  formula: 'Calculated',
  aggregate: 'Summarised',
  unresolved: 'Source not traced',
};

const CONFIDENCE_LABELS: Record<TransformOutputField['confidence'], string> = {
  exact: 'Exact',
  derived: 'Derived',
  unknown: 'Unknown',
};

export function derivationLabel(derivation: TransformOutputField['derivation']): string {
  return DERIVATION_LABELS[derivation];
}

export function confidenceLabel(confidence: TransformOutputField['confidence']): string {
  return CONFIDENCE_LABELS[confidence];
}

/** "Order_DLO.Status__c, Product_DLO.Name__c (+2 more)" */
export function describeOrigins(field: TransformOutputField, max = 3): string {
  if (field.origins.length === 0) return field.derivation === 'formula' ? 'No source field (constant or function)' : 'Not traced';
  const shown = field.origins.slice(0, max).map((origin) => `${origin.dataset}.${origin.field}`);
  const more = field.origins.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

function cell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function outputsOf(explanation: TransformExplanation, dataset?: string): TransformOutput[] {
  return dataset ? explanation.outputs.filter((output) => output.dataset === dataset) : explanation.outputs;
}

/** One row per output field: where it comes from and how it is produced. */
export function exportTransformFieldsCsv(explanation: TransformExplanation, dataset?: string): string {
  const rows = outputsOf(explanation, dataset).flatMap((output) =>
    output.fields.map((field) => [
      output.dataset,
      field.target,
      describeOrigins(field, 50),
      derivationLabel(field.derivation),
      field.expression ?? '',
      confidenceLabel(field.confidence),
    ]));
  return exportCsvTable(['Output object', 'Output field', 'Built from', 'How', 'Expression', 'Confidence'], rows);
}

/** A readable write-up of the transform for runbooks and handover notes. */
export function exportTransformExplanationMarkdown(explanation: TransformExplanation, title: string): string {
  const lines: string[] = [`# How ${title} works`, ''];
  if (!explanation.supported) {
    lines.push(explanation.reason ?? 'No step detail is available for this transform.', '');
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    `${explanation.steps.length} step${explanation.steps.length === 1 ? '' : 's'} produce ${explanation.outputs.length} output object${explanation.outputs.length === 1 ? '' : 's'}.`,
    '',
    '## Steps',
    '',
  );
  explanation.steps.forEach((step, index) => {
    lines.push(`${index + 1}. **${cell(step.label)}**: ${step.sentence}`);
    for (const detail of step.details) {
      lines.push(`   - ${cell(detail.label)}: ${cell(detail.value)}`);
    }
  });

  for (const output of explanation.outputs) {
    lines.push('', `## Output: ${output.dataset}`, '');
    if (output.writeMode) lines.push(`Write mode: ${output.writeMode.toLowerCase()}`, '');
    lines.push('| Field | Built from | How | Confidence |', '| --- | --- | --- | --- |');
    for (const field of output.fields) {
      const how = field.expression ? `${derivationLabel(field.derivation)}: \`${cell(field.expression)}\`` : derivationLabel(field.derivation);
      lines.push(`| ${cell(field.target)} | ${cell(describeOrigins(field, 6))} | ${how} | ${confidenceLabel(field.confidence)} |`);
    }
  }

  if (explanation.unexplained > 0) {
    lines.push('', `Note: ${explanation.unexplained} step${explanation.unexplained === 1 ? ' is' : 's are'} of a kind DCAT does not translate yet; their settings are listed as recorded.`);
  }
  if (explanation.truncated) {
    lines.push('', 'Note: this explanation was shortened to keep it a manageable size.');
  }
  return `${lines.join('\n')}\n`;
}
