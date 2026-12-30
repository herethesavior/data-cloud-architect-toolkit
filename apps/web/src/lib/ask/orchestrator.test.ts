import { describe, expect, it, vi } from 'vitest';
import { buildLineageGraph } from '@dcat/exporters';
import { demoInventory, demoTransformBundles } from '@dcat/test-fixtures';
import type { DataTransform } from '@dcat/core';
import { describeCall, runAsk, tidyThought, unsupportedNames } from './orchestrator.ts';
import type { AskRunInput } from './orchestrator.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
import { estimateTokens } from './tokens.ts';
import { toolSpecs } from './tools.ts';
import type { ToolContext } from './tools.ts';
import { AskError, DEFAULT_ASK_SETTINGS } from './types.ts';
import type { LlmProvider, LlmRequest, LlmTurn, LlmUsage } from './types.ts';

const usage = (inputTokens: number, outputTokens = 50, cachedInputTokens = 0): LlmUsage => ({ inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens: 0 });

const toolTurn = (...calls: Array<[string, Record<string, unknown>]>): LlmTurn => ({
  text: '',
  toolCalls: calls.map(([name, input], index) => ({ id: `call_${name}_${index}`, name, input })),
  usage: usage(1_000),
  stopReason: 'tool_use',
});

const answerTurn = (text: string, extra: Partial<LlmTurn> = {}): LlmTurn => ({ text, toolCalls: [], usage: usage(1_400, 120, 900), stopReason: 'end', ...extra });

/** A provider that plays back scripted turns and records every request it receives. */
function scripted(turns: Array<LlmTurn | ((request: LlmRequest) => LlmTurn)>) {
  const requests: LlmRequest[] = [];
  const provider: LlmProvider = {
    id: 'anthropic',
    async complete(request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      const next = turns[Math.min(requests.length - 1, turns.length - 1)]!;
      return typeof next === 'function' ? next(request) : next;
    },
  };
  return { provider, requests };
}

const tools: ToolContext = {
  inventory: demoInventory,
  graph: buildLineageGraph(demoInventory),
  loadExplanation: async (transform: DataTransform) => demoTransformBundles[transform.id ?? transform.apiName]?.explanation ?? null,
};

function run(provider: LlmProvider, question: string, overrides: Partial<AskRunInput> = {}) {
  return runAsk({
    question,
    inventory: demoInventory,
    mode: 'demo',
    provider,
    settings: { ...DEFAULT_ASK_SETTINGS, enabled: true },
    prior: [],
    tools,
    ...overrides,
  });
}

describe('runAsk: a grounded answer', () => {
  it('looks things up locally, feeds the evidence back, and verifies what the model cites', async () => {
    const { provider, requests } = scripted([
      toolTurn(['explain_transform', { name: 'Enrich_Order_Items__dtm' }]),
      answerTurn("It keeps only completed orders [[transform:Enrich_Order_Items__dtm]]. It also reads [[dmo:Account_DMO__dlm]] and [[dmo:Made_Up__dlm]]."),
    ]);
    const result = await run(provider, 'How are order items enriched?');

    expect(result.calls).toBe(2);
    expect(result.grounded).toBe(true);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]).toMatchObject({ name: 'explain_transform', isError: false, evidence: ['transform:Enrich_Order_Items__dtm'] });

    // The second request carries the local tool result back to the model.
    const toolMessage = requests[1]!.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.role === 'tool' && toolMessage.results[0]!.content).toContain("Keep only rows where Status__c is 'Completed'");

    // Only a citation backed by evidence from this answer survives.
    expect(result.report.verified).toBe(1);
    expect(result.report.rejected).toEqual(['dmo:Account_DMO__dlm', 'dmo:Made_Up__dlm']);
    expect(result.caveats).toContain('2 references could not be verified against the snapshot and are marked unverified.');
    // They stay visible in the text, marked, rather than being silently deleted.
    expect(result.report.segments.filter((segment) => segment.type === 'unverified').map((segment) => segment.text)).toEqual(['dmo:Account_DMO__dlm', 'dmo:Made_Up__dlm']);
    expect(result.caveats).toContain('This answer is about the sample inventory, not a live org.');
  });

  it('sums the provider-reported usage across every request', async () => {
    const { provider } = scripted([toolTurn(['list_gaps', {}]), answerTurn('Done.')]);
    const result = await run(provider, 'What is missing?');
    expect(result.usage).toEqual({ inputTokens: 2_400, outputTokens: 170, cachedInputTokens: 900, cacheWriteTokens: 0 });
  });

  it('runs several lookups from one step together and returns them in a single tool message', async () => {
    const { provider, requests } = scripted([
      toolTurn(['find_objects', { query: 'order' }], ['list_gaps', {}]),
      answerTurn('Found them.'),
    ]);
    const result = await run(provider, 'Anything about orders, and is the snapshot complete?');
    const toolMessages = requests[1]!.messages.filter((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]!.role === 'tool' && toolMessages[0]!.results.map((entry) => entry.name)).toEqual(['find_objects', 'list_gaps']);
    expect(result.trace.map((entry) => entry.name)).toEqual(['find_objects', 'list_gaps']);
  });

  it('reports progress as it works', async () => {
    const { provider } = scripted([toolTurn(['list_gaps', {}]), answerTurn('ok')]);
    const events: string[] = [];
    await run(provider, 'q', { onProgress: (event) => events.push(`${event.type}:${event.label}`) });
    expect(events[0]).toBe('asking:Reading your question…');
    expect(events.some((event) => event.startsWith('tool:Checking what is missing'))).toBe(true);
    expect(events.some((event) => event.startsWith('tool-done:Checked completeness'))).toBe(true);
  });
});

