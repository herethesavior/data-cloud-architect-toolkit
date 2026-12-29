import type { FocusObject } from '../objectDetail.ts';
import type { AnswerSegment } from './citations.ts';

/**
 * Turns a model answer into a small, closed set of blocks the UI can render
 * safely. There is no HTML in, no HTML out, and no model-supplied link target:
 * the only links are verified citations, which point inside DCAT. Anything the
 * model writes that is not plain text, bold, inline code, a list, or a
 * verified citation is shown as ordinary text.
 */
export type Inline =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'code'; text: string }
  | { type: 'cite'; label: string; focus: FocusObject }
  | { type: 'unverified'; label: string };

export type AnswerBlock =
  | { type: 'p'; inline: Inline[] }
  | { type: 'ul'; items: Inline[][] }
  | { type: 'ol'; items: Inline[][] };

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

function isBlank(line: Inline[]): boolean {
  return line.every((node) => node.type !== 'cite' && node.type !== 'unverified' && node.text.trim() === '');
}

const BULLET = /^\s*(?:[-*•])\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;

function leadingText(line: Inline[]): string {
  const first = line[0];
  return first && first.type === 'text' ? first.text : '';
}

function stripMarker(line: Inline[], pattern: RegExp): Inline[] {
  const first = line[0];
  if (!first || first.type !== 'text') return line;
  return [{ type: 'text', text: first.text.replace(pattern, '') }, ...line.slice(1)];
}

export function parseAnswerBlocks(segments: readonly AnswerSegment[]): AnswerBlock[] {
  const lines: Inline[][] = [[]];
  for (const segment of segments) {
    if (segment.type === 'citation' && segment.focus) {
      lines[lines.length - 1]!.push({ type: 'cite', label: segment.text, focus: segment.focus });
      continue;
    }
    if (segment.type === 'unverified') {
      lines[lines.length - 1]!.push({ type: 'unverified', label: segment.text });
      continue;
    }
    const pieces = segment.text.split('\n');
    pieces.forEach((piece, index) => {
      if (index > 0) lines.push([]);
      lines[lines.length - 1]!.push(...tokenise(piece));
    });
  }

  const blocks: AnswerBlock[] = [];
  let paragraph: Inline[] = [];
  const flushParagraph = () => {
    if (paragraph.length > 0 && !isBlank(paragraph)) blocks.push({ type: 'p', inline: paragraph });
    paragraph = [];
  };

  for (const line of lines) {
    if (isBlank(line)) {
      flushParagraph();
      continue;
    }
    const lead = leadingText(line);
    const kind = BULLET.test(lead) ? 'ul' : NUMBERED.test(lead) ? 'ol' : null;
    if (kind) {
      flushParagraph();
      const item = stripMarker(line, kind === 'ul' ? BULLET : NUMBERED);
      const previous = blocks[blocks.length - 1];
      if (previous && previous.type === kind) previous.items.push(item);
      else blocks.push({ type: kind, items: [item] });
      continue;
    }
    if (paragraph.length > 0) paragraph.push({ type: 'text', text: ' ' });
    paragraph.push(...line);
  }
  flushParagraph();
  return blocks;
}

/** The answer as plain text for copying: citations become their labels. */
export function answerPlainText(segments: readonly AnswerSegment[]): string {
  return segments
    .map((segment) => (segment.type === 'unverified' ? `(unverified: ${segment.text})` : segment.text))
    .join('')
    // Bold and code markers are display styling; copied text should not carry them.
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
