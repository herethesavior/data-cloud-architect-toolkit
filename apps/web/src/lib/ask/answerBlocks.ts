import type { FocusObject } from '../objectDetail.ts';
import type { AnswerSegment, EvidenceRef } from './citations.ts';

/**
 * Turns a model answer into a small, closed set of blocks the UI can render
 * safely. There is no HTML in, no HTML out, and no model-supplied link target:
 * the only links are verified citations, which point inside DCAT. Anything the
 * model writes that is not one of the blocks below is shown as ordinary text.
 *
 * Supported: paragraphs, bullet and numbered lists, short headings, tables,
 * fenced code (SQL, formulas, ASCII diagrams), quotes, rules, and arrow chains
 * ("A -> B -> C" on its own line) drawn as a flow. Inline: bold, code, verified
 * citations, and "unverified" markers.
 */
export type Inline =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'code'; text: string }
  | { type: 'cite'; label: string; focus: FocusObject }
  /** A record read live from the org that the snapshot does not have yet. */
  | { type: 'live'; label: string; ref: EvidenceRef }
  | { type: 'unverified'; label: string };

export type TableAlign = 'left' | 'right' | 'center';

export type AnswerBlock =
  | { type: 'p'; inline: Inline[] }
  | { type: 'ul'; items: Inline[][] }
  | { type: 'ol'; items: Inline[][] }
  | { type: 'heading'; level: 1 | 2 | 3; inline: Inline[] }
  | { type: 'code'; lang: string; text: string }
  | { type: 'table'; header: Inline[][]; align: TableAlign[]; rows: Inline[][][]; truncated: boolean }
  | { type: 'quote'; inline: Inline[] }
  | { type: 'flow'; steps: Inline[][] }
  | { type: 'hr' };

export const MAX_TABLE_ROWS = 60;
export const MAX_TABLE_COLUMNS = 8;
const MAX_CODE_CHARS = 6_000;
const MAX_FLOW_STEPS = 12;
const MAX_FLOW_STEP_CHARS = 60;

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;

function tokenise(text: string): Inline[] {
  const parts: Inline[] = [];
  for (const piece of text.split(INLINE)) {
    if (!piece) continue;
    if (piece.startsWith('**') && piece.endsWith('**') && piece.length > 4) parts.push({ type: 'bold', text: piece.slice(2, -2) });
    else if (piece.startsWith('`') && piece.endsWith('`') && piece.length > 2) parts.push({ type: 'code', text: piece.slice(1, -1) });
    else parts.push({ type: 'text', text: piece });
  }
  return parts;
}

/** A line before inline styling: text stays raw (so code keeps its characters), citations stay whole. */
type Part = { kind: 'text'; text: string } | { kind: 'cite'; label: string; focus: FocusObject } | { kind: 'live'; label: string; ref: EvidenceRef } | { kind: 'unverified'; label: string };
type Line = Part[];

function rawOf(line: Line): string {
  return line.map((part) => (part.kind === 'text' ? part.text : part.label)).join('');
}

function inlineOf(line: Line): Inline[] {
  return line.flatMap((part): Inline[] => {
    if (part.kind === 'cite') return [{ type: 'cite', label: part.label, focus: part.focus }];
    if (part.kind === 'live') return [{ type: 'live', label: part.label, ref: part.ref }];
    if (part.kind === 'unverified') return [{ type: 'unverified', label: part.label }];
    return tokenise(part.text);
  });
}

function isBlank(line: Line): boolean {
  return rawOf(line).trim() === '' && line.every((part) => part.kind === 'text');
}

/** Split a line on a delimiter, but only inside its text parts so citations are never cut. */
function splitLine(line: Line, delimiter: string | RegExp): Line[] {
  const cells: Line[] = [[]];
  for (const part of line) {
    if (part.kind !== 'text') {
      cells[cells.length - 1]!.push(part);
      continue;
    }
    part.text.split(delimiter).forEach((piece, index) => {
      if (index > 0) cells.push([]);
      if (piece) cells[cells.length - 1]!.push({ kind: 'text', text: piece });
    });
  }
  return cells;
}

function trimLine(line: Line): Line {
  const result = line.map((part) => ({ ...part })) as Line;
  const first = result[0];
  if (first && first.kind === 'text') first.text = first.text.replace(/^\s+/, '');
  const last = result[result.length - 1];
  if (last && last.kind === 'text') last.text = last.text.replace(/\s+$/, '');
  return result.filter((part) => part.kind !== 'text' || part.text !== '');
}

function stripPrefix(line: Line, pattern: RegExp): Line {
  const first = line[0];
  if (!first || first.kind !== 'text') return line;
  return [{ kind: 'text', text: first.text.replace(pattern, '') }, ...line.slice(1)];
}