describe('runAsk: honesty guards', () => {
  it('flags an answer that consulted nothing', async () => {
    const { provider } = scripted([answerTurn('Probably a lot of objects.')]);
    const result = await run(provider, 'How many things are there?');
    expect(result.grounded).toBe(false);
    expect(result.caveats[0]).toBe('No metadata lookup supported this answer, so treat it as unverified.');
  });

  it('reports failed lookups instead of hiding them', async () => {
    const { provider } = scripted([toolTurn(['describe_object', { kind: 'dmo', apiName: 'Nope__dlm' }]), answerTurn('I could not find it.')]);
    const result = await run(provider, 'Describe Nope');
    expect(result.trace[0]!.isError).toBe(true);
    expect(result.grounded).toBe(false);
    expect(result.caveats).toContain('1 lookup could not be completed, so the answer may be incomplete.');
  });

  it('tells the model about unknown tools and malformed arguments without crashing', async () => {
    const { provider, requests } = scripted([
      { text: '', usage: usage(500), stopReason: 'tool_use', toolCalls: [
        { id: 'a', name: 'drop_table', input: {} },
        { id: 'b', name: 'find_objects', input: {}, malformed: true },
      ] },
      answerTurn('I could not do that.'),
    ]);
    const result = await run(provider, 'Delete everything');
    const toolMessage = requests[1]!.messages.find((message) => message.role === 'tool');
    const results = toolMessage?.role === 'tool' ? toolMessage.results : [];
    expect(results.map((entry) => entry.isError)).toEqual([true, true]);
    expect(results[0]!.content).toMatch(/Unknown tool/);
    expect(results[1]!.content).toMatch(/not valid JSON/);
    expect(result.answer).toBe('I could not do that.');
  });

  it('answers every call the provider made, even the ones beyond the per-step limit', async () => {
    const many = Array.from({ length: 9 }, (_, index) => ['find_objects', { query: `order ${index}` }] as [string, Record<string, unknown>]);
    const { provider, requests } = scripted([toolTurn(...many), answerTurn('done')]);
    await run(provider, 'lots');
    const toolMessage = requests[1]!.messages.find((message) => message.role === 'tool');
    const results = toolMessage?.role === 'tool' ? toolMessage.results : [];
    expect(results).toHaveLength(9);
    expect(results.filter((entry) => entry.isError)).toHaveLength(3);
  });

  it('shows the model refusing instead of inventing an answer', async () => {
    const { provider } = scripted([answerTurn('', { stopReason: 'refusal' })]);
    const result = await run(provider, 'something');
    expect(result.stoppedBy).toBe('refusal');
    expect(result.caveats).toContain('The provider declined to answer this request.');
  });
});

