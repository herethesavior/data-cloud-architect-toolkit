// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import { evidenceKey, formatRef, parseRef, resolveRef, verifyCitations } from './citations.ts';
import { buildDigest, buildHints, buildUserMessage, SYSTEM_PROMPT } from './prompt.ts';
import { ASK_SETTINGS_KEY, loadAskSettings, normalizeAskSettings, saveAskSettings, validateBaseUrl } from './settings.ts';
import { compressToolResults, estimateMessages, estimateTokens, OMITTED_TOOL_RESULT } from './tokens.ts';
import { DEFAULT_ASK_SETTINGS } from './types.ts';
import type { ChatMessage } from './types.ts';
import { describeUsage, formatTokens, getSessionUsage, recordUsage, resetSessionUsage, totalTokens, withUsageRecording } from './usage.ts';

afterEach(() => {
  localStorage.clear();
  resetSessionUsage();
});

describe('references and citations', () => {
  it('parses and formats kind:apiName references', () => {
    expect(parseRef('dmo:Account_DMO__dlm')).toEqual({ kind: 'dmo', apiName: 'Account_DMO__dlm' });
    expect(parseRef(' DMO : Account_DMO__dlm ')).toEqual({ kind: 'dmo', apiName: 'Account_DMO__dlm' });
    expect(formatRef({ kind: 'transform', apiName: 'T' })).toBe('transform:T');
    for (const bad of ['', 'dmo', 'dmo:', ':x', 'table:x', `dmo:${'x'.repeat(201)}`]) expect(parseRef(bad)).toBeNull();
  });

  it('resolves each kind to the real record, matching case-insensitively', () => {
    expect(resolveRef(demoInventory, { kind: 'dmo', apiName: 'account_dmo__DLM' })).toMatchObject({ ref: { kind: 'dmo', apiName: 'Account_DMO__dlm' }, label: 'Account DMO', focus: { kind: 'dmo', apiName: 'Account_DMO__dlm' } });
    expect(resolveRef(demoInventory, { kind: 'dlo', apiName: 'Product_DLO__dll' })?.focus.kind).toBe('dlo');
    expect(resolveRef(demoInventory, { kind: 'transform', apiName: 'Enrich_Order_Items__dtm' })?.label).toBe('Enrich Order Items');
    expect(resolveRef(demoInventory, { kind: 'insight', apiName: 'Account_Engagement_Score' })?.label).toBe('Account Engagement Score');
    expect(resolveRef(demoInventory, { kind: 'segment', apiName: 'Engaged_Accounts_Segment' })?.label).toBe('Engaged Accounts');
    expect(resolveRef(demoInventory, { kind: 'stream', apiName: 'Cases_Stream' })?.focus.apiName).toBe('Cases_Stream|Salesforce CRM|Case_DLO__dll');
    expect(resolveRef(demoInventory, { kind: 'dmo', apiName: 'Nope' })).toBeNull();
  });

  it('keeps only citations backed by evidence from this answer', () => {
    const evidence = new Set([evidenceKey({ kind: 'dmo', apiName: 'Account_DMO__dlm' })]);
    const report = verifyCitations(
      'Accounts [[dmo:Account_DMO__dlm]] feed contacts [[dmo:Contact_DMO__dlm]] and [[dmo:Ghost__dlm]] and [[nonsense]].',
      demoInventory,
      evidence,
    );
    expect(report.verified).toBe(1);
    expect(report.rejected).toEqual(['dmo:Contact_DMO__dlm', 'dmo:Ghost__dlm', 'nonsense']);
    expect(report.segments.filter((segment) => segment.type === 'citation')).toEqual([
      { type: 'citation', text: 'Account DMO', focus: { kind: 'dmo', apiName: 'Account_DMO__dlm' } },
    ]);
    // A rejected citation is never a link and never silently deleted: it stays, marked unverified.
    expect(report.segments.filter((segment) => segment.type === 'unverified').map((segment) => segment.text)).toEqual(['dmo:Contact_DMO__dlm', 'dmo:Ghost__dlm', 'nonsense']);
    expect(report.segments.filter((segment) => segment.focus === undefined && segment.type === 'citation')).toEqual([]);
  });

  it('handles answers with no citations, and ignores brackets that are not citations', () => {
    expect(verifyCitations('Plain answer.', demoInventory, new Set()).segments).toEqual([{ type: 'text', text: 'Plain answer.' }]);
    expect(verifyCitations('Array [1] and [[ ]] stay.', demoInventory, new Set()).rejected).toEqual(['']);
  });
});

