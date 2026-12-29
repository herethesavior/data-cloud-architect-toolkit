import { z } from 'zod';
import { maskLiteral } from './mask.ts';

/**
 * Transform understanding engine.
 *
 * Turns the raw definition Salesforce returns for a batch transform into
 * something a business user can read: ordered steps with a plain-language
 * sentence each, and a field-by-field account of how every output field is
 * produced. It is pure (no I/O, no DOM) so the connector, the exporters, and the
 * web app can all run it.
 *
 * Verified input shape (see packages/test-fixtures/src/transformRich.ts):
 * `definitions[0].nodes` is the flat, authoritative step graph (`action`,
 * `sources`, `parameters`); `definitions[0].ui` is the canvas, whose TRANSFORM
 * containers only group member steps. Anything not recognised is surfaced as an
 * "unexplained" step with its parameters shown as key/value pairs; nothing is
 * guessed and nothing throws.
 */

export const TRANSFORM_STEP_KINDS = [
  'load',
  'filter',
  'join',
  'formula',
  'window',
  'aggregate',
  'append',
  'select',
  'typeCast',
  'split',
  'output',
  'unknown',
] as const;

export const transformStepKindSchema = z.enum(TRANSFORM_STEP_KINDS);
export type TransformStepKind = z.infer<typeof transformStepKindSchema>;

export const transformStepDetailSchema = z.object({
  label: z.string(),
  value: z.string(),
});

export const transformStepSchema = z.object({
  id: z.string(),
  kind: transformStepKindSchema,
  action: z.string().nullable(),
  label: z.string(),
  /** Canvas container (a "Transform" box on Salesforce's canvas) this step belongs to. */
  group: z.string().nullable(),
  sources: z.array(z.string()),
  /** One plain-language sentence a business user can read. */
  sentence: z.string(),
  details: z.array(transformStepDetailSchema),
  /** False when DCAT does not model this action; the sentence says so. */
  explained: z.boolean(),
});

export type TransformStep = z.infer<typeof transformStepSchema>;

export const transformStepGroupSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable(),
  stepIds: z.array(z.string()),
});

export type TransformStepGroup = z.infer<typeof transformStepGroupSchema>;

export const FIELD_DERIVATIONS = ['passthrough', 'renamed', 'formula', 'aggregate', 'unresolved'] as const;
export const fieldDerivationSchema = z.enum(FIELD_DERIVATIONS);
export type FieldDerivation = z.infer<typeof fieldDerivationSchema>;

export const fieldConfidenceSchema = z.enum(['exact', 'derived', 'unknown']);
export type FieldConfidence = z.infer<typeof fieldConfidenceSchema>;

export const transformFieldOriginSchema = z.object({
  dataset: z.string(),
  field: z.string(),
});

export const transformFieldHopSchema = z.object({
  stepId: z.string(),
  kind: transformStepKindSchema,
  text: z.string(),
});

export const transformOutputFieldSchema = z.object({
  target: z.string(),
  /** Field name at the output step before the final mapping. */
  source: z.string(),
  derivation: fieldDerivationSchema,
  /** Decoded formula or aggregate expression when the field is calculated. */
  expression: z.string().nullable(),
  confidence: fieldConfidenceSchema,
  origins: z.array(transformFieldOriginSchema),
  via: z.array(transformFieldHopSchema),
});

export type TransformOutputField = z.infer<typeof transformOutputFieldSchema>;

export const transformOutputSchema = z.object({
  stepId: z.string(),
  dataset: z.string(),
  writeMode: z.string().nullable(),
  fields: z.array(transformOutputFieldSchema),
  /** Every step on any path into this output, in execution order. */
  upstreamStepIds: z.array(z.string()),
});

export type TransformOutput = z.infer<typeof transformOutputSchema>;

/**
 * One source-field -> output-field link. This compact form is what the inventory
 * snapshot keeps (it is bounded); the full explanation stays in the lazy bundle.
 */
export const transformFieldFlowSchema = z.object({
  fromObject: z.string(),
  fromField: z.string(),
  toObject: z.string(),
  toField: z.string(),
  kind: z.enum(['passthrough', 'rename', 'derived', 'aggregate']),
  confidence: z.enum(['exact', 'derived']),
  /** Short plain-language note on the transformation, when there is one. */
  via: z.string().nullable(),
});

export type TransformFieldFlow = z.infer<typeof transformFieldFlowSchema>;

export const transformExplanationSchema = z.object({
  version: z.literal(1),
  name: z.string().nullable(),
  label: z.string().nullable(),
  supported: z.boolean(),
  /** Why no steps are shown (streaming transform, no definition returned, ...). */
  reason: z.string().nullable(),
  steps: z.array(transformStepSchema),
  groups: z.array(transformStepGroupSchema),
  outputs: z.array(transformOutputSchema),
  fieldFlow: z.array(transformFieldFlowSchema),
  /** Steps or links were dropped to keep the explanation relay-sized. */
  truncated: z.boolean(),
  /** Number of steps DCAT could not translate into a sentence. */
  unexplained: z.number(),
});

export type TransformExplanation = z.infer<typeof transformExplanationSchema>;

export const MAX_EXPLAINED_STEPS = 1500;
export const MAX_FIELD_FLOW = 3000;
const MAX_ORIGINS_PER_FIELD = 12;
const MAX_HOPS_PER_FIELD = 12;
const MAX_DETAILS_PER_STEP = 14;
const MAX_TEXT = 600;
const MAX_RESOLVE_DEPTH = 400;
const MAX_LIST_PREVIEW = 12;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const item = text(entry);
    return item ? [item] : [];
  });
}

/**
 * Filter operands as written. Numbers and booleans are real values ([100], [true]) and an empty
 * string is a real value too ("is one of '', 'x'"), so none of them may be dropped.
 */
function operandList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === 'string') return [entry.trim()];
    if (typeof entry === 'number' || typeof entry === 'boolean') return [String(entry)];
    return [];
  });
}

