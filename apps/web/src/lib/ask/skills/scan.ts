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

const MAX_LINE = 2_000;
const MAX_FINDINGS = 60;

/**
 * Characters that are invisible or reorder text: zero-width and joiner characters, bidirectional
 * overrides and isolates, the word joiner and invisible operators, soft hyphen, the BOM, and the
 * Unicode "tag" block that can smuggle hidden text. Control characters other than tab and newline too.
 */
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDFFF]/g;

/** Remove hidden characters and say how many there were. Run on everything before it is parsed or shown. */
export function stripHidden(text: string): { text: string; removed: number } {
  let removed = 0;
  const cleaned = text.replace(HIDDEN, () => {
    removed += 1;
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
 * One finding per rule per line, and at most MAX_FINDINGS overall.
 */
export function scanSkillText(source: string, text: string): SkillFinding[] {
  const findings: SkillFinding[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length && findings.length < MAX_FINDINGS; index += 1) {
    const line = lines[index]!.length > MAX_LINE ? lines[index]!.slice(0, MAX_LINE) : lines[index]!;
    if (line.trim() === '') continue;
    const reported = new Set<string>();
    for (const rule of RULES) {
      const key = `${rule.id}:${rule.message}`;
      if (reported.has(key) || !rule.pattern.test(line)) continue;
      reported.add(key);
      findings.push({
        severity: rule.severity,
        rule: rule.id,
        message: rule.message,
        source,
        line: index + 1,
        excerpt: line.trim().slice(0, 120),
      });
      if (findings.length >= MAX_FINDINGS) break;
    }
  }
  return findings;
}

const ORDER: Record<SkillFinding['severity'], number> = { high: 0, medium: 1, info: 2 };

export function sortFindings(findings: SkillFinding[]): SkillFinding[] {
  return [...findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.source.localeCompare(b.source) || a.line - b.line);
}

export function highestSeverity(findings: readonly SkillFinding[]): SkillFinding['severity'] | null {
  if (findings.some((finding) => finding.severity === 'high')) return 'high';
  if (findings.some((finding) => finding.severity === 'medium')) return 'medium';
  return findings.length > 0 ? 'info' : null;
}
