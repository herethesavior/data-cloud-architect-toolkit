import { z } from 'zod';
import { decodeEntities, extractExpressionReferences } from './transformSteps.ts';

/**
 * Plain-language readers for the two definitions business users ask about most:
 * how a Calculated Insight (a KPI) is computed, and which rule builds an
 * audience (a Segment). Both read DEFINITION metadata only (the SQL a KPI runs,
 * the filter a segment applies), never the rows or members they produce.
 *
 * Verified input shapes (read-only, live orgs): an insight's measures and
 * dimensions carry `formula` (a plain `Object.field` or a SQL expression) and
 * the insight carries a SQL `expression`; a segment's `includeCriteria` is an
 * HTML-entity-encoded JSON filter tree. Unknown shapes are reported as such and
 * never guessed.
 */

export const fieldReferenceSchema = z.object({
  object: z.string(),
  field: z.string(),
});

export type FieldReference = z.infer<typeof fieldReferenceSchema>;

export const insightFieldSchema = z.object({
  apiName: z.string(),
  label: z.string().nullish(),
  role: z.enum(['dimension', 'measure']),
  dataType: z.string().nullish(),
  /** How a measure is rolled up (SUM, AVG, ...), when the definition says. */
  aggregation: z.string().nullish(),
  /** The formula that builds this field, decoded. */
  formula: z.string().nullish(),
  references: z.array(fieldReferenceSchema),
});

export type InsightField = z.infer<typeof insightFieldSchema>;

export const MAX_INSIGHT_FIELDS = 200;
export const MAX_REFERENCES = 100;
export const MAX_SQL_CHARS = 8_000;
export const MAX_FORMULA_CHARS = 600;
export const MAX_CRITERIA_TEXT = 4_000;

const MAX_CRITERIA_BYTES = 400_000;
const MAX_CRITERIA_DEPTH = 12;
const MAX_CRITERIA_NODES = 500;
const MAX_CRITERIA_CONDITIONS = 50;
export const TRUNCATION_NOTE = ' Some conditions are not shown because this rule is longer than DCAT reads, so it is not the whole rule.';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Literal values in a definition (`email = x@y.com`) are criteria, not people
 * data, but they can still look personal. Mask emails and long digit runs so a
 * shared export never carries them.
 */
export function maskLiteral(value: string): string {
  return value
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '‹email›')
    .replace(/\+?\d[\d\s().-]{8,}\d/g, (match) => (
      // Dates and short numbers are ordinary criteria; only phone-length digit runs are masked.
      /^\d{4}-\d{2}-\d{2}/.test(match) || match.replace(/\D/g, '').length < 10 ? match : '‹number›'));
}

function toReference(token: string): FieldReference | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  return { object: token.slice(0, dot), field: token.slice(dot + 1) };
}