function clip(value: string, max = MAX_TEXT): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function parsedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/**
 * A numeric entity becomes its character only when it names a real one. An
 * out-of-range or surrogate value (`&#x110000;`, `&#99999999999;`) would make
 * `String.fromCodePoint` throw, and a throw here would fail the whole metadata
 * family it appeared in, so the original text is kept instead.
 */
function decodeNumericEntity(original: string, digits: string, radix: 10 | 16): string {
  const codePoint = Number.parseInt(digits, radix);
  const valid = Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    && !(codePoint >= 0xd800 && codePoint <= 0xdfff);
  return valid ? String.fromCodePoint(codePoint) : original;
}

/** Salesforce HTML-entity encodes formula text (`&quot;`, `&#39;`, `&gt;`). */
export function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex: string) => decodeNumericEntity(match, hex, 16))
    .replace(/&#(\d+);/g, (match, dec: string) => decodeNumericEntity(match, dec, 10))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const SQL_WORDS = new Set([
  'case', 'when', 'then', 'else', 'end', 'and', 'or', 'not', 'in', 'is', 'null', 'like', 'between',
  'true', 'false', 'as', 'cast', 'distinct', 'asc', 'desc', 'over', 'partition', 'by', 'order',
  'interval', 'exists', 'all', 'any', 'select', 'from', 'where', 'varchar', 'integer', 'int', 'bigint',
  'double', 'decimal', 'date', 'timestamp', 'boolean', 'string', 'day', 'days', 'month', 'months',
  'year', 'years', 'hour', 'hours', 'minute', 'minutes', 'second', 'seconds', 'current_date',
  'current_timestamp', 'unbounded', 'preceding', 'following', 'current', 'row', 'rows', 'range',
]);

/**
 * Field names a SQL expression refers to. Identifiers may be double-quoted,
 * qualified (`ORD.Field__c`), or bare; string literals and function names are
 * skipped. Names that are not actually fields resolve to nothing upstream and
 * are dropped there, so over-matching here is harmless.
 */
export function extractExpressionReferences(expression: string): string[] {
  const decoded = decodeEntities(expression);
  const withoutLiterals = decoded.replace(/'(?:[^']|'')*'/g, ' ');
  const found = new Set<string>();
  const withoutQuoted = withoutLiterals.replace(/"([^"]+)"/g, (_match, name: string) => {
    found.add(name.trim());
    return ' ';
  });
  const bare = /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g;
  for (const match of withoutQuoted.matchAll(bare)) {
    const token = match[0];
    const end = (match.index ?? 0) + token.length;
    if (/^\s*\(/.test(withoutQuoted.slice(end))) continue;
    if (SQL_WORDS.has(token.toLowerCase())) continue;
    found.add(token);
  }
  return [...found];
}

// ---------------------------------------------------------------------------
// Parsing the raw definition
// ---------------------------------------------------------------------------

interface RawStep {
  id: string;
  action: string;
  sources: string[];
  params: Json;
  label: string;
  group: string | null;
  top: number;
  left: number;
}

interface ParsedDefinition {
  name: string | null;
  label: string | null;
  steps: RawStep[];
  groups: TransformStepGroup[];
}

function locateDefinition(raw: unknown): { definition: Json | null; hidden: boolean } {
  if (!isRecord(raw)) return { definition: null, hidden: false };
  const candidates: unknown[] = [];
  if (Array.isArray(raw.definitions)) candidates.push(...raw.definitions);
  for (const key of ['definition', 'transformDefinition', 'pipelineDefinition', 'pipeline']) {
    candidates.push(parsedJson(raw[key]));
  }
  let hidden = false;
  for (const candidate of candidates) {
    const definition = Array.isArray(candidate) ? candidate[0] : candidate;
    if (!isRecord(definition)) continue;
    if (definition.nodes !== undefined || isRecord(definition.ui)) return { definition, hidden: false };
    if (text(definition.type)?.toUpperCase().includes('HIDDEN')) hidden = true;
  }
  return { definition: null, hidden };
}

function nodeEntries(value: unknown): Array<[string, Json]> {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index): Array<[string, Json]> => {
      if (!isRecord(entry)) return [];
      return [[text(entry.id ?? entry.name ?? entry.key) ?? `node_${index + 1}`, entry]];
    });
  }
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, entry]): Array<[string, Json]> => (isRecord(entry) ? [[key, entry]] : []));
}

function humanizeId(id: string): string {
  return id.replace(/_copy\d*/gi, '').replace(/([A-Za-z_]+?)(\d+)$/, '$1 $2').replace(/_/g, ' ').trim();
}

function parseDefinition(definition: Json, raw: Json): ParsedDefinition {
  const ui = isRecord(definition.ui) ? definition.ui : null;
  const uiNodes = new Map(nodeEntries(ui?.nodes));
  const groups: TransformStepGroup[] = [];
  const groupOf = new Map<string, string>();
  const memberLabel = new Map<string, string>();

  for (const [containerId, container] of uiNodes) {
    if (!isRecord(container.graph)) continue;
    const members: string[] = [];
    for (const [memberId, member] of Object.entries(container.graph)) {
      if (!isRecord(member)) continue; // real payloads carry null graph entries
      members.push(memberId);
      groupOf.set(memberId, containerId);
      const memberName = text(member.label);
      if (memberName) memberLabel.set(memberId, memberName);
    }
    groups.push({
      id: containerId,
      label: text(container.label) ?? humanizeId(containerId),
      description: text(container.description),
      stepIds: members,
    });
  }

  const steps: RawStep[] = nodeEntries(definition.nodes).map(([id, node], index) => {
    const ui = uiNodes.get(id);
    const params = isRecord(node.parameters) ? node.parameters : {};
    return {
      id,
      action: text(node.action) ?? text(node.type) ?? 'unknown',
      sources: stringList(node.sources),
      params,
      label: memberLabel.get(id) ?? text(ui?.label) ?? humanizeId(id),
      group: groupOf.get(id) ?? null,
      top: typeof ui?.top === 'number' ? ui.top : index,
      left: typeof ui?.left === 'number' ? ui.left : index,
    };
  });

  return {
    name: text(definition.name) ?? text(raw.name),
    label: text(definition.label) ?? text(raw.label),
    steps,
    groups,
  };
}

