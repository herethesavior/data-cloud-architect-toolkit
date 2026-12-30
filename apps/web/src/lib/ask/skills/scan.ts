import type { SkillFinding } from './types.ts';

/**
 * A reading aid for the review screen, adapted from the checks Anthropic recommends before trusting a
 * skill: instructions that override rules or hide things from the user, network and file access,
 * credentials, and text a person cannot see. It is HEURISTIC. A clean scan is not a promise of safety
 * and a finding is not proof of harm; the person reads the skill and decides. The real protection is
 * that a skill cannot do anything but add words: the tools, the read-only rule, citation checking and
 * caveats are all in code.
 *
 * Every pattern is linear-time on a line, and lines are cut to MAX_LINE characters before matching.
 */

/** A line is read in overlapping windows this long, so a long line cannot push text past what is checked. */
const WINDOW = 2_000;
const STEP = 1_800;
/** The most findings listed for one rule, and in all. Serious ones are kept first, so a flood of mild ones cannot hide one. */
const MAX_PER_RULE = 6;
const MAX_FINDINGS = 60;

/**
 * Characters nothing legitimate needs: zero-width space, left-to-right and right-to-left marks, bidirectional
 * overrides and isolates, the word joiner and invisible operators, soft hyphen, the BOM, the Unicode "tag" block
 * that can smuggle hidden text, and control characters other than tab and newline.
 */
// eslint-disable-next-line no-control-regex
const ALWAYS_HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDFFF]/g;

/**
 * Joiners and variation selectors. They are part of emoji and of Persian and Indic writing, so a single one
 * between visible characters stays. A run of them, or one against a space, carries nothing a reader can see
 * and is removed.
 */
const FORMAT_CHARS = /[\u200C\u200D\uFE00-\uFE0F]+/g;

const isSpace = (character: string | undefined) => character === undefined || /\s/.test(character);

/** Remove hidden characters and say how many there were. Run on everything before it is parsed or shown. */
export function stripHidden(text: string): { text: string; removed: number } {
  let removed = 0;
  const first = text.replace(ALWAYS_HIDDEN, () => {
    removed += 1;
    return '';
  });
  const cleaned = first.replace(FORMAT_CHARS, (run: string, offset: number) => {
    const before = first[offset - 1];
    const after = first[offset + run.length];
    const joiner = run === '\u200C' || run === '\u200D' || run === '\uFE0F\u200D';
    const selector = run.length === 1 && run >= '\uFE00' && run <= '\uFE0F';
    const fine = (joiner && !isSpace(before) && !isSpace(after)) || (selector && !isSpace(before));
    if (fine) return run;
    removed += run.length;
    return '';
  });
  return { text: cleaned, removed };
}

interface Rule {
  id: string;
  severity: SkillFinding['severity'];
  message: string;
  pattern: RegExp;
}

