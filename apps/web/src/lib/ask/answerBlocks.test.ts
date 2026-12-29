import { describe, expect, it } from 'vitest';
import { answerPlainText, parseAnswerBlocks } from './answerBlocks.ts';
import type { AnswerSegment } from './citations.ts';

const text = (value: string): AnswerSegment => ({ type: 'text', text: value });
const cite = (label: string): AnswerSegment => ({ type: 'citation', text: label, focus: { kind: 'dmo', apiName: label } });

describe('parseAnswerBlocks', () => {
  it('splits paragraphs on blank lines and joins soft line breaks', () => {
    const blocks = parseAnswerBlocks([text('First line\nstill first.\n\nSecond paragraph.')]);
    expect(blocks).toEqual([
      { type: 'p', inline: [{ type: 'text', text: 'First line' }, { type: 'text', text: ' ' }, { type: 'text', text: 'still first.' }] },
      { type: 'p', inline: [{ type: 'text', text: 'Second paragraph.' }] },
    ]);
  });

  it('reads bold and inline code, and nothing else', () => {
    const [block] = parseAnswerBlocks([text('Use **Status__c** and `SUM(x)` but <b>not html</b> or [a link](http://evil.example).')]);
    expect(block).toEqual({
      type: 'p',
      inline: [
        { type: 'text', text: 'Use ' },
        { type: 'bold', text: 'Status__c' },
        { type: 'text', text: ' and ' },
        { type: 'code', text: 'SUM(x)' },
        { type: 'text', text: ' but <b>not html</b> or [a link](http://evil.example).' },
      ],
    });
  });

  it('groups bullets and numbered steps into lists', () => {
    const blocks = parseAnswerBlocks([text('Intro\n- one\n- two\n\n1. first\n2) second')]);
    expect(blocks.map((block) => block.type)).toEqual(['p', 'ul', 'ol']);
    expect(blocks[1]).toEqual({ type: 'ul', items: [[{ type: 'text', text: 'one' }], [{ type: 'text', text: 'two' }]] });
    expect(blocks[2]).toEqual({ type: 'ol', items: [[{ type: 'text', text: 'first' }], [{ type: 'text', text: 'second' }]] });
  });

  it('keeps verified citations inline, in order', () => {
    const [block] = parseAnswerBlocks([text('It comes from '), cite('Product_DLO__dll'), text(' via a join.')]);
    expect(block).toEqual({
      type: 'p',
      inline: [
        { type: 'text', text: 'It comes from ' },
        { type: 'cite', label: 'Product_DLO__dll', focus: { kind: 'dmo', apiName: 'Product_DLO__dll' } },
        { type: 'text', text: ' via a join.' },
      ],
    });
  });

  it('lets a citation sit at the start of a list item without losing it', () => {
    const blocks = parseAnswerBlocks([text('- '), cite('A'), text(' feeds B\n- plain')]);
    expect(blocks).toHaveLength(1);
    const list = blocks[0]!;
    expect(list.type === 'ul' && list.items).toHaveLength(2);
    expect(list.type === 'ul' && list.items[0]!.some((node) => node.type === 'cite')).toBe(true);
  });

  it('copes with empty, whitespace-only, and marker-only answers', () => {
    expect(parseAnswerBlocks([])).toEqual([]);
    expect(parseAnswerBlocks([text('   \n\n  ')])).toEqual([]);
    expect(parseAnswerBlocks([text('-')])).toEqual([{ type: 'p', inline: [{ type: 'text', text: '-' }] }]);
  });

  it('never produces anything but the closed set of node types', () => {
    const hostile = '<script>alert(1)</script> ![x](javascript:alert(1)) [[dmo:X]] **bold** `code`';
    const types = new Set(parseAnswerBlocks([text(hostile)]).flatMap((block) => (block.type === 'p' ? block.inline.map((node) => node.type) : [])));
    for (const type of types) expect(['text', 'bold', 'code', 'cite']).toContain(type);
  });
});

describe('unverified references', () => {
  it('stay visible in the sentence, marked, never as links', () => {
    const [block] = parseAnswerBlocks([text('It also reads '), { type: 'unverified', text: 'dmo:Invented__dlm' }, text('.')]);
    expect(block).toEqual({
      type: 'p',
      inline: [
        { type: 'text', text: 'It also reads ' },
        { type: 'unverified', label: 'dmo:Invented__dlm' },
        { type: 'text', text: '.' },
      ],
    });
  });

  it('copy as plainly marked text', () => {
    expect(answerPlainText([text('Reads '), { type: 'unverified', text: 'dmo:X' }, text('.')])).toBe('Reads (unverified: dmo:X).');
  });
});

describe('answerPlainText', () => {
  it('copies as text, with citations as their labels', () => {
    expect(answerPlainText([text('Feeds '), cite('Account DMO'), text('.\n\n\n\nDone.')])).toBe('Feeds Account DMO.\n\nDone.');
  });

  it('drops bold and code markers, which are only display styling', () => {
    expect(answerPlainText([text('Keeps **completed** rows where `Status__c` is set.')])).toBe('Keeps completed rows where Status__c is set.');
  });
});
