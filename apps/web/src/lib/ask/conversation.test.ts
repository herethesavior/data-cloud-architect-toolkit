// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import { parseAnswerBlocks } from './answerBlocks.ts';
import { verifyCitations } from './citations.ts';
import { suggestFollowUps } from './followUps.ts';
import type { AskResult, ToolTraceEntry } from './orchestrator.ts';
import { answerFileName, answerToMarkdown } from './share.ts';
import { EMPTY_USAGE } from './types.ts';

function trace(name: string, evidence: string[], isError = false): ToolTraceEntry {
  return { id: `${name}-${evidence[0] ?? 'x'}`, name, input: {}, summary: `${name} done`, isError, evidence };
}

function result(overrides: Partial<AskResult> = {}): AskResult {
  return {
    question: 'How is Enrich Order Items built?',
    answer: 'raw',
    report: {
      segments: [
        { type: 'text', text: 'It keeps only **completed** orders, from ' },
        { type: 'citation', text: 'Enrich Order Items', focus: { kind: 'transform', apiName: 'Enrich_Order_Items__dtm' } },
        { type: 'text', text: '.' },
      ],
      verified: 1,
      rejected: [],
    },
    timeline: [],
    trace: [trace('explain_transform', ['transform:Enrich_Order_Items__dtm'])],
    usage: { ...EMPTY_USAGE },
    calls: 2,
    stoppedBy: null,
    grounded: true,
    caveats: ['This answer is about the sample inventory, not a live org.'],
    snapshot: { generatedAt: '2026-11-18T00:00:00.000Z', phase: 'complete', doneFamilies: 14, totalFamilies: 14, liveCount: 0 },
    ...overrides,
  };
}

describe('suggestFollowUps', () => {
  it('offers questions about the records the answer actually looked at, named from the snapshot', () => {
    expect(suggestFollowUps(result(), demoInventory)).toEqual([
      'Which fields does Enrich Order Items produce?',
      'What depends on Enrich Order Items?',
    ]);
  });

  it('leads a broad answer to the narrower ones, and never repeats a question already asked', () => {
    const overview = result({ question: 'Give me an overview of this org', trace: [trace('org_overview', [])] });
    expect(suggestFollowUps(overview, demoInventory)).toEqual(['What looks broken, stale or unused?']);
    expect(suggestFollowUps(overview, demoInventory, ['what looks broken, stale or unused?'])).toEqual([]);
    const health = result({ trace: [trace('health_check', ['stream:Cases_Stream'])] });
    expect(suggestFollowUps(health, demoInventory)[0]).toBe('Which of these matters most?');
  });

  it('offers nothing for an ungrounded or refused answer, a failed lookup, or a record the snapshot does not have', () => {
    expect(suggestFollowUps(result({ grounded: false }), demoInventory)).toEqual([]);
    expect(suggestFollowUps(result({ stoppedBy: 'refusal' }), demoInventory)).toEqual([]);
    expect(suggestFollowUps(result({ trace: [trace('explain_transform', ['transform:Enrich_Order_Items__dtm'], true)] }), demoInventory)).toEqual([]);
    expect(suggestFollowUps(result({ trace: [trace('explain_transform', ['transform:Not_There__dtm'])] }), demoInventory)).toEqual([]);
    expect(suggestFollowUps(result(), null)).toEqual([]);
  });

  it('offers at most three, and never an invented name', () => {
    const many = result({
      trace: [
        trace('describe_object', ['dmo:Account_DMO__dlm']),
        trace('explain_transform', ['transform:Enrich_Order_Items__dtm']),
        trace('get_definition', ['segment:Not_A_Real_Segment']),
      ],
    });
    const suggestions = suggestFollowUps(many, demoInventory);
    expect(suggestions.length).toBeLessThanOrEqual(3);
    expect(suggestions.join(' ')).not.toMatch(/Not_A_Real_Segment/);
  });
});