// ---------------------------------------------------------------------------
// Plain language
// ---------------------------------------------------------------------------

const JOIN_TYPE_LABELS: Record<string, string> = {
  INNER: 'Inner join',
  LEFT_OUTER: 'Left outer join',
  RIGHT_OUTER: 'Right outer join',
  OUTER: 'Full outer join',
  LOOKUP: 'Lookup',
};

const AGGREGATE_WORDS: Record<string, string> = {
  SUM: 'total of',
  AVG: 'average of',
  COUNT: 'count of',
  MAX: 'highest',
  MIN: 'lowest',
  UNIQUE: 'distinct count of',
  COUNT_DISTINCT: 'distinct count of',
};

const WRITE_MODE_WORDS: Record<string, string> = {
  OVERWRITE: 'replacing all existing rows',
  APPEND: 'adding the rows to the existing data',
  MERGE: 'updating matching rows and adding new ones',
};

function words(value: string): string {
  return value.toLowerCase().replace(/_/g, ' ');
}

function quoted(value: string, type: string | null): string {
  const kind = (type ?? '').toUpperCase();
  return kind === 'NUMBER' || kind === 'BOOLEAN' ? value : `'${value.replace(/'/g, "''")}'`;
}

interface FilterCondition {
  field: string;
  text: string;
}

export function describeFilterCondition(expression: Json): FilterCondition | null {
  const field = text(expression.field);
  if (!field) return null;
  const operator = (text(expression.operator) ?? '').toUpperCase();
  const type = text(expression.type);
  const operands = operandList(expression.operands);
  const first = operands[0] ?? '';
  const list = operands.map((operand) => quoted(operand, type)).join(', ');
  let phrase: string;
  switch (operator) {
    case 'EQUAL':
      phrase = operands.length > 1 ? `is one of ${list}` : `is ${quoted(first, type)}`;
      break;
    case 'NOT':
      phrase = operands.length > 1 ? `is none of ${list}` : `is not ${quoted(first, type)}`;
      break;
    case 'IN':
      phrase = `is one of ${list}`;
      break;
    case 'NOT_IN':
      phrase = `is none of ${list}`;
      break;
    case 'GREATER_THAN':
      phrase = `is greater than ${quoted(first, type)}`;
      break;
    case 'GREATER_OR_EQUAL':
      phrase = `is at least ${quoted(first, type)}`;
      break;
    case 'LESS_THAN':
      phrase = `is less than ${quoted(first, type)}`;
      break;
    case 'LESS_OR_EQUAL':
      phrase = `is at most ${quoted(first, type)}`;
      break;
    case 'IN_RANGE':
      phrase = operands.length >= 2
        ? `is between ${quoted(operands[0]!, type)} and ${quoted(operands[1]!, type)}`
        : `is within ${list || 'a range'}`;
      break;
    case 'IS_NULL':
      phrase = 'is empty';
      break;
    case 'IS_NOT_NULL':
      phrase = 'is not empty';
      break;
    case 'CONTAINS':
      phrase = `contains ${quoted(first, 'TEXT')}`;
      break;
    case 'NOT_CONTAINS':
      phrase = `does not contain ${quoted(first, 'TEXT')}`;
      break;
    case 'STARTS_WITH':
      phrase = `starts with ${quoted(first, 'TEXT')}`;
      break;
    case 'ENDS_WITH':
      phrase = `ends with ${quoted(first, 'TEXT')}`;
      break;
    default:
      phrase = `${words(operator || 'matches')}${list ? ` ${list}` : ''}`;
  }
  return { field, text: `${field} ${phrase}` };
}

/**
 * Apply `filterBooleanLogic` (`1 AND (2 OR 3)`) to the condition sentences.
 * Without logic, or with logic that is not purely numbers, parentheses and
 * AND/OR/NOT, the conditions are ANDed, which is Salesforce's default.
 */
export function describeFilterLogic(conditions: string[], logic: string | null): { text: string; logicUsed: boolean } {
  const anded = conditions.join(' and ');
  if (!logic || conditions.length < 2) return { text: anded, logicUsed: false };
  if (!/^[\d\s()]*(?:(?:AND|OR|NOT)[\d\s()]*)*$/i.test(logic)) return { text: anded, logicUsed: false };
  // Tokenise first so words inside condition text ("Tom and Jerry") are never
  // mistaken for operators.
  const tokens = logic.match(/\d+|\(|\)|AND|OR|NOT/gi) ?? [];
  const pieces: string[] = [];
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const condition = conditions[Number.parseInt(token, 10) - 1];
      if (condition === undefined) return { text: anded, logicUsed: false };
      pieces.push(condition);
    } else if (token === '(' || token === ')') {
      pieces.push(token);
    } else {
      pieces.push(token.toLowerCase());
    }
  }
  const spaced = pieces
    .join(' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
  return { text: spaced, logicUsed: true };
}

function preview(values: string[], max = MAX_LIST_PREVIEW): string {
  if (values.length <= max) return values.join(', ');
  return `${values.slice(0, max).join(', ')} … (+${values.length - max} more)`;
}

function detail(label: string, value: string): { label: string; value: string } {
  return { label, value: clip(value) };
}

function kindOf(action: string): TransformStepKind {
  switch (action) {
    case 'load':
      return 'load';
    case 'filter':
      return 'filter';
    case 'join':
      return 'join';
    case 'formula':
      return 'formula';
    case 'computeRelative':
      return 'window';
    case 'aggregate':
      return 'aggregate';
    case 'appendV2':
    case 'append':
      return 'append';
    case 'schema':
      return 'select';
    case 'typeCast':
      return 'typeCast';
    case 'split':
      return 'split';
    case 'outputD360':
      return 'output';
    default:
      return 'unknown';
  }
}

interface Context {
  byId: Map<string, RawStep>;
  /** Short name of whatever a step produces, for sentences ("Order_DLO", "Attach order"). */
  describe: (id: string | undefined) => string;
}

interface FormulaField {
  name: string;
  label: string;
  type: string | null;
  expression: string;
}