const BULLET = /^\s*(?:[-*•])\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;
const HEADING = /^\s{0,3}(#{1,4})\s+(.*)$/;
const FENCE = /^\s*(```|~~~)\s*([A-Za-z0-9_+-]{0,20})\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^\s*>\s?/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const ARROW = /\s(?:→|->|=>|⇒)\s/;

function tableCells(line: Line): Inline[][] {
  const trimmed = trimLine(line);
  const cells = splitLine(trimmed, /(?<!\\)\|/).map((cell) => trimLine(cell));
  // A leading and trailing pipe produce empty first and last cells.
  if (cells.length > 0 && cells[0]!.length === 0) cells.shift();
  if (cells.length > 0 && cells[cells.length - 1]!.length === 0) cells.pop();
  return cells.map((cell) => inlineOf(cell.map((part) => (part.kind === 'text' ? { ...part, text: part.text.replace(/\\\|/g, '|') } : part))));
}

function alignmentOf(rule: Line): TableAlign[] {
  return rawOf(rule).trim().replace(/^\||\|$/g, '').split('|').map((cell) => {
    const value = cell.trim();
    if (value.startsWith(':') && value.endsWith(':')) return 'center';
    return value.endsWith(':') ? 'right' : 'left';
  });
}

function asFlow(line: Line): Inline[][] | null {
  const raw = rawOf(line);
  if (BULLET.test(raw) || NUMBERED.test(raw) || !ARROW.test(raw)) return null;
  const steps = splitLine(line, /\s(?:→|->|=>|⇒)\s/).map((step) => trimLine(step)).filter((step) => step.length > 0);
  if (steps.length < 3 || steps.length > MAX_FLOW_STEPS) return null;
  if (steps.some((step) => rawOf(step).length > MAX_FLOW_STEP_CHARS)) return null;
  return steps.map((step) => inlineOf(step));
}

export function parseAnswerBlocks(segments: readonly AnswerSegment[]): AnswerBlock[] {
  const lines: Line[] = [[]];
  for (const segment of segments) {
    if (segment.type === 'citation' && segment.focus) {
      lines[lines.length - 1]!.push({ kind: 'cite', label: segment.text, focus: segment.focus });
      continue;
    }
    if (segment.type === 'citation' && segment.live && segment.liveRef) {
      lines[lines.length - 1]!.push({ kind: 'live', label: segment.text, ref: segment.liveRef });
      continue;
    }
    if (segment.type === 'unverified') {
      lines[lines.length - 1]!.push({ kind: 'unverified', label: segment.text });
      continue;
    }
    segment.text.split('\n').forEach((piece, index) => {
      if (index > 0) lines.push([]);
      lines[lines.length - 1]!.push({ kind: 'text', text: piece });
    });
  }

  const blocks: AnswerBlock[] = [];
  let paragraph: Inline[] = [];
  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push({ type: 'p', inline: paragraph });
    paragraph = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const raw = rawOf(line);

    // Fenced code: everything up to the closing fence is shown exactly as written.
    const fence = FENCE.exec(raw);
    if (fence) {
      flushParagraph();
      const body: string[] = [];
      let next = index + 1;
      while (next < lines.length && !FENCE.test(rawOf(lines[next]!))) {
        body.push(rawOf(lines[next]!));
        next += 1;
      }
      index = next; // lands on the closing fence, or past the end if it was never closed
      let text = body.join('\n').replace(/\s+$/, '');
      if (text.length > MAX_CODE_CHARS) text = `${text.slice(0, MAX_CODE_CHARS)}\n… (cut off)`;
      if (text) blocks.push({ type: 'code', lang: fence[2] ?? '', text });
      continue;
    }

    if (isBlank(line)) {
      flushParagraph();
      continue;
    }

    // A table: a header row, a divider row, then body rows.
    const divider = lines[index + 1];
    if (TABLE_ROW.test(raw) && divider && TABLE_RULE.test(rawOf(divider)) && rawOf(divider).includes('-')) {
      flushParagraph();
      const header = tableCells(line).slice(0, MAX_TABLE_COLUMNS);
      const align = alignmentOf(divider).slice(0, MAX_TABLE_COLUMNS);
      const rows: Inline[][][] = [];
      let next = index + 2;
      let truncated = false;
      while (next < lines.length && TABLE_ROW.test(rawOf(lines[next]!))) {
        if (rows.length >= MAX_TABLE_ROWS) truncated = true;
        else rows.push(tableCells(lines[next]!).slice(0, MAX_TABLE_COLUMNS));
        next += 1;
      }
      blocks.push({ type: 'table', header, align: header.map((_, column) => align[column] ?? 'left'), rows, truncated });
      index = next - 1;
      continue;
    }

    const heading = HEADING.exec(raw);
    if (heading) {
      flushParagraph();
      const level = Math.min(3, heading[1]!.length) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, inline: inlineOf(stripPrefix(line, /^\s{0,3}#{1,4}\s+/)) });
      continue;
    }

    if (RULE.test(raw)) {
      flushParagraph();
      blocks.push({ type: 'hr' });
      continue;
    }

    if (QUOTE.test(raw)) {
      flushParagraph();
      const inline = inlineOf(stripPrefix(line, QUOTE));
      const previous = blocks[blocks.length - 1];
      if (previous && previous.type === 'quote') previous.inline.push({ type: 'text', text: ' ' }, ...inline);
      else blocks.push({ type: 'quote', inline });
      continue;
    }

    const kind = BULLET.test(raw) ? 'ul' : NUMBERED.test(raw) ? 'ol' : null;
    if (kind) {
      flushParagraph();
      const item = inlineOf(stripPrefix(line, kind === 'ul' ? BULLET : NUMBERED));
      const previous = blocks[blocks.length - 1];
      if (previous && previous.type === kind) previous.items.push(item);
      else blocks.push({ type: kind, items: [item] });
      continue;
    }

    const flow = paragraph.length === 0 ? asFlow(line) : null;
    if (flow) {
      blocks.push({ type: 'flow', steps: flow });
      continue;
    }

    if (paragraph.length > 0) paragraph.push({ type: 'text', text: ' ' });
    paragraph.push(...inlineOf(line));
  }
  flushParagraph();
  return blocks;
}

/** The answer as plain text for copying: citations become their labels, styling markers go. */
export function answerPlainText(segments: readonly AnswerSegment[]): string {
  return segments
    .map((segment) => (segment.type === 'unverified' ? `(unverified: ${segment.text})` : segment.text))
    .join('')
    // Bold and inline-code markers are display styling; copied text should not carry them.
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(?<!`)`([^`\n]+)`(?!`)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
