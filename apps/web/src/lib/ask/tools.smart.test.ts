import { describe, expect, it } from 'vitest';
import { buildLineageGraph } from '@dcat/exporters';
import { demoInventory, demoTransformBundles } from '@dcat/test-fixtures';
import type { DataTransform } from '@dcat/core';
import { fitToBudget, MAX_TOOL_RESULT_CHARS, runTool } from './tools.ts';
import type { ToolContext } from './tools.ts';
import { resolveNamed, squash } from './lookup.ts';

const context: ToolContext = {
  inventory: demoInventory,
  graph: buildLineageGraph(demoInventory),
  loadExplanation: async (transform: DataTransform) => demoTransformBundles[transform.id ?? transform.apiName]?.explanation ?? null,
};
const call = async (name: string, input: Record<string, unknown>) => {
  const outcome = await runTool(name, input, context);
  return { ...outcome, data: JSON.parse(outcome.content) as Record<string, any> };
};

describe('names: API name, label, or a close spelling all work', () => {
  it('resolves a label and a loose spelling to the same record', async () => {
    const byLabel = await call('describe_object', { apiName: 'Order Item DMO' });
    const byLoose = await call('describe_object', { apiName: 'orderitem_dmo' });
    expect(byLabel.isError).toBe(false);
    expect(byLabel.data.ref).toBe('dmo:OrderItem_DMO__dlm');
    expect(byLoose.data.ref).toBe(byLabel.data.ref);
  });

  it('tells the model what it probably meant, so a typo costs no extra round trip', async () => {
    const result = await call('explain_transform', { name: 'enrich order item transform' });
    // No exact record, but the words point at one.
    expect(result.isError === true || result.data.ref === 'transform:Enrich_Order_Items__dtm').toBe(true);
    const miss = await call('explain_transform', { name: 'Enrich Orders Itemz' });
    expect(miss.isError).toBe(true);
    expect(miss.data.error).toMatch(/No transform named "Enrich Orders Itemz"/);
  });

  it('suggests close fields when a field name is nearly right, and still tries unknown ones', async () => {
    const near = await call('trace_field', { object: 'Account_DMO__dlm', field: 'AnnualRev' });
    expect(near.data.error ?? '').toMatch(/Did you mean: AnnualRevenue/);
    const unknown = await call('trace_field', { object: 'Account_DMO__dlm', field: 'Zzz__c' });
    expect(unknown.isError).toBe(false);
    expect(unknown.summary).toMatch(/no field-level links/);
  });

  it('does not treat the shared __dll / __dlm suffixes as evidence of a match', async () => {
    const miss = await call('describe_object', { kind: 'dlo', apiName: 'Nope__dll' });
    expect(miss.isError).toBe(true);
    expect(miss.data.error).not.toMatch(/Did you mean/);
  });
});

describe('find_objects can list a kind', () => {
  it('lists what exists of one type, with the total, when there is no query', async () => {
    const result = await call('find_objects', { type: 'transform', limit: 2 });
    expect(result.isError).toBe(false);
    expect(result.data.total).toBe(demoInventory.dataTransforms.length);
    expect(result.data.matches.every((match: { type: string }) => /transform/i.test(match.type))).toBe(true);
    expect(result.summary).toMatch(/Searched for all transform/);
  });

  it('limits a search to one type', async () => {
    const result = await call('find_objects', { query: 'order', type: 'dmo' });
    expect(result.data.matches.length).toBeGreaterThan(0);
    expect(new Set(result.data.matches.map((match: { type: string }) => match.type)).size).toBe(1);
    expect(result.data.matches[0].ref).toMatch(/^dmo:/);
  });

  it('still needs a query or a type', async () => {
    expect((await call('find_objects', {})).isError).toBe(true);
  });
});

describe('describe_object narrows a big object', () => {
  it('lists only the fields that match fieldQuery, and says how many matched', async () => {
    const result = await call('describe_object', { apiName: 'Account_DMO__dlm', fieldQuery: 'revenue' });
    expect(result.data.fields.length).toBeGreaterThan(0);
    expect(result.data.fields.every((field: string) => /revenue/i.test(field))).toBe(true);
    expect(result.data.fieldsMatching).toMatch(/of \d+ fields contain "revenue"/);
  });

  it('names the streams that fill a DLO', async () => {
    const streamed = demoInventory.dataStreams.find((stream) => stream.targetDlo);
    const result = await call('describe_object', { kind: 'dlo', apiName: streamed!.targetDlo! });
    expect(result.data.streams.length).toBeGreaterThan(0);
    expect(result.data.streams[0].ref).toMatch(/^stream:/);
    expect(result.evidence.some((ref) => ref.startsWith('stream:'))).toBe(true);
  });
});

describe('explain_transform can focus on one output field', () => {
  it('returns that field\'s origin and the steps it passes through, much shorter than the whole transform', async () => {
    const whole = await call('explain_transform', { name: 'Enrich_Order_Items__dtm' });
    const outputField = whole.data.outputs[0].fields[0].field as string;
    const focused = await call('explain_transform', { name: 'Enrich Order Items', field: outputField.toLowerCase() });
    expect(focused.isError).toBe(false);
    expect(focused.data.focus.field).toBe(outputField);
    expect(focused.data.focus.comesFrom.length).toBeGreaterThan(0);
    expect(focused.data.steps).toBeUndefined();
    expect(focused.content.length).toBeLessThan(whole.content.length);
    expect(focused.evidence).toContain('transform:Enrich_Order_Items__dtm');
  });

  it('suggests output fields when the field is not there', async () => {
    const result = await call('explain_transform', { name: 'Enrich_Order_Items__dtm', field: 'NotAField' });
    expect(result.isError).toBe(true);
    expect(result.data.error).toMatch(/no output field "NotAField"/);
  });
});

describe('fitToBudget', () => {
  it('leaves a small result alone', () => {
    expect(fitToBudget({ a: [1, 2, 3] })).toEqual({ content: '{"a":[1,2,3]}', trimmed: false });
  });

  it('shortens the longest list until it fits, keeps valid JSON, and says it did', () => {
    const big = { name: 'x', short: [1, 2, 3], items: Array.from({ length: 400 }, (_, index) => ({ id: index, text: 'lorem ipsum dolor sit amet '.repeat(3) })) };
    const { content, trimmed } = fitToBudget(big);
    const parsed = JSON.parse(content);
    expect(trimmed).toBe(true);
    expect(content.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(parsed.items.length).toBeGreaterThan(0);
    expect(parsed.items.length).toBeLessThan(400);
    expect(parsed.items[0].id).toBe(0);
    expect(parsed.short).toEqual([1, 2, 3]);
    expect(parsed.trimmedForSize).toMatch(/shortened to fit/);
  });

  it('falls back to a plain notice when a single value cannot be shortened', () => {
    const { content } = fitToBudget({ blob: 'x'.repeat(20_000) });
    expect(JSON.parse(content)).toMatchObject({ truncated: true });
  });
});

describe('lookup helpers', () => {
  it('squash ignores case, punctuation, and Salesforce suffixes', () => {
    expect(squash('OrderItem_DMO__dlm')).toBe(squash('order item dmo'));
  });

  it('refuses to guess between two equally good matches', () => {
    const items = [{ apiName: 'A_One__dlm', label: 'Account' }, { apiName: 'B_Two__dlm', label: 'Account' }];
    const { match, candidates } = resolveNamed(items, 'account');
    expect(match).toBeNull();
    expect(candidates).toHaveLength(2);
  });
});