function formulaFields(params: Json): FormulaField[] {
  if (!Array.isArray(params.fields)) return [];
  return params.fields.flatMap((entry): FormulaField[] => {
    if (!isRecord(entry)) return [];
    const name = text(entry.name);
    if (!name) return [];
    const expression = decodeEntities(text(entry.formulaExpression) ?? '');
    return [{ name, label: text(entry.label) ?? name, type: text(entry.type), expression }];
  });
}

interface AggregateSpec {
  name: string;
  label: string;
  fn: string;
  source: string | null;
}

function aggregateSpecs(params: Json): AggregateSpec[] {
  if (!Array.isArray(params.aggregations)) return [];
  return params.aggregations.flatMap((entry): AggregateSpec[] => {
    if (!isRecord(entry)) return [];
    const name = text(entry.name);
    if (!name) return [];
    return [{
      name,
      label: text(entry.label) ?? name,
      fn: (text(entry.action) ?? 'AGGREGATE').toUpperCase(),
      source: text(entry.source),
    }];
  });
}

function aggregateExpression(spec: AggregateSpec): string {
  return `${spec.fn}(${spec.source ?? '*'})`;
}

interface OutputMapping {
  sourceField: string;
  targetField: string;
}

function outputMappings(params: Json): OutputMapping[] {
  const list = Array.isArray(params.fieldsMappings) ? params.fieldsMappings : Array.isArray(params.fieldMappings) ? params.fieldMappings : [];
  return list.flatMap((entry): OutputMapping[] => {
    if (!isRecord(entry)) return [];
    const sourceField = text(entry.sourceField);
    const targetField = text(entry.targetField);
    return sourceField && targetField ? [{ sourceField, targetField }] : [];
  });
}

function datasetName(params: Json): string | null {
  const dataset = params.dataset;
  if (typeof dataset === 'string') return text(dataset);
  if (isRecord(dataset)) return text(dataset.name ?? dataset.label ?? dataset.apiName);
  return text(params.name);
}

