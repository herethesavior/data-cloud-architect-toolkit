import { highestSeverity, scanSkillText, sortFindings } from './scan.ts';
import type { SkillFinding, SkillRecord } from './types.ts';

/**
 * "/reviewing-an-inherited-org what should I look at first?" starts that skill for one question.
 * Only the name of a skill that is on is recognised; any other text starting with a slash is just a question.
 */
export function parseSkillCommand(text: string, activeNames: readonly string[]): { name: string; rest: string } | null {
  const match = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match || !activeNames.includes(match[1]!)) return null;
  return { name: match[1]!, rest: (match[2] ?? '').trim() };
}

/** Read a saved skill again, the way a new one is read, so "Review" shows the same kind of findings. */
export function reviewRecord(record: SkillRecord): { findings: SkillFinding[]; highest: SkillFinding['severity'] | null } {
  const findings = [
    ...scanSkillText('description', record.description),
    ...scanSkillText('SKILL.md', record.body),
    ...record.files.flatMap((file) => scanSkillText(file.path, file.text)),
  ];
  const sorted = sortFindings(findings);
  return { findings: sorted, highest: highestSeverity(sorted) };
}

/** The skill as a SKILL.md file again (the instructions only: reference files are not part of this). */
export function skillToMarkdown(record: Pick<SkillRecord, 'name' | 'description' | 'body' | 'license'>): string {
  const header = [`name: ${record.name}`, `description: ${JSON.stringify(record.description)}`];
  if (record.license) header.push(`license: ${JSON.stringify(record.license)}`);
  return `---\n${header.join('\n')}\n---\n\n${record.body}\n`;
}

export const SKILL_TEMPLATE = `---
name: reviewing-my-topic
description: Explains what this skill does in one sentence, in the third person. Use when someone asks about the kind of question it helps with.
---

# Reviewing my topic

What the answer should achieve, in a sentence.

## Approach
1. Which DCAT lookups to make first (for example org_overview, or find_objects then describe_object).
2. What to check next, and what to leave out.

## Answer shape
- How the answer should be organised, and how long it should be.

## Care
- What to say when something is missing or still loading.
`;