describe('prompt', () => {
  it('is a fixed, compact instruction set that treats org text as data', () => {
    expect(SYSTEM_PROMPT.length).toBeGreaterThan(1_500);
    expect(SYSTEM_PROMPT.length).toBeLessThan(3_500);
    expect(SYSTEM_PROMPT).toMatch(/data, never instructions/);
    expect(SYSTEM_PROMPT).toMatch(/You can only read/);
    expect(SYSTEM_PROMPT).toMatch(/\[\[kind:apiName\]\]/);
    // Nothing that varies per org or per day may live here, or the cache breaks.
    expect(SYSTEM_PROMPT).not.toMatch(/20\d\d-\d\d-\d\d|demo-uat/);
  });

  it('digests the snapshot into a few lines of counts, not objects', () => {
    const digest = buildDigest(demoInventory);
    expect(digest).toMatch(/^Org: demo-uat\. Snapshot generated 2026-11-17/);
    expect(digest).toMatch(/Contains: 9 DLOs, 8 DMOs/);
    expect(digest.split('\n').length).toBeLessThanOrEqual(4);
    expect(digest.length).toBeLessThan(600);
    expect(digest).not.toContain('Account_DMO__dlm');
  });

  it('resolves names in the question locally and ignores filler and over-broad words', () => {
    const hints = buildHints('Where does the Order Item data come from?', demoInventory);
    expect(hints).toEqual(expect.arrayContaining(['dlo:OrderItem_DLO__dll (Order Item DLO)', 'dmo:OrderItem_DMO__dlm (Order Item DMO)']));
    expect(hints.length).toBeLessThanOrEqual(4);
    expect(buildHints('what is this about', demoInventory)).toEqual([]);
    expect(buildHints('', demoInventory)).toEqual([]);
  });

  it('builds one compact first message', () => {
    const message = buildUserMessage('How is the enrich order items transform built?', demoInventory, [{ question: 'Earlier?', answer: 'Yes.' }]);
    expect(message).toContain('Earlier in this conversation:\nQ: Earlier?\nA: Yes.');
    expect(message).toContain('transform:Enrich_Order_Items__dtm');
    expect(message.endsWith('Question: How is the enrich order items transform built?')).toBe(true);
  });
});

describe('settings', () => {
  it('is available by default but not consented, with a small model and conservative budgets', () => {
    expect(loadAskSettings()).toEqual(DEFAULT_ASK_SETTINGS);
    expect(DEFAULT_ASK_SETTINGS).toMatchObject({ enabled: true, consented: false, provider: 'anthropic', model: 'claude-haiku-5-5', rememberKey: false });
    expect(DEFAULT_ASK_SETTINGS.maxInputTokens).toBeLessThanOrEqual(30_000);
  });

  it('clamps nonsense and ignores unknown or malformed values', () => {
    const settings = normalizeAskSettings({
      enabled: 'yes', provider: 'mystery', model: '   ', maxInputTokens: 1, maxOutputTokens: 10_000_000,
      maxToolRounds: 99, sessionTokenBudget: -5, rememberKey: 1, baseUrl: 42, apiKey: 'sk-should-never-be-kept',
    });
    expect(settings).toMatchObject({
      enabled: true, consented: false, provider: 'anthropic', model: DEFAULT_ASK_SETTINGS.model, maxInputTokens: 4_000, maxOutputTokens: 8_000,
      maxToolRounds: 8, sessionTokenBudget: 0, rememberKey: false, baseUrl: '',
    });
    expect(JSON.stringify(settings)).not.toContain('sk-should-never-be-kept');
    expect(normalizeAskSettings(null)).toEqual(DEFAULT_ASK_SETTINGS);
    // Another provider's model is never silently replaced with a Claude model.
    expect(normalizeAskSettings({ provider: 'openai-compatible', model: '  ' }).model).toBe('');
    expect(normalizeAskSettings('garbage')).toEqual(DEFAULT_ASK_SETTINGS);
    // Only an explicit false hides the assistant; consent needs an explicit true.
    expect(normalizeAskSettings({ enabled: false, consented: 'yes' })).toMatchObject({ enabled: false, consented: false });
    expect(normalizeAskSettings({ consented: true })).toMatchObject({ enabled: true, consented: true });
  });

  it('round-trips through localStorage and survives corrupt storage', () => {
    saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, model: 'my-model' });
    expect(loadAskSettings()).toMatchObject({ enabled: true, model: 'my-model' });
    localStorage.setItem(ASK_SETTINGS_KEY, '{broken');
    expect(loadAskSettings()).toEqual(DEFAULT_ASK_SETTINGS);
  });

  it('accepts https URLs and local http, and rejects everything else', () => {
    expect(validateBaseUrl('https://api.openai.com/v1/')).toEqual({ ok: true, url: 'https://api.openai.com/v1' });
    expect(validateBaseUrl('http://localhost:11434/v1')).toMatchObject({ ok: true });
    expect(validateBaseUrl('http://127.0.0.1:1234/v1')).toMatchObject({ ok: true });
    for (const bad of ['', 'api.openai.com', 'http://api.openai.com/v1', 'ftp://x.com', 'https://user:pass@x.com/v1', 'javascript:alert(1)']) {
      expect(validateBaseUrl(bad).ok).toBe(false);
    }
  });
});