function explainStep(step: RawStep, context: Context): TransformStep {
  const kind = kindOf(step.action);
  const params = step.params;
  const base = {
    id: step.id,
    kind,
    action: step.action,
    label: step.label,
    group: step.group,
    sources: step.sources,
  };
  const details: Array<{ label: string; value: string }> = [];
  let sentence: string;
  let explained = true;

  switch (kind) {
    case 'load': {
      const dataset = datasetName(params) ?? step.label;
      const fields = stringList(params.fields);
      sentence = `Read ${fields.length > 0 ? `${fields.length} field${fields.length === 1 ? '' : 's'}` : 'the fields'} from ${dataset}.`;
      details.push(detail('Dataset', dataset));
      if (fields.length > 0) details.push(detail('Fields', preview(fields)));
      break;
    }
    case 'filter': {
      // An unreadable condition keeps its place, so "1 OR 2" in the logic still points at the right ones.
      const conditions = (Array.isArray(params.filterExpressions) ? params.filterExpressions : [])
        .map((entry) => (isRecord(entry) ? describeFilterCondition(entry)?.text : undefined) ?? 'a condition DCAT could not read');
      const logic = text(params.filterBooleanLogic);
      const rendered = describeFilterLogic(conditions, logic);
      sentence = conditions.length > 0
        ? `Keep only rows where ${rendered.text}.`
        : 'Filter rows (no conditions were returned).';
      conditions.forEach((condition, index) => details.push(detail(`Condition ${index + 1}`, condition)));
      if (logic) details.push(detail('Logic', logic));
      break;
    }
    case 'join': {
      const [left, right] = step.sources;
      const leftName = context.describe(left);
      const rightName = context.describe(right);
      const joinType = (text(params.joinType) ?? 'INNER').toUpperCase();
      const leftKeys = stringList(params.leftKeys);
      const rightKeys = stringList(params.rightKeys);
      const keys = leftKeys.map((key, index) => `${key} = ${rightKeys[index] ?? '?'}`).join(' and ');
      const qualifier = text(params.rightQualifier);
      const on = keys ? ` where ${keys}` : '';
      switch (joinType) {
        case 'LEFT_OUTER':
          sentence = `Keep every row from ${leftName} and add the matching ${rightName} data${on}.`;
          break;
        case 'RIGHT_OUTER':
          sentence = `Keep every row from ${rightName} and add the matching ${leftName} data${on}.`;
          break;
        case 'OUTER':
          sentence = `Keep every row from both ${leftName} and ${rightName}, matched${on}.`;
          break;
        case 'LOOKUP':
          sentence = `For each row of ${leftName}, look up one matching row from ${rightName}${on}.`;
          break;
        case 'INNER':
          sentence = `Keep only rows that match in both ${leftName} and ${rightName}${on}.`;
          break;
        default:
          // A join type DCAT does not know must not be described as an inner join.
          sentence = `Join ${leftName} and ${rightName} (${words(joinType)} join)${on}.`;
      }
      details.push(detail('Join type', JOIN_TYPE_LABELS[joinType] ?? words(joinType)));
      details.push(detail('Left input', leftName));
      details.push(detail('Right input', rightName));
      if (keys) details.push(detail('Match on', keys));
      if (qualifier) details.push(detail('Right-hand fields are named', `${qualifier}.<field>`));
      break;
    }
    case 'formula':
    case 'window': {
      const fields = formulaFields(params);
      const names = fields.map((field) => field.label);
      if (kind === 'window') {
        const partition = stringList(params.partitionBy);
        const order = (Array.isArray(params.orderBy) ? params.orderBy : []).flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const name = text(entry.fieldName);
          return name ? [`${name} ${(text(entry.direction) ?? '').toLowerCase() || 'ascending'}`] : [];
        });
        sentence = `Calculate ${preview(names, 4) || 'values'} across rows${partition.length ? ` grouped by ${partition.join(', ')}` : ''}${order.length ? `, ordered by ${order.join(', ')}` : ''}.`;
        if (partition.length) details.push(detail('Group by', partition.join(', ')));
        if (order.length) details.push(detail('Order by', order.join(', ')));
      } else {
        sentence = `Add calculated field${fields.length === 1 ? '' : 's'}: ${preview(names, 4) || 'none returned'}.`;
      }
      for (const field of fields) {
        details.push(detail(`${field.label}${field.type ? ` (${field.type})` : ''}`, field.expression || '(empty expression)'));
      }
      break;
    }
    case 'aggregate': {
      const groupings = stringList(params.groupings);
      const specs = aggregateSpecs(params);
      const calc = specs.map((spec) => `${AGGREGATE_WORDS[spec.fn] ?? words(spec.fn)} ${spec.source ?? 'rows'}`);
      sentence = `${groupings.length ? `Group rows by ${groupings.join(', ')}` : 'Combine all rows'}${calc.length ? ` and calculate the ${preview(calc, 4)}` : ''}.`;
      if (groupings.length) details.push(detail('Group by', groupings.join(', ')));
      for (const spec of specs) details.push(detail(spec.label, aggregateExpression(spec)));
      break;
    }
    case 'append': {
      const [top, bottom] = step.sources;
      const pairs = (Array.isArray(params.fieldMappings) ? params.fieldMappings : []).flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const topField = text(entry.top);
        const bottomField = text(entry.bottom);
        return topField && bottomField ? [{ top: topField, bottom: bottomField }] : [];
      });
      sentence = `Stack the rows of ${context.describe(bottom)} underneath ${context.describe(top)}${pairs.length ? `, lining up ${pairs.length} column${pairs.length === 1 ? '' : 's'}` : ''}.`;
      details.push(detail('Top input', context.describe(top)));
      details.push(detail('Bottom input', context.describe(bottom)));
      if (pairs.length) details.push(detail('Column pairs', preview(pairs.map((pair) => (pair.top === pair.bottom ? pair.top : `${pair.top} ← ${pair.bottom}`)))));
      break;
    }
    case 'select': {
      const slice = isRecord(params.slice) ? params.slice : {};
      const mode = (text(slice.mode) ?? 'SELECT').toUpperCase();
      const fields = stringList(slice.fields).length > 0 ? stringList(slice.fields) : stringList(params.fields);
      sentence = mode === 'DROP'
        ? `Remove ${fields.length === 1 ? 'the field' : 'these fields'}: ${preview(fields, 6) || 'none returned'}.`
        : `Keep only ${fields.length === 1 ? 'the field' : 'these fields'}: ${preview(fields, 6) || 'none returned'}.`;
      details.push(detail(mode === 'DROP' ? 'Removed fields' : 'Kept fields', preview(fields)));
      break;
    }
    case 'typeCast': {
      const changes = (Array.isArray(params.fields) ? params.fields : []).flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const name = text(entry.name);
        if (!name) return [];
        const next = isRecord(entry.newProperties) ? entry.newProperties : {};
        const newName = text(next.name);
        const type = isRecord(next.typeProperties) ? text(next.typeProperties.type) : null;
        return [{ name, newName, type }];
      });
      sentence = `Change the name or data type of ${preview(changes.map((change) => change.name), 4) || 'fields'}.`;
      for (const change of changes) {
        details.push(detail(change.name, [change.newName ? `renamed to ${change.newName}` : null, change.type ? `type ${change.type}` : null].filter(Boolean).join(', ') || 'updated'));
      }
      break;
    }
    case 'split': {
      const source = text(params.sourceField);
      const targets = stringList(params.targetFields);
      const delimiter = text(params.delimiter);
      sentence = `Split ${source ?? 'a field'}${delimiter ? ` at "${delimiter}"` : ''} into ${preview(targets, 6) || 'new fields'}.`;
      if (source) details.push(detail('Source field', source));
      if (targets.length) details.push(detail('New fields', targets.join(', ')));
      break;
    }
    case 'output': {
      const dataset = datasetName(params) ?? step.label;
      const mappings = outputMappings(params);
      const mode = (text(params.writeMode) ?? '').toUpperCase();
      sentence = `Write ${mappings.length ? `${mappings.length} field${mappings.length === 1 ? '' : 's'}` : 'the result'} to ${dataset}${WRITE_MODE_WORDS[mode] ? `, ${WRITE_MODE_WORDS[mode]}` : ''}.`;
      details.push(detail('Target', dataset));
      if (mode) details.push(detail('Write mode', words(mode)));
      if (mappings.length) {
        details.push(detail('Field mappings', preview(mappings.map((m) => (m.sourceField === m.targetField ? m.sourceField : `${m.sourceField} → ${m.targetField}`)))));
      }
      break;
    }
    default: {
      explained = false;
      sentence = `A "${step.action}" step that DCAT does not translate yet. Its settings are shown as recorded.`;
      for (const [key, value] of Object.entries(params).slice(0, 8)) {
        let rendered: string;
        try {
          rendered = typeof value === 'string' ? value : JSON.stringify(value);
        } catch {
          rendered = '(unreadable)';
        }
        details.push(detail(key, rendered ?? ''));
      }
    }
  }

  return {
    ...base,
    sentence: clip(sentence, 900),
    details: details.slice(0, MAX_DETAILS_PER_STEP),
    explained,
  };
}

// ---------------------------------------------------------------------------
// Field resolution
// ---------------------------------------------------------------------------

interface Origin {
  dataset: string;
  field: string;
}

interface Hop {
  stepId: string;
  kind: TransformStepKind;
  text: string;
}

interface Resolution {
  origin: Origin | null;
  hops: Hop[];
  derivation: FieldDerivation;
  expression: string | null;
  confidence: FieldConfidence;
}

const DERIVATION_RANK: Record<FieldDerivation, number> = {
  passthrough: 0,
  renamed: 1,
  aggregate: 2,
  formula: 3,
  unresolved: 4,
};

function stronger(a: FieldDerivation, b: FieldDerivation): FieldDerivation {
  return DERIVATION_RANK[a] >= DERIVATION_RANK[b] ? a : b;
}

function weakerConfidence(a: FieldConfidence, b: FieldConfidence): FieldConfidence {
  const order: FieldConfidence[] = ['exact', 'derived', 'unknown'];
  return order[Math.max(order.indexOf(a), order.indexOf(b))]!;
}

