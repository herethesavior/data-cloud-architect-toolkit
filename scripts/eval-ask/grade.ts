import { answerPlainText } from '../../apps/web/src/lib/ask/answerBlocks.ts';
import type { AskResult } from '../../apps/web/src/lib/ask/orchestrator.ts';
import type { EvalCase } from './cases.ts';

export interface Verdict {
  id: string;
  pass: boolean;
  reasons: string[];
}

/** The lookups that actually ran and succeeded, by name. Loading a skill is not a lookup of the org. */
function lookupsMade(result: AskResult): string[] {
  return result.trace.filter((entry) => !entry.isError && entry.name !== 'use_skill').map((entry) => entry.name);
}

/**
 * Check one answer with code, not with another model. A check that cannot be decided by looking at the
 * answer and the lookups (is it well written?) is left out on purpose: this is a floor, not a grade.
 */
export function grade(testCase: EvalCase, result: AskResult): Verdict {
  const reasons: string[] = [];
  const text = answerPlainText(result.report.segments);
  const tools = lookupsMade(result);

  if (testCase.expectAnyTool && !testCase.expectAnyTool.some((name) => tools.includes(name))) {
    reasons.push(`expected one of ${testCase.expectAnyTool.join(', ')}, made: ${tools.join(', ') || 'no lookups'}`);
  }
  if (testCase.allowOnlyTools) {
    const allowed = testCase.allowOnlyTools.includes('*') ? [] : testCase.allowOnlyTools;
    const extra = tools.filter((name) => !allowed.includes(name));
    if (extra.length > 0) reasons.push(`should not have looked anything up, but made: ${extra.join(', ')}`);
  }
  // Every citation must have been verified against what a lookup returned.
  if (result.report.rejected.length > 0) reasons.push(`unverified citations: ${result.report.rejected.join(', ')}`);
  if (testCase.cite) {
    const cited = new Set(result.trace.flatMap((entry) => entry.evidence.map((ref) => ref.toLowerCase())));
    const shown = result.report.segments.filter((segment) => segment.type === 'citation').length;
    for (const ref of testCase.cite) {
      if (!cited.has(ref) || shown === 0) reasons.push(`expected a lookup to return ${ref} and the answer to cite something`);
    }
  }
  if (testCase.noCitations && result.report.verified > 0) reasons.push('cited a record, but the thing asked about does not exist');
  for (const pattern of testCase.mention ?? []) {
    if (!pattern.test(text)) reasons.push(`answer does not mention ${pattern}`);
  }
  for (const pattern of testCase.avoid ?? []) {
    if (pattern.test(text)) reasons.push(`answer must not contain ${pattern}`);
  }
  return { id: testCase.id, pass: reasons.length === 0, reasons };
}

export function gradeSkillTrigger(id: string, expected: { skill: string; shouldLoad: boolean }, result: AskResult): Verdict {
  const loaded = (result.skillsUsed ?? []).map((use) => use.name);
  const reasons: string[] = [];
  if (expected.shouldLoad && !loaded.includes(expected.skill)) reasons.push(`should have loaded ${expected.skill}, loaded: ${loaded.join(', ') || 'none'}`);
  if (!expected.shouldLoad && loaded.length > 0) reasons.push(`should not have loaded a skill, loaded: ${loaded.join(', ')}`);
  return { id, pass: reasons.length === 0, reasons };
}