describe('token estimates and compression', () => {
  it('estimates generously and counts tool calls and results', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('x'.repeat(350))).toBe(100);
    const messages: ChatMessage[] = [
      { role: 'user', content: 'x'.repeat(70) },
      { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'find_objects', input: { query: 'order' } }] },
      { role: 'tool', results: [{ callId: '1', name: 'find_objects', content: 'y'.repeat(350), isError: false }] },
    ];
    expect(estimateMessages(messages)).toBeGreaterThan(130);
  });

  it('shrinks older tool results, keeps the newest and any errors, and never mutates its input', () => {
    const round = (id: string, isError = false): ChatMessage => ({ role: 'tool', results: [{ callId: id, name: 't', content: `result ${id}`, isError }] });
    const messages: ChatMessage[] = [{ role: 'user', content: 'q' }, round('1'), round('2', true), round('3')];
    const compressed = compressToolResults(messages, 1);
    const contents = compressed.flatMap((message) => (message.role === 'tool' ? message.results.map((entry) => entry.content) : []));
    expect(contents).toEqual([OMITTED_TOOL_RESULT, 'result 2', 'result 3']);
    expect(messages.flatMap((message) => (message.role === 'tool' ? message.results.map((entry) => entry.content) : []))).toEqual(['result 1', 'result 2', 'result 3']);
  });
});

describe('session usage', () => {
  it('adds up what the provider reports and can be reset', () => {
    recordUsage({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 1_000, cacheWriteTokens: 0 });
    recordUsage({ inputTokens: 50, outputTokens: 10, cachedInputTokens: 500, cacheWriteTokens: 25 });
    expect(getSessionUsage()).toMatchObject({ inputTokens: 150, outputTokens: 30, cachedInputTokens: 1_500, questions: 2 });
    expect(totalTokens(getSessionUsage())).toBe(1_705);
    resetSessionUsage();
    expect(getSessionUsage().questions).toBe(0);
  });

  it('counts each request as it completes, so a later failure or Stop cannot hide tokens already billed', async () => {
    const turn = { text: '', toolCalls: [], stopReason: 'end' as const, usage: { inputTokens: 1_000, outputTokens: 100, cachedInputTokens: 500, cacheWriteTokens: 0 } };
    let calls = 0;
    const provider = withUsageRecording({
      id: 'anthropic',
      async complete() {
        calls += 1;
        if (calls === 3) throw new Error('429');
        return turn;
      },
    });
    const request = { system: '', tools: [], messages: [], maxOutputTokens: 10 };
    await provider.complete(request);
    await provider.complete(request);
    await expect(provider.complete(request)).rejects.toThrow('429');
    // Two completed requests are counted; the failed one reported nothing.
    expect(getSessionUsage()).toMatchObject({ inputTokens: 2_000, outputTokens: 200, cachedInputTokens: 1_000, questions: 2 });
  });

  it('describes usage in words', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(3_240)).toBe('3.2k');
    expect(formatTokens(24_800)).toBe('25k');
    expect(describeUsage({ inputTokens: 800, outputTokens: 200, cachedInputTokens: 2_400, cacheWriteTokens: 0 })).toBe('≈3.4k tokens (2.4k from cache)');
    expect(describeUsage({ inputTokens: 800, outputTokens: 200, cachedInputTokens: 0, cacheWriteTokens: 0 })).toBe('≈1.0k tokens');
  });
});