/** More distinct sources than this for one field is noise, and each one costs memory and time. */
const MAX_RESOLUTIONS_PER_FIELD = 64;

/**
 * Two paths that reach the same source field the same way say the same thing. Without this,
 * a field that depends on two fields sharing an ancestor doubles its list at every level, so a
 * chain of 22 such steps exhausts memory. The first path found is kept.
 */
function dedupeResolutions(resolutions: Resolution[]): Resolution[] {
  if (resolutions.length < 2) return resolutions;
  const seen = new Set<string>();
  const unique: Resolution[] = [];
  for (const resolution of resolutions) {
    const key = JSON.stringify([
      resolution.origin ? [resolution.origin.dataset, resolution.origin.field] : null,
      resolution.derivation,
      resolution.confidence,
      resolution.expression ?? '',
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(resolution);
    if (unique.length >= MAX_RESOLUTIONS_PER_FIELD) break;
  }
  return unique;
}

class FieldResolver {
  private readonly memo = new Map<string, Resolution[]>();

  constructor(private readonly steps: Map<string, RawStep>, private readonly context: Context) {}

  resolve(stepId: string, field: string, depth = 0): Resolution[] {
    if (depth > MAX_RESOLVE_DEPTH) return [];
    const key = `${stepId}\u0000${field}`;
    const cached = this.memo.get(key);
    if (cached) return cached;
    this.memo.set(key, []); // break cycles: a field cannot depend on itself
    const result = dedupeResolutions(this.compute(stepId, field, depth));
    this.memo.set(key, result);
    return result;
  }

  private through(step: RawStep, field: string, depth: number, extra?: (resolution: Resolution) => Resolution): Resolution[] {
    const upstream = step.sources.flatMap((source) => this.resolve(source, field, depth + 1));
    return extra ? upstream.map(extra) : upstream;
  }

  private compute(stepId: string, field: string, depth: number): Resolution[] {
    const step = this.steps.get(stepId);
    if (!step) return [];
    const params = step.params;
    const kind = kindOf(step.action);

    switch (kind) {
      case 'load': {
        const fields = stringList(params.fields);
        if (fields.length > 0 && !fields.includes(field)) return [];
        const dataset = datasetName(params) ?? step.label;
        return [{ origin: { dataset, field }, hops: [], derivation: 'passthrough', expression: null, confidence: 'exact' }];
      }
      case 'filter':
        return this.through(step, field, depth);
      case 'select': {
        const slice = isRecord(params.slice) ? params.slice : {};
        const mode = (text(slice.mode) ?? 'SELECT').toUpperCase();
        const fields = stringList(slice.fields);
        if (mode === 'DROP' && fields.includes(field)) return [];
        if (mode === 'SELECT' && fields.length > 0 && !fields.includes(field)) return [];
        return this.through(step, field, depth);
      }
      case 'typeCast': {
        const renamed = (Array.isArray(params.fields) ? params.fields : []).find((entry) => {
          if (!isRecord(entry) || !isRecord(entry.newProperties)) return false;
          return text(entry.newProperties.name) === field && text(entry.name) !== field;
        });
        const original = isRecord(renamed) ? text(renamed.name) : null;
        const lookup = original ?? field;
        return this.through(step, lookup, depth, (resolution) => (original
          ? {
            ...resolution,
            derivation: stronger(resolution.derivation, 'renamed'),
            hops: [...resolution.hops, { stepId: step.id, kind, text: `Renamed from ${original} to ${field}` }],
          }
          : resolution));
      }
      case 'join': {
        const [left, right] = step.sources;
        const qualifier = text(params.rightQualifier);
        const prefix = qualifier ? `${qualifier}.` : null;
        const rightKeys = stringList(params.rightKeys);
        const leftKeys = stringList(params.leftKeys);
        const keyText = leftKeys.map((key, index) => `${key} = ${rightKeys[index] ?? '?'}`).join(' and ');
        const viaRight = (name: string): Resolution[] => (right
          ? this.resolve(right, name, depth + 1).map((resolution) => ({
            ...resolution,
            hops: [...resolution.hops, {
              stepId: step.id,
              kind,
              text: `Matched in from ${this.context.describe(right)}${keyText ? ` where ${keyText}` : ''}`,
            }],
          }))
          : []);
        if (prefix && field.startsWith(prefix)) {
          const stripped = viaRight(field.slice(prefix.length));
          if (stripped.length > 0) return stripped;
        }
        const fromLeft = left ? this.resolve(left, field, depth + 1) : [];
        return fromLeft.length > 0 ? fromLeft : viaRight(field);
      }
      case 'append': {
        const [top, bottom] = step.sources;
        const pairs = (Array.isArray(params.fieldMappings) ? params.fieldMappings : []).flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const topField = text(entry.top);
          const bottomField = text(entry.bottom);
          return topField && bottomField ? [{ top: topField, bottom: bottomField }] : [];
        });
        const results: Resolution[] = top ? [...this.resolve(top, field, depth + 1)] : [];
        const pair = pairs.find((candidate) => candidate.top === field);
        const bottomField = pair?.bottom ?? (pairs.length === 0 ? field : null);
        if (bottom && bottomField) {
          for (const resolution of this.resolve(bottom, bottomField, depth + 1)) {
            results.push({
              ...resolution,
              hops: [...resolution.hops, { stepId: step.id, kind, text: `Stacked in from ${this.context.describe(bottom)}` }],
            });
          }
        }
        return results;
      }
      case 'formula':
      case 'window': {
        const own = formulaFields(params).find((candidate) => candidate.name === field);
        if (!own) return this.through(step, field, depth);
        const upstream = step.sources[0];
        const references = extractExpressionReferences(own.expression);
        const origins: Resolution[] = [];
        for (const reference of references) {
          if (!upstream) break;
          for (const resolution of this.resolve(upstream, reference, depth + 1)) origins.push(resolution);
        }
        const hop: Hop = { stepId: step.id, kind, text: `Calculated as ${clip(own.expression, 160)}` };
        if (origins.length === 0) {
          return [{ origin: null, hops: [hop], derivation: 'formula', expression: own.expression, confidence: 'derived' }];
        }
        return origins.map((resolution) => ({
          origin: resolution.origin,
          hops: [...resolution.hops, hop],
          derivation: 'formula' as const,
          expression: own.expression,
          confidence: 'derived' as const,
        }));
      }
      case 'aggregate': {
        const specs = aggregateSpecs(params);
        const spec = specs.find((candidate) => candidate.name === field);
        const upstream = step.sources[0];
        if (spec) {
          if (!upstream || !spec.source) {
            return [{
              origin: null,
              hops: [{ stepId: step.id, kind, text: `${spec.fn} over all rows` }],
              derivation: 'aggregate',
              expression: aggregateExpression(spec),
              confidence: 'derived',
            }];
          }
          const groupText = stringList(params.groupings);
          return this.resolve(upstream, spec.source, depth + 1).map((resolution) => ({
            origin: resolution.origin,
            hops: [...resolution.hops, {
              stepId: step.id,
              kind,
              text: `${AGGREGATE_WORDS[spec.fn] ?? words(spec.fn)} ${spec.source}${groupText.length ? ` per ${groupText.join(', ')}` : ''}`,
            }],
            derivation: 'aggregate' as const,
            expression: aggregateExpression(spec),
            confidence: 'derived' as const,
          }));
        }
        // Only grouping fields survive an aggregate.
        if (!stringList(params.groupings).includes(field)) return [];
        return this.through(step, field, depth);
      }
      case 'split': {
        const targets = stringList(params.targetFields);
        const source = text(params.sourceField);
        if (source && targets.includes(field)) {
          const upstream = step.sources[0];
          if (!upstream) return [];
          const delimiter = text(params.delimiter);
          return this.resolve(upstream, source, depth + 1).map((resolution) => ({
            ...resolution,
            hops: [...resolution.hops, { stepId: step.id, kind, text: `Split from ${source}${delimiter ? ` at "${delimiter}"` : ''}` }],
            derivation: stronger(resolution.derivation, 'formula'),
            confidence: 'derived' as const,
          }));
        }
        return this.through(step, field, depth);
      }
      case 'output':
        return this.through(step, field, depth);
      default:
        // An action DCAT does not model: assume the field passes through, but
        // never claim certainty.
        return this.through(step, field, depth, (resolution) => ({
          ...resolution,
          confidence: weakerConfidence(resolution.confidence, 'derived'),
          hops: [...resolution.hops, {
            stepId: step.id,
            kind,
            text: `Passes through a "${step.action}" step DCAT does not translate`,
          }],
        }));
    }
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

function topologicalOrder(steps: RawStep[]): RawStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const step of steps) {
    const parents = [...new Set(step.sources.filter((source) => byId.has(source) && source !== step.id))];
    indegree.set(step.id, parents.length);
    for (const parent of parents) children.set(parent, [...(children.get(parent) ?? []), step.id]);
  }
  const cmp = (a: RawStep, b: RawStep) => a.left - b.left || a.top - b.top || a.id.localeCompare(b.id);
  const ready = steps.filter((step) => indegree.get(step.id) === 0).sort(cmp);
  const ordered: RawStep[] = [];
  while (ready.length > 0) {
    const next = ready.shift()!;
    ordered.push(next);
    for (const childId of children.get(next.id) ?? []) {
      const remaining = (indegree.get(childId) ?? 0) - 1;
      indegree.set(childId, remaining);
      if (remaining === 0) {
        ready.push(byId.get(childId)!);
        ready.sort(cmp);
      }
    }
  }
  // Cycles (never produced by Salesforce) would leave steps unvisited; keep them.
  for (const step of steps) if (!ordered.includes(step)) ordered.push(step);
  return ordered;
}