describe('answerToMarkdown', () => {
  it('writes a note someone outside DCAT can read: the answer with its sources named, the limits, and what it rested on', () => {
    const markdown = answerToMarkdown(result({ skillsUsed: [{ name: 'my-skill', source: 'imported', sha256: 'a', chosen: true }] }), { model: 'claude-haiku-5-5' });
    expect(markdown).toMatch(/^# How is Enrich Order Items built\?\n/);
    expect(markdown).toContain('It keeps only completed orders, from Enrich Order Items.');
    expect(markdown).not.toContain('**');
    expect(markdown).toContain('## Limits of this answer\n- This answer is about the sample inventory, not a live org.');
    expect(markdown).toContain('Sources: Enrich Order Items');
    expect(markdown).toContain('Guided by: my-skill (added by the user)');
    expect(markdown).toMatch(/Written by claude-haiku-5-5 from 1 lookup in a Data 360 metadata inventory made with DCAT\. Snapshot generated 2026-11-18/);
    expect(markdown.endsWith('\n')).toBe(true);
    expect(markdown).not.toMatch(/\n{3,}/);
  });

  it('says so when the inventory was still loading or records were read live, and marks unverified names', () => {
    const loading = answerToMarkdown(result({
      report: { segments: [{ type: 'text', text: 'See ' }, { type: 'unverified', text: 'dmo:Made_Up' }], verified: 0, rejected: ['dmo:Made_Up'] },
      snapshot: { generatedAt: null, phase: 'loading', doneFamilies: 5, totalFamilies: 14, liveCount: 2 },
      caveats: [],
    }), { model: 'm' });
    expect(loading).toContain('(unverified: dmo:Made_Up)');
    expect(loading).toContain('Answered while the inventory was still loading (5 of 14 types of metadata were in). 2 records were read straight from the org.');
    expect(loading).not.toContain('Limits of this answer');
  });

  it('does not count loading a skill as a lookup of the org', () => {
    const markdown = answerToMarkdown(result({ trace: [trace('use_skill', []), trace('explain_transform', ['transform:Enrich_Order_Items__dtm'])] }), { model: 'm' });
    expect(markdown).toContain('from 1 lookup in a Data 360');
  });

  it('names a file from the start of the question, safely', () => {
    expect(answerFileName('How is Enrich Order Items built?')).toBe('dcat-answer-how-is-enrich-order-items-built.md');
    expect(answerFileName('../../etc/passwd <script>')).toBe('dcat-answer-etc-passwd-script.md');
    expect(answerFileName('???')).toBe('dcat-answer-org.md');
    expect(answerFileName('x'.repeat(300)).length).toBeLessThan(70);
  });
});

describe('a record read live', () => {
  const live = new Map([['dmo:individual__dlm', { kind: 'dmo' as const, apiName: 'Individual__dlm', label: 'Individual', retrievedAt: '2026-11-18T00:00:00.000Z' }]]);

  it('is a verified citation that carries what it points at, so it can open once the inventory has it', () => {
    const empty = { ...demoInventory, dmos: [] };
    const report = verifyCitations('It is [[dmo:Individual__dlm]].', empty, new Set(['dmo:individual__dlm']), live);
    expect(report.verified).toBe(1);
    expect(report.segments[1]).toEqual({ type: 'citation', text: 'Individual', live: true, liveRef: { kind: 'dmo', apiName: 'Individual__dlm' } });
    const blocks = parseAnswerBlocks(report.segments);
    expect(blocks[0]).toEqual({ type: 'p', inline: [{ type: 'text', text: 'It is ' }, { type: 'live', label: 'Individual', ref: { kind: 'dmo', apiName: 'Individual__dlm' } }, { type: 'text', text: '.' }] });
  });

  it('is still refused when no lookup in this answer returned it', () => {
    const empty = { ...demoInventory, dmos: [] };
    const report = verifyCitations('It is [[dmo:Individual__dlm]].', empty, new Set(), live);
    expect(report.verified).toBe(0);
    expect(report.rejected).toEqual(['dmo:Individual__dlm']);
  });
});