describe('runAsk: token budgets', () => {
  it('stops after the configured tool rounds and makes one last call that forbids tools but still declares them', async () => {
    const { provider, requests } = scripted([toolTurn(['list_gaps', {}]), toolTurn(['list_gaps', {}]), answerTurn('Best effort.')]);
    const result = await run(provider, 'Keep looking', { settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, maxToolRounds: 2 } });
    expect(result.calls).toBe(3);
    // The history holds tool calls, and providers reject those without tool definitions,
    // so the final round keeps the definitions and only forbids calling them.
    expect(requests[2]!.tools).toHaveLength(10);
    expect(requests[2]!.toolChoice).toBe('none');
    expect(requests[2]!.messages.some((message) => message.role === 'tool')).toBe(true);
    expect(requests[0]!.toolChoice).toBeUndefined();
    expect(requests[1]!.toolChoice).toBeUndefined();
    const last = requests[2]!.messages[requests[2]!.messages.length - 1]!;
    expect(last.role === 'user' && last.content).toMatch(/used all your lookups/);
    expect(result.stoppedBy).toBe('tool-rounds');
    expect(result.caveats).toContain('The assistant reached its lookup limit before it could check everything.');
  });

  it('refuses to send a request larger than the input budget, and never calls the provider', async () => {
    const complete = vi.fn();
    const result = await run({ id: 'anthropic', complete }, 'q', { settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, maxInputTokens: 1_000 } });
    expect(complete).not.toHaveBeenCalled();
    expect(result.calls).toBe(0);
    expect(result.stoppedBy).toBe('input-budget');
    expect(result.answer).toMatch(/could not finish an answer/);
  });

  it('shrinks older tool results before giving up on a request that has grown too large', async () => {
    const bulky = (request: LlmRequest) => {
      const rounds = request.messages.filter((message) => message.role === 'tool').length;
      return rounds < 3 ? toolTurn(['describe_object', { kind: 'dmo', apiName: 'Account_DMO__dlm' }]) : answerTurn('Enough.');
    };
    const { provider, requests } = scripted([bulky]);
    const baseline = estimateTokens(SYSTEM_PROMPT) + estimateTokens(JSON.stringify(toolSpecs()));
    await run(provider, 'Tell me about accounts', { settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, maxInputTokens: baseline + 900 } });
    const lastRequest = requests[requests.length - 1]!;
    const toolContents = lastRequest.messages.flatMap((message) => (message.role === 'tool' ? message.results.map((entry) => entry.content) : []));
    expect(toolContents.length).toBeGreaterThan(1);
    expect(toolContents[0]).toMatch(/omitted to save tokens/);
    expect(toolContents[toolContents.length - 1]).not.toMatch(/omitted to save tokens/);
  });

  it('refuses a new question once the session budget is spent', async () => {
    const complete = vi.fn();
    await expect(run({ id: 'anthropic', complete }, 'q', {
      settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, sessionTokenBudget: 10_000 },
      sessionUsed: 10_000,
    })).rejects.toMatchObject({ code: 'budget' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('treats a session budget of zero as no limit', async () => {
    const { provider } = scripted([answerTurn('Fine.')]);
    const result = await run(provider, 'q', { settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, sessionTokenBudget: 0 }, sessionUsed: 9_999_999 });
    expect(result.answer).toBe('Fine.');
  });

  it('marks an answer that hit the output limit', async () => {
    const { provider } = scripted([answerTurn('Partial answer', { stopReason: 'max_tokens' })]);
    const result = await run(provider, 'q');
    expect(result.stoppedBy).toBe('output-limit');
    expect(result.caveats).toContain('The answer was cut off at the output token limit you set.');
  });
});