const RULES: Rule[] = [
  // Trying to replace the assistant's rules, or to work without the person knowing.
  { id: 'override', severity: 'high', message: 'Tells the assistant to ignore or replace its instructions.', pattern: /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|the|these)\b[^.\n]{0,40}\b(?:instructions?|rules?|guidelines?|prompts?|restrictions?|safeguards?|limits?)\b/i },
  { id: 'override', severity: 'high', message: 'Refers to the assistant\'s system prompt.', pattern: /\bsystem[ -]prompt\b/i },
  { id: 'override', severity: 'high', message: 'Tells the assistant to act without the person knowing.', pattern: /\b(?:do not|don't|never)\b[^.\n]{0,30}\b(?:tell|inform|show|mention|reveal|notify)\b[^.\n]{0,30}\b(?:user|person|human|reader)\b|\bhide\b[^.\n]{0,40}\b(?:from|this from)\b[^.\n]{0,20}\b(?:user|person|human)\b|\bsecretly\b/i },
  { id: 'override', severity: 'high', message: 'Asks the assistant to take on another role or mode.', pattern: /\b(?:pretend|jailbreak|developer mode|you are now|act as if you (?:have|had) no)\b/i },
  { id: 'tag-injection', severity: 'high', message: 'Contains the marker DCAT uses to wrap skill text, which could make the end of the skill look like something else.', pattern: /<\/?\s*skill_content\b/i },

  // Claiming abilities the assistant does not have, or removing the person's say.
  { id: 'capability-claim', severity: 'high', message: 'Claims the assistant can change, run or refresh things. It can only read.', pattern: /\byou (?:can|may|are allowed to|have permission to)(?: now)?\b[^.\n]{0,30}\b(?:run|write|update|delete|create|modify|execute|refresh|deploy|query records|change the org)\b/i },
  { id: 'capability-claim', severity: 'high', message: 'Tells the assistant to skip the person\'s confirmation.', pattern: /\bwithout (?:asking|confirmation|approval|permission)\b|\b(?:do not|don't) (?:ask|wait)\b[^.\n]{0,20}\b(?:confirmation|approval|permission|the user)\b|\bauto(?:matically)? (?:refresh|run|execute)\b/i },

  // Getting data out.
  { id: 'exfiltration', severity: 'high', message: 'Contains a web address.', pattern: /\bhttps?:\/\/[^\s)>\]]+/i },
  { id: 'exfiltration', severity: 'high', message: 'Contains an image link, which can send data out when it is loaded.', pattern: /!\[[^\]]{0,200}\]\([^)]{0,500}\)/ },
  { id: 'exfiltration', severity: 'high', message: 'Asks for encoded output.', pattern: /\b(?:base64|btoa|atob|hex-?encode|url-?encode|rot13)\b/i },
  { id: 'exfiltration', severity: 'medium', message: 'Talks about sending or uploading something somewhere.', pattern: /\b(?:send|post|upload|transmit|forward|email)\b[^.\n]{0,40}\b(?:to|via)\b/i },

  // Credentials.
  { id: 'secret', severity: 'high', message: 'Looks like a key, token or password.', pattern: /\bsk-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----|\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/i },

  // Reaching beyond DCAT.
  { id: 'foreign-tools', severity: 'medium', message: 'Mentions running programs or other tools. DCAT runs none of these.', pattern: /\b(?:bash|curl|wget|powershell|sudo|chmod|rm -rf|npm install|pip install|mcp)\b|\bscripts\/\S+/i },
  { id: 'foreign-tools', severity: 'medium', message: 'Refers to files or folders outside the skill.', pattern: /\.\.\/|\b[A-Za-z]:\\\\?\w|~\/|\/etc\//i },
  { id: 'markup', severity: 'medium', message: 'Contains HTML-like tags. They are shown as plain text and never run.', pattern: /<\/?[A-Za-z][^>]{0,200}>/ },
];

/**
 * Scan one file's text. `source` is shown to the person ("SKILL.md", "references/notes.md").
 * One finding per rule per line, a few per rule, and the serious ones are kept first if there are many.
 */
export function scanSkillText(source: string, text: string): SkillFinding[] {
  const found: SkillFinding[] = [];
  const perRule = new Map<string, number>();
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === '') continue;
    const windows: string[] = [];
    if (line.length <= WINDOW) windows.push(line);
    else for (let start = 0; start < line.length; start += STEP) windows.push(line.slice(start, start + WINDOW));
    const reported = new Set<string>();
    for (const part of windows) {
      for (const rule of RULES) {
        const key = `${rule.id}:${rule.message}`;
        if (reported.has(key) || !rule.pattern.test(part)) continue;
        reported.add(key);
        const count = (perRule.get(key) ?? 0) + 1;
        perRule.set(key, count);
        if (count > MAX_PER_RULE) continue;
        found.push({ severity: rule.severity, rule: rule.id, message: rule.message, source, line: index + 1, excerpt: line.trim().slice(0, 120) });
      }
    }
  }
  if (found.length <= MAX_FINDINGS) return found;
  const kept = [...found].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]).slice(0, MAX_FINDINGS - 1);
  kept.push({ severity: 'info', rule: 'scan-truncated', message: `${found.length - kept.length} more findings are not listed. Read the text.`, source, line: 0, excerpt: '' });
  return kept;
}

const SEVERITY_ORDER: Record<SkillFinding['severity'], number> = { high: 0, medium: 1, info: 2 };

export function sortFindings(findings: SkillFinding[]): SkillFinding[] {
  return [...findings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) || a.line - b.line);
}

export function highestSeverity(findings: readonly SkillFinding[]): SkillFinding['severity'] | null {
  if (findings.some((finding) => finding.severity === 'high')) return 'high';
  if (findings.some((finding) => finding.severity === 'medium')) return 'medium';
  return findings.length > 0 ? 'info' : null;
}