function dedupeReferences(references: FieldReference[]): FieldReference[] {
  const seen = new Set<string>();
  const result: FieldReference[] = [];
  for (const reference of references) {
    const key = `${reference.object.toLowerCase()}\u0000${reference.field.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(reference);
    if (result.length >= MAX_REFERENCES) break;
  }
  return result;
}

/** Qualified `Object.field` references in a SQL or formula expression. */
export function qualifiedReferences(expression: string): FieldReference[] {
  return dedupeReferences(
    extractExpressionReferences(expression).flatMap((token) => {
      const reference = toReference(token);
      return reference ? [reference] : [];
    }),
  );
}

// ---------------------------------------------------------------------------
// Calculated Insights
// ---------------------------------------------------------------------------

export interface InsightDefinition {
  /** The insight's SQL, decoded and bounded; null for builder-made metrics that have none. */
  expression: string | null;
  definitionType: string | null;
  fields: InsightField[];
  /** Every qualified field the SQL and the field formulas read. */
  references: FieldReference[];
}

function insightFieldsOf(list: unknown, role: InsightField['role']): InsightField[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry): InsightField[] => {
    if (!isRecord(entry)) return [];
    const apiName = text(entry.apiName);
    if (!apiName) return [];
    const formula = text(entry.formula);
    const decoded = formula ? decodeEntities(formula) : null;
    const dataSourceName = isRecord(entry.dataSource) ? text(entry.dataSource.sourceApiName) : null;
    const references = decoded ? qualifiedReferences(decoded) : [];
    return [{
      apiName,
      label: text(entry.displayName),
      role,
      dataType: text(entry.dataType),
      aggregation: text(entry.fieldAggregationType),
      formula: decoded ? clip(maskLiteral(decoded), MAX_FORMULA_CHARS) : dataSourceName,
      references,
    }];
  });
}

/** Read the definition of one Calculated Insight row exactly as the API returned it. */
export function describeInsightDefinition(raw: unknown): InsightDefinition {
  const row = isRecord(raw) ? raw : {};
  const expressionRaw = text(row.expression);
  const expression = expressionRaw ? clip(maskLiteral(decodeEntities(expressionRaw)), MAX_SQL_CHARS) : null;
  const fields = [
    ...insightFieldsOf(row.dimensions, 'dimension'),
    ...insightFieldsOf(row.measures, 'measure'),
  ].slice(0, MAX_INSIGHT_FIELDS);
  const references = dedupeReferences([
    ...(expressionRaw ? qualifiedReferences(decodeEntities(expressionRaw)) : []),
    ...fields.flatMap((field) => field.references),
  ]);
  return { expression, definitionType: text(row.definitionType), fields, references };
}

// ---------------------------------------------------------------------------
// Segments
// ---------------------------------------------------------------------------

export interface SegmentCriteriaDescription {
  /** One readable sentence describing who is included. */
  text: string;
  /** Each condition on its own line, for lists. */
  conditions: string[];
  fields: FieldReference[];
  /** The tree was larger than DCAT reads and was cut short. */
  truncated: boolean;
}

function words(value: string): string {
  return value.replace(/_/g, ' ').toLowerCase();
}

function fieldName(node: unknown): FieldReference | null {
  if (!isRecord(node)) return null;
  const object = text(node.objectApiName);
  const field = text(node.fieldApiName);
  return object && field ? { object, field } : null;
}

function pathText(path: unknown): string | null {
  if (!Array.isArray(path)) return null;
  const hops = path.flatMap((leg) => (Array.isArray(leg) ? leg : [leg]));
  const labels = hops.flatMap((hop) => {
    if (!isRecord(hop)) return [];
    const label = text(hop.objectLabel) ?? text(hop.objectApiName);
    return label ? [label] : [];
  });
  const unique = labels.filter((label, index) => labels.indexOf(label) === index);
  return unique.length > 1 ? unique.join(' → ') : null;
}

function valueText(node: Json): string {
  const values = Array.isArray(node.values) ? node.values.map((value) => maskLiteral(String(value))) : [];
  const single = node.value !== undefined && node.value !== null ? [maskLiteral(String(node.value))] : [];
  const all = values.length > 0 ? values : single;
  const type = text(node.subjectFieldDataType)?.toUpperCase();
  const quote = (value: string) => (type === 'NUMBER' || type === 'BOOLEAN' ? value : `'${value}'`);
  const operator = (text(node.operator) ?? '').toLowerCase();
  if (operator === 'between' && all.length >= 2) return `${quote(all[0]!)} and ${quote(all[1]!)}`;
  return all.map(quote).join(', ');
}

interface Walker {
  nodes: number;
  truncated: boolean;
  fields: FieldReference[];
  conditions: string[];
}

/**
 * `wrapperPath` is the join path carried by the enclosing filter wrapper. Live
 * payloads put a labelled path on the inner filter too, but when only the
 * wrapper has one, a condition on a related object must still say so, or it
 * would read as a condition on the base object.
 */
function describeCondition(node: Json, walker: Walker, wrapperPath?: unknown): string | null {
  const subject = fieldName(node.subject);
  if (!subject) return null;
  walker.fields.push(subject);
  const label = text(isRecord(node.subject) ? (node.subject as Json).fieldLabel : null);
  const operator = words(text(node.operator) ?? 'matches');
  const via = pathText(node.path) ?? pathText(wrapperPath);
  const subjectLabel = label ?? subject.field;
  const body = `${subjectLabel} ${operator}${valueText(node) ? ` ${valueText(node)}` : ''}`;
  return via ? `${body} (via ${via})` : body;
}

function describeNode(node: unknown, depth: number, walker: Walker, top = false): string | null {
  if (!isRecord(node)) return null;
  walker.nodes += 1;
  if (walker.nodes > MAX_CRITERIA_NODES || depth > MAX_CRITERIA_DEPTH) {
    walker.truncated = true;
    return null;
  }

  // A group: { operator: 'and' | 'or', filters: [...] }
  if (Array.isArray(node.filters)) {
    const joiner = ` ${words(text(node.operator) ?? 'and')} `;
    const parts = node.filters
      .map((child) => describeNode(child, depth + 1, walker))
      .filter((part): part is string => Boolean(part));
    if (parts.length === 0) return null;
    return parts.length === 1 || top ? parts.join(joiner) : `(${parts.join(joiner)})`;
  }

  // An aggregate: count of related records that match an inner filter.
  if (text(node.aggregateFunction) && isRecord(node.comparison)) {
    const inner = isRecord(node.filter) ? describeCondition(node.filter, walker, node.path) : null;
    const container = text(node.containerObjectApiName) ?? 'related records';
    const fn = words(text(node.aggregateFunction)!);
    const subject = fieldName(isRecord(node.comparison) ? node.comparison.subject : null);
    if (subject) walker.fields.push(subject);
    const compare = `${words(text(node.comparison.operator) ?? 'compared to')} ${maskLiteral(String(node.comparison.value ?? ''))}`.trim();
    const text_ = `${fn} of ${container}${inner ? ` where ${inner}` : ''} is ${compare}`;
    walker.conditions.push(text_);
    return text_;
  }

  // A filter wrapper: { filter: {...}, containerObjectApiName, path }
  if (isRecord(node.filter)) {
    const described = describeCondition(node.filter, walker, node.path) ?? describeNode(node.filter, depth + 1, walker);
    if (described) walker.conditions.push(described);
    return described;
  }

  const direct = describeCondition(node, walker);
  if (direct) walker.conditions.push(direct);
  return direct;
}

/**
 * Describe a segment's filter in plain language. Accepts the entity-encoded
 * JSON string the API returns, or an already-parsed object. Returns null when
 * the criteria are absent or not a filter tree (for example SQL-defined
 * segments), so callers can say so instead of showing nothing.
 */
export function describeSegmentCriteria(input: unknown): SegmentCriteriaDescription | null {
  let parsed: unknown = input;
  if (typeof input === 'string') {
    const decoded = decodeEntities(input);
    if (decoded.length === 0 || decoded.length > MAX_CRITERIA_BYTES) return null;
    try {
      parsed = JSON.parse(decoded) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  const walker: Walker = { nodes: 0, truncated: false, fields: [], conditions: [] };
  const described = describeNode(parsed, 0, walker, true);
  if (!described) return null;

  // A rule that was cut short must never read as the whole rule: dropping a branch
  // of an OR changes who the audience is. Anything over a limit says so in the text
  // itself, so every place that shows or exports it carries the warning.
  const sentence = `Includes records where ${described}.`;
  const tooLong = sentence.length > MAX_CRITERIA_TEXT - TRUNCATION_NOTE.length;
  const truncated = walker.truncated || tooLong || walker.conditions.length > MAX_CRITERIA_CONDITIONS;
  return {
    text: truncated
      ? `${clip(sentence, MAX_CRITERIA_TEXT - TRUNCATION_NOTE.length)}${TRUNCATION_NOTE}`
      : sentence,
    conditions: walker.conditions.slice(0, MAX_CRITERIA_CONDITIONS).map((condition) => clip(condition, 400)),
    fields: dedupeReferences(walker.fields),
    truncated,
  };
}