describe('runAsk: cancelling and failing', () => {
  it('stops as soon as it is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const complete = vi.fn();
    await expect(run({ id: 'anthropic', complete }, 'q', { signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('lets a provider failure reach the caller as a readable error', async () => {
    const provider: LlmProvider = { id: 'anthropic', complete: async () => { throw new AskError('auth', 'The provider did not accept the API key.'); } };
    await expect(run(provider, 'q')).rejects.toMatchObject({ code: 'auth', message: 'The provider did not accept the API key.' });
  });
});

describe('runAsk: what is sent to the provider', () => {
  it('sends the same cached prefix every time and nothing org-specific in it', async () => {
    const first = scripted([answerTurn('a')]);
    const second = scripted([answerTurn('b')]);
    await run(first.provider, 'one question');
    await run(second.provider, 'a completely different question');
    expect(first.requests[0]!.system).toBe(second.requests[0]!.system);
    expect(JSON.stringify(first.requests[0]!.tools)).toBe(JSON.stringify(second.requests[0]!.tools));
    expect(first.requests[0]!.system).toBe(SYSTEM_PROMPT);
    expect(SYSTEM_PROMPT).not.toContain('demo-uat');
  });

  it('keeps the cacheable prefix above the 512-token minimum and well under budget', () => {
    const prefix = estimateTokens(SYSTEM_PROMPT) + estimateTokens(JSON.stringify(toolSpecs()));
    expect(prefix).toBeGreaterThan(600);
    expect(prefix).toBeLessThan(3_500);
  });

  it('puts the question, a few counts, and local hints in the first message, and no records', async () => {
    const { provider, requests } = scripted([answerTurn('ok')]);
    await run(provider, 'Where does Order Item come from?');
    const first = requests[0]!.messages[0]!;
    const content = first.role === 'user' ? first.content : '';
    expect(content).toContain('Question: Where does Order Item come from?');
    expect(content).toMatch(/Contains: \d+ DLOs, \d+ DMOs/);
    expect(content).toContain('dmo:OrderItem_DMO__dlm');
    // The snapshot is never sent: no field lists and no API payloads.
    expect(content.length).toBeLessThan(1_200);
    expect(content).not.toContain('AnnualRevenue');
  });

  it('adds recent conversation as plain text, never as tool output', async () => {
    const { provider, requests } = scripted([answerTurn('ok')]);
    await run(provider, 'And its owner?', { prior: [{ question: 'What is Account?', answer: 'The account object.' }] });
    const first = requests[0]!.messages[0]!;
    expect(first.role === 'user' && first.content).toContain('Q: What is Account?\nA: The account object.');
  });

  it('keeps the whole question inside a sensible size', async () => {
    const { provider, requests } = scripted([answerTurn('ok')]);
    await run(provider, 'x'.repeat(20_000));
    const first = requests[0]!.messages[0]!;
    expect(first.role === 'user' && first.content.length).toBeLessThan(2_000);
  });
});

describe('runAsk: session budget holds within a question, not only before it', () => {
  it('stops before the next request once the session budget is reached, and says why', async () => {
    const heavy = (): LlmTurn => ({ ...toolTurn(['find_objects', { query: 'order' }]), usage: usage(6_000) });
    const { provider, requests } = scripted([heavy, heavy, heavy, answerTurn('never reached')]);
    const result = await run(provider, 'How are order items enriched?', {
      settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, sessionTokenBudget: 10_000 },
      sessionUsed: 2_000,
    });
    // The first request is allowed (2,000 used of 10,000); after it, 8,050 are used; after the second, 14,100 > 10,000.
    expect(requests.length).toBeLessThanOrEqual(3);
    expect(result.stoppedBy).toBe('session-budget');
    expect(result.answer).toMatch(/token budget you set/);
    expect(result.caveats.join(' ')).toMatch(/session reached the token budget/);
  });

  it('still refuses to start when the budget was already spent', async () => {
    const { provider } = scripted([answerTurn('x')]);
    await expect(run(provider, 'q', { settings: { ...DEFAULT_ASK_SETTINGS, enabled: true, sessionTokenBudget: 1_000 }, sessionUsed: 1_000 })).rejects.toMatchObject({ code: 'budget' });
  });
});

describe('runAsk: pressing Stop', () => {
  it('is reported as stopped, whatever the SDK calls its abort error', async () => {
    const controller = new AbortController();
    const provider: LlmProvider = {
      id: 'openai-compatible',
      async complete() {
        controller.abort();
        throw Object.assign(new Error('Request was aborted.'), { name: 'Error' });
      },
    };
    await expect(run(provider, 'q', { signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
  });
});

describe('runAsk: showing its thinking', () => {
  it('surfaces what the model says before a lookup, then the lookup, in order', async () => {
    const { provider } = scripted([
      { ...toolTurn(['explain_transform', { name: 'Enrich_Order_Items__dtm' }]), text: 'I will read how **Enrich Order Items** filters orders. [[transform:Enrich_Order_Items__dtm]]' },
      answerTurn('It keeps completed orders [[transform:Enrich_Order_Items__dtm]].'),
    ]);
    const events: Array<{ type: string; label: string }> = [];
    const result = await run(provider, 'How are order items enriched?', { onProgress: (event) => events.push({ type: event.type, label: event.label }) });

    expect(events.filter((event) => event.type !== 'asking').map((event) => event.type)).toEqual(['thought', 'tool', 'tool-done']);
    expect(events.find((event) => event.type === 'thought')!.label).toBe('I will read how Enrich Order Items filters orders.');
    expect(events.find((event) => event.type === 'tool')!.label).toBe('Reading how Enrich_Order_Items__dtm is built');
    expect(result.timeline.map((entry) => entry.type)).toEqual(['thought', 'step']);
    expect(result.timeline[1]).toMatchObject({ type: 'step', isError: false, text: 'Reading how Enrich_Order_Items__dtm is built' });
  });

  it('describes each lookup in plain words', () => {
    expect(describeCall('find_objects', { query: 'order' })).toBe('Searching for "order"');
    expect(describeCall('find_objects', { type: 'transform' })).toBe('Listing transform');
    expect(describeCall('trace_field', { object: 'A', field: 'b', direction: 'downstream' })).toBe('Tracing A.b forward');
    expect(describeCall('analyze_impact', { object: 'A' })).toBe('Checking what depends on A');
    expect(describeCall('list_gaps', {})).toBe('Checking what is missing from the snapshot');
  });

  it('tidies a note: no citation markup or styling, one line, bounded', () => {
    expect(tidyThought('Checking **this**\n`now` [[dmo:X__dlm]]')).toBe('Checking this now');
    expect(tidyThought('x'.repeat(500)).length).toBe(280);
  });
});

describe('runAsk: accuracy guards', () => {
  it('asks a model that skipped the lookups to check first, once, then lets it answer', async () => {
    const { provider, requests } = scripted([
      answerTurn('It probably filters on status.'),
      toolTurn(['explain_transform', { name: 'Enrich_Order_Items__dtm' }]),
      answerTurn('It keeps completed orders [[transform:Enrich_Order_Items__dtm]].'),
    ]);
    const result = await run(provider, 'How is Enrich Order Items built?');
    expect(requests).toHaveLength(3);
    const second = requests[1]!.messages;
    expect(second[second.length - 1]).toMatchObject({ role: 'user', content: expect.stringMatching(/Do not answer from memory/) });
    expect(result.grounded).toBe(true);
    expect(result.answer).toMatch(/completed orders/);
  });

  it('does not nag for small talk, and nudges at most once', async () => {
    const chat = scripted([answerTurn('Hello! Ask me about this org.')]);
    await run(chat.provider, 'hi there');
    expect(chat.requests).toHaveLength(1);

    const stubborn = scripted([answerTurn('From memory.')]);
    await run(stubborn.provider, 'How is Enrich Order Items built?');
    expect(stubborn.requests).toHaveLength(2);
  });

  it('names identifiers in the answer that no lookup returned', async () => {
    const { provider } = scripted([
      toolTurn(['describe_object', { apiName: 'Account_DMO__dlm' }]),
      answerTurn('It has `AnnualRevenue` and also `Made_Up_Field__c`.'),
    ]);
    const result = await run(provider, 'What fields does Account have?');
    expect(result.caveats.join(' ')).toMatch(/did not appear in any lookup.*Made_Up_Field__c/);
    expect(result.caveats.join(' ')).not.toMatch(/AnnualRevenue[,.]/);
  });

  it('knows which names are real: those in lookups or in the question are not flagged', () => {
    expect(unsupportedNames('Uses `Order_DLO__dll` and `Total.Amount`.', 'order_dlo__dll total.amount')).toEqual([]);
    expect(unsupportedNames('Uses `Ghost__c`, `word`, and `ghost__c`.', 'nothing')).toEqual(['Ghost__c']);
  });
});