function emptyExplanation(raw: unknown, reason: string): TransformExplanation {
  const record = isRecord(raw) ? raw : {};
  return {
    version: 1,
    name: text(record.name),
    label: text(record.label),
    supported: false,
    reason,
    steps: [],
    groups: [],
    outputs: [],
    fieldFlow: [],
    truncated: false,
    unexplained: 0,
  };
}

/** A join qualifier (`ORD.Field__c`) is namespacing, not a rename. */
function isRenamed(sourceField: string, targetField: string): boolean {
  const bare = sourceField.includes('.') ? sourceField.slice(sourceField.lastIndexOf('.') + 1) : sourceField;
  return bare !== targetField;
}

function flowKind(derivation: FieldDerivation): TransformFieldFlow['kind'] {
  switch (derivation) {
    case 'renamed':
      return 'rename';
    case 'formula':
      return 'derived';
    case 'aggregate':
      return 'aggregate';
    default:
      return 'passthrough';
  }
}

/**
 * Explain a transform from the raw record Salesforce returned for it (the same
 * record shape the inventory list and the detail endpoint produce).
 */
export function explainTransform(raw: unknown): TransformExplanation {
  const { definition, hidden } = locateDefinition(raw);
  if (!definition || !isRecord(raw)) {
    return emptyExplanation(
      raw,
      hidden
        ? 'Salesforce does not expose the steps of this transform (streaming and system transforms keep their definition hidden).'
        : 'No step definition was returned for this transform.',
    );
  }

  const parsed = parseDefinition(definition, raw);
  if (parsed.steps.length === 0) {
    return emptyExplanation(raw, 'The definition returned for this transform contains no steps.');
  }

  const ordered = topologicalOrder(parsed.steps);
  const byId = new Map(parsed.steps.map((step) => [step.id, step]));
  const context: Context = {
    byId,
    describe: (id) => {
      if (!id) return 'the other input';
      const step = byId.get(id);
      if (!step) return id;
      if (kindOf(step.action) === 'load') return datasetName(step.params) ?? step.label;
      // Quoted so a step called "Current and archived items" cannot be misread as two inputs.
      return `"${step.label}"`;
    },
  };

  let truncated = false;
  const limited = ordered.length > MAX_EXPLAINED_STEPS ? ordered.slice(0, MAX_EXPLAINED_STEPS) : ordered;
  if (limited.length < ordered.length) truncated = true;
  const steps = limited.map((step) => explainStep(step, context));
  const knownIds = new Set(steps.map((step) => step.id));

  const resolver = new FieldResolver(byId, context);
  const outputs: TransformOutput[] = [];
  const fieldFlow: TransformFieldFlow[] = [];
  const position = new Map(ordered.map((step, index) => [step.id, index]));

  for (const step of ordered) {
    if (kindOf(step.action) !== 'output') continue;
    const dataset = datasetName(step.params) ?? step.label;
    const upstream = new Set<string>();
    const stack = [...step.sources];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (upstream.has(id) || !byId.has(id)) continue;
      upstream.add(id);
      stack.push(...byId.get(id)!.sources);
    }
    const upstreamStepIds = [...upstream]
      .filter((id) => knownIds.has(id))
      .sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));

    const fields: TransformOutputField[] = outputMappings(step.params).map((mapping) => {
      const resolutions = resolver.resolve(step.id, mapping.sourceField);
      if (resolutions.length === 0) {
        return {
          target: mapping.targetField,
          source: mapping.sourceField,
          derivation: 'unresolved' as const,
          expression: null,
          confidence: 'unknown' as const,
          origins: [],
          via: [],
        };
      }
      let derivation: FieldDerivation = 'passthrough';
      let confidence: FieldConfidence = 'exact';
      let expression: string | null = null;
      const origins: Origin[] = [];
      const seenOrigins = new Set<string>();
      for (const resolution of resolutions) {
        derivation = stronger(derivation, resolution.derivation);
        confidence = weakerConfidence(confidence, resolution.confidence);
        expression = expression ?? resolution.expression;
        if (resolution.origin) {
          const originKey = `${resolution.origin.dataset}\u0000${resolution.origin.field}`;
          if (!seenOrigins.has(originKey) && origins.length < MAX_ORIGINS_PER_FIELD) {
            seenOrigins.add(originKey);
            origins.push(resolution.origin);
          }
        }
      }
      // Only hops every origin passes through describe the field as a whole; a
      // hop on just one branch (for example a stacked-in archive) belongs to
      // that origin's own flow below, not to the field.
      const hopKey = (hop: Hop) => `${hop.stepId}\u0000${hop.text}`;
      const sharedKeys = resolutions
        .map((resolution) => new Set(resolution.hops.map(hopKey)))
        .reduce((common, next) => new Set([...common].filter((key) => next.has(key))));
      const via: Hop[] = [];
      const seenHops = new Set<string>();
      for (const hop of resolutions[0]!.hops) {
        const key = hopKey(hop);
        if (sharedKeys.has(key) && !seenHops.has(key) && via.length < MAX_HOPS_PER_FIELD) {
          seenHops.add(key);
          via.push(hop);
        }
      }
      if (derivation === 'passthrough' && isRenamed(mapping.sourceField, mapping.targetField)) derivation = 'renamed';
      via.sort((a, b) => (position.get(a.stepId) ?? 0) - (position.get(b.stepId) ?? 0));

      // One flow per origin, described by that origin's own path (merging hops
      // across origins would attribute one branch's step to another).
      const seenFlows = new Set<string>();
      for (const resolution of resolutions) {
        if (!resolution.origin) continue;
        const flowKey = `${resolution.origin.dataset}\u0000${resolution.origin.field}`;
        if (seenFlows.has(flowKey)) continue;
        seenFlows.add(flowKey);
        if (fieldFlow.length >= MAX_FIELD_FLOW) {
          truncated = true;
          continue;
        }
        const transformation = [...resolution.hops].reverse().find((hop) => !['join', 'append'].includes(hop.kind))
          ?? resolution.hops[resolution.hops.length - 1];
        const own: FieldDerivation = resolution.derivation === 'passthrough' && isRenamed(mapping.sourceField, mapping.targetField)
          ? 'renamed'
          : resolution.derivation;
        fieldFlow.push({
          fromObject: resolution.origin.dataset,
          fromField: resolution.origin.field,
          toObject: dataset,
          toField: mapping.targetField,
          kind: flowKind(own),
          confidence: resolution.confidence === 'exact' ? 'exact' : 'derived',
          via: transformation ? clip(transformation.text, 160) : null,
        });
      }

      return {
        target: mapping.targetField,
        source: mapping.sourceField,
        derivation,
        expression: expression ? clip(expression) : null,
        confidence,
        origins,
        via: via.map((hop) => ({ ...hop, text: clip(hop.text, 200) })),
      };
    });

    outputs.push({
      stepId: step.id,
      dataset,
      writeMode: text(step.params.writeMode),
      fields,
      upstreamStepIds,
    });
  }

  const groups = parsed.groups
    .map((group) => ({ ...group, stepIds: group.stepIds.filter((id) => knownIds.has(id)) }))
    .filter((group) => group.stepIds.length > 0);

  return maskExplanation({
    version: 1,
    name: parsed.name,
    label: parsed.label,
    supported: true,
    reason: null,
    steps,
    groups,
    outputs,
    fieldFlow,
    truncated,
    unexplained: steps.filter((step) => !step.explained).length,
  });
}

/**
 * Filter values, join conditions, and formulas can contain literals that look personal (an email
 * address, a phone number). The explanation feeds the snapshot, exports, Field Trace, and the AI
 * assistant, so it is masked once, here, rather than in each place that shows it.
 */
function maskExplanation(explanation: TransformExplanation): TransformExplanation {
  return {
    ...explanation,
    steps: explanation.steps.map((step) => ({
      ...step,
      sentence: maskLiteral(step.sentence),
      details: step.details.map((detail) => ({ ...detail, value: maskLiteral(detail.value) })),
    })),
    outputs: explanation.outputs.map((output) => ({
      ...output,
      fields: output.fields.map((field) => ({
        ...field,
        expression: field.expression === null ? null : maskLiteral(field.expression),
        via: field.via.map((hop) => ({ ...hop, text: maskLiteral(hop.text) })),
      })),
    })),
    fieldFlow: explanation.fieldFlow.map((flow) => ({ ...flow, via: flow.via === null ? null : maskLiteral(flow.via) })),
  };
}
