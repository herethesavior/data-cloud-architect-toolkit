import { answerPlainText } from './answerBlocks.ts';
import type { AskResult } from './orchestrator.ts';

function describeSnapshot(result: AskResult): string {
  const { snapshot } = result;
  const live = snapshot.liveCount > 0 ? ` ${snapshot.liveCount} record${snapshot.liveCount === 1 ? ' was' : 's were'} read straight from the org.` : '';
  if (snapshot.phase === 'loading' || snapshot.phase === 'discovering') {
    const progress = snapshot.totalFamilies > 0 ? ` (${snapshot.doneFamilies} of ${snapshot.totalFamilies} types of metadata were in)` : '';
    return `Answered while the inventory was still loading${progress}.${live}`;
  }
  return `${snapshot.generatedAt ? `Snapshot generated ${snapshot.generatedAt}.` : 'Snapshot time unknown.'}${live}`;
}

/**
 * An answer as a Markdown note someone else can read: the question, the answer with its sources named
 * (links inside DCAT mean nothing outside it), the limits that came with it, and what it was based on.
 * Built only from what is already on the answer, so sharing needs nothing stored and nothing sent.
 */
export function answerToMarkdown(result: AskResult, options: { model: string }): string {
  const lines = [`# ${result.question.replace(/\s+/g, ' ').trim()}`, '', answerPlainText(result.report.segments), ''];
  if (result.caveats.length > 0) {
    lines.push('## Limits of this answer', ...result.caveats.map((caveat) => `- ${caveat}`), '');
  }
  const sources = [...new Set(result.report.segments.filter((segment) => segment.type === 'citation').map((segment) => segment.text))];
  if (sources.length > 0) lines.push(`Sources: ${sources.join(', ')}`, '');
  if (result.skillsUsed && result.skillsUsed.length > 0) {
    lines.push(`Guided by: ${result.skillsUsed.map((use) => `${use.name} (${use.source === 'builtin' ? 'built in' : 'added by the user'})`).join(', ')}`, '');
  }
  const lookups = result.trace.filter((entry) => !entry.isError && entry.name !== 'use_skill').length;
  lines.push('---', `Written by ${options.model} from ${lookups} lookup${lookups === 1 ? '' : 's'} in a Data 360 metadata inventory made with DCAT. ${describeSnapshot(result)}`);
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

/** A file name for a download: the start of the question, in lowercase words. */
export function answerFileName(question: string): string {
  const words = question.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
  return `dcat-answer-${words || 'org'}.md`;
}
