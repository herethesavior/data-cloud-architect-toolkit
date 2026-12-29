// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MAX_TABLE_ROWS, parseAnswerBlocks } from '../../lib/ask/answerBlocks.ts';
import type { AnswerSegment } from '../../lib/ask/citations.ts';
import { AnswerView } from './AnswerView.tsx';

afterEach(cleanup);

const text = (value: string): AnswerSegment => ({ type: 'text', text: value });
const cite: AnswerSegment = { type: 'citation', text: 'Account DMO', focus: { kind: 'dmo', apiName: 'Account_DMO__dlm' } };
const parse = (...segments: AnswerSegment[]) => parseAnswerBlocks(segments);

describe('tables', () => {
  const table = [
    '| Field | Comes from | Rule |',
    '| :--- | :---: | ---: |',
    '| Total | Order.Amount | SUM |',
    '| Region | Account.Region | none |',
  ].join('\n');

  it('parses a markdown table with alignment', () => {
    const [block] = parse(text(table));
    expect(block).toMatchObject({ type: 'table', align: ['left', 'center', 'right'], truncated: false });
    if (block?.type !== 'table') throw new Error('not a table');
    expect(block.header).toHaveLength(3);
    expect(block.rows).toHaveLength(2);
    expect(block.rows[0]![1]).toEqual([{ type: 'text', text: 'Order.Amount' }]);
  });

  it('renders as a real table with column headers, and keeps citations clickable inside cells', () => {
    const onOpen = vi.fn();
    const segments = [text('| Object | Role |\n| --- | --- |\n| '), cite, text(' | target |')];
    render(<AnswerView blocks={parseAnswerBlocks(segments)} onOpen={onOpen} />);
    const grid = screen.getByRole('table');
    expect(within(grid).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Object', 'Role']);
    fireEvent.click(within(grid).getByRole('link', { name: 'Account DMO' }));
    expect(onOpen).toHaveBeenCalledWith({ kind: 'dmo', apiName: 'Account_DMO__dlm' });
  });

  it('does not treat pipes in ordinary prose as a table, and caps huge tables', () => {
    expect(parse(text('Use a | b to choose.'))[0]).toMatchObject({ type: 'p' });
    const many = ['| a |', '| - |', ...Array.from({ length: MAX_TABLE_ROWS + 20 }, (_, index) => `| r${index} |`)].join('\n');
    const [block] = parse(text(many));
    expect(block).toMatchObject({ type: 'table', truncated: true });
    if (block?.type === 'table') expect(block.rows).toHaveLength(MAX_TABLE_ROWS);
  });
});

describe('code and diagrams', () => {
  const diagram = '```\nProduct_DLO  ──►  Enrich  ──►  OrderItem_DMO\n   |              |\n   +--- filter ---+\n```';

  it('keeps fenced text exactly as written, including spacing, markup, and **stars**', () => {
    const [block] = parse(text(`Before\n\n\`\`\`sql\nSELECT a  <b>x</b> **y**\nFROM t\n\`\`\`\n\nAfter`));
    expect(parseAnswerBlocks([text('Before\n\n```sql\nSELECT a  <b>x</b> **y**\nFROM t\n```\n\nAfter')]).map((entry) => entry.type)).toEqual(['p', 'code', 'p']);
    expect(block).toMatchObject({ type: 'p' });
    const code = parse(text('```sql\nSELECT a  <b>x</b> **y**\nFROM t\n```'))[0]!;
    expect(code).toEqual({ type: 'code', lang: 'sql', text: 'SELECT a  <b>x</b> **y**\nFROM t' });
  });

  it('shows an ASCII diagram in a preformatted block that can be copied', () => {
    const { container } = render(<AnswerView blocks={parse(text(diagram))} />);
    const pre = container.querySelector('pre')!;
    expect(pre.textContent).toContain('Product_DLO  ──►  Enrich');
    expect(pre.querySelector('code')).not.toBeNull();
    expect(screen.getByRole('button', { name: /Copy/ })).toBeInTheDocument();
    // Model text is a text node, never markup.
    expect(container.querySelector('b')).toBeNull();
  });

  it('shows markup in code as text and survives a fence that is never closed', () => {
    const { container } = render(<AnswerView blocks={parse(text('```\n<img src=x onerror=alert(1)>'))} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('pre')!.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('flows, headings, quotes, and rules', () => {
  it('draws an arrow chain on its own line as a flow, and leaves a sentence with one arrow alone', () => {
    const [flow] = parse(text('Salesforce CRM -> Account_DLO -> Account_DMO -> Engaged Accounts'));
    expect(flow).toMatchObject({ type: 'flow' });
    if (flow?.type === 'flow') expect(flow.steps).toHaveLength(4);
    expect(parse(text('A leads to B -> C'))[0]).toMatchObject({ type: 'p' });
    expect(parse(text('- A -> B -> C'))[0]).toMatchObject({ type: 'ul' });

    render(<AnswerView blocks={[flow!]} />);
    const list = screen.getByRole('list', { name: 'Flow' });
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent?.replace('then', ''))).toEqual(['Salesforce CRM', 'Account_DLO', 'Account_DMO', 'Engaged Accounts']);
  });

  it('reads short headings, quotes, and rules', () => {
    const blocks = parse(text('## How it is built\n\n> Only completed orders count.\n\n---\n\nDone.'));
    expect(blocks.map((block) => block.type)).toEqual(['heading', 'quote', 'hr', 'p']);
    render(<AnswerView blocks={blocks} />);
    expect(screen.getByRole('heading', { name: 'How it is built' })).toBeInTheDocument();
  });

  it('never builds links or elements from markdown links or HTML in model text', () => {
    const { container } = render(<AnswerView blocks={parse(text('[click](https://evil.example) <a href="https://evil.example">x</a> <script>1</script>'))} />);
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
  });
});
