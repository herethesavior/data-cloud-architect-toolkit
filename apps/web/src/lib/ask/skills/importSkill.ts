import { parseSkillFile } from './parse.ts';
import { highestSeverity, scanSkillText, sortFindings, stripHidden } from './scan.ts';
import { compareText, SKILL_LIMITS } from './types.ts';
import type { IgnoredFile, SkillFile, SkillFinding, SkillRecord, SkillSource } from './types.ts';
import { selectSkillFiles, validateSkill } from './validate.ts';

/** SHA-256 of what a skill says, as hex. Approval is tied to this, so any change needs a new review. */
export async function skillDigest(record: Pick<SkillRecord, 'name' | 'description' | 'body' | 'files'>): Promise<string> {
  const material = [
    `name:${record.name}`,
    `description:${record.description}`,
    `body:${record.body}`,
    ...[...record.files].sort((a, b) => compareText(a.path, b.path)).map((file) => `file:${file.path}\n${file.text}`),
  ].join('\u0000');
  const bytes = new TextEncoder().encode(material);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface PreparedSkill {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** Files that were left out, and why. */
  ignored: IgnoredFile[];
  findings: SkillFinding[];
  highest: SkillFinding['severity'] | null;
  /** How many invisible characters were removed from the text. */
  hiddenRemoved: number;
  /** The text of SKILL.md as it will be saved (hidden characters removed), for the review screen. */
  text: string;
  record?: SkillRecord;
}

function fail(errors: string[]): PreparedSkill {
  return { ok: false, errors, warnings: [], ignored: [], findings: [], highest: null, hiddenRemoved: 0, text: '' };
}

/**
 * Turn what a person pasted or chose into a skill ready to review: find SKILL.md, remove hidden
 * characters, read and check it, keep only the text files that may stay, and scan everything.
 * Nothing is saved here and nothing is run.
 */
export async function prepareSkill(
  input: readonly SkillFile[],
  options: { source?: SkillSource; now?: () => Date } = {},
): Promise<PreparedSkill> {
  if (input.length === 0) return fail(['There is nothing to add. Choose a SKILL.md file or a skill folder, or paste the text of a skill.']);
  if (input.some((file) => file.text.length > SKILL_LIMITS.inputMax)) {
    return fail([`A file is larger than ${SKILL_LIMITS.inputMax.toLocaleString()} characters, far more than a skill needs.`]);
  }

  // A chosen folder arrives as "my-skill/SKILL.md" and "my-skill/references/x.md": drop the folder name.
  const isSkillFile = (file: SkillFile) => /(?:^|\/)skill\.md$/i.test(file.path.replace(/\\/g, '/'));
  const entries = input.filter(isSkillFile);
  if (entries.length === 0) return fail(['There is no SKILL.md file. A skill is a folder with a file called SKILL.md, or just that file.']);
  if (entries.length > 1) return fail(['That folder holds more than one skill. Add them one at a time.']);
  const entry = entries[0]!;
  const normalized = entry.path.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const prefix = slash >= 0 ? normalized.slice(0, slash + 1) : '';
  const folderName = prefix ? prefix.replace(/\/$/, '').split('/').pop() : undefined;
  // Only files inside the skill's own folder belong to it.
  const outside: IgnoredFile[] = [];
  const relative: SkillFile[] = [];
  for (const file of input) {
    if (file === entry) continue;
    const path = file.path.replace(/\\/g, '/');
    if (prefix && !path.startsWith(prefix)) outside.push({ path: path.slice(0, 120), reason: 'Not inside the skill folder.' });
    else relative.push({ path: prefix ? path.slice(prefix.length) : path, text: file.text });
  }

  let hiddenRemoved = 0;
  const clean = (text: string) => {
    const result = stripHidden(text);
    hiddenRemoved += result.removed;
    return result.text;
  };
  const skillText = clean(entry.text);
  const parsed = parseSkillFile(skillText);
  const validation = validateSkill(parsed, { folderName });
  const warnings = [...validation.warnings];
  const noteHidden = () => {
    if (hiddenRemoved > 0) warnings.push(`${hiddenRemoved} invisible character${hiddenRemoved === 1 ? ' was' : 's were'} removed. Text a person cannot see is a common way to hide instructions.`);
  };
  if (!validation.ok || !validation.skill) {
    noteHidden();
    return { ...fail(validation.errors), warnings, text: skillText };
  }

  const selected = selectSkillFiles(relative.map((file) => ({ path: file.path, text: clean(file.text) })));
  selected.ignored.unshift(...outside);
  noteHidden();
  if (selected.errors.length > 0) return { ...fail(selected.errors), warnings, ignored: selected.ignored, text: skillText };

  const findings: SkillFinding[] = [];
  if (hiddenRemoved > 0) {
    findings.push({ severity: 'high', rule: 'hidden-text', message: 'Contained invisible characters, which were removed.', source: 'SKILL.md', line: 0, excerpt: `${hiddenRemoved} removed` });
  }
  findings.push(...scanSkillText('SKILL.md', skillText));
  for (const file of selected.kept) findings.push(...scanSkillText(file.path, file.text));
  for (const file of selected.ignored) findings.push({ severity: 'info', rule: 'ignored-file', message: file.reason, source: file.path, line: 0, excerpt: '' });
  if (parsed.fields.allowedTools) findings.push({ severity: 'info', rule: 'allowed-tools', message: 'Asks for tools. Ignored: a skill can never grant a tool.', source: 'SKILL.md', line: 0, excerpt: parsed.fields.allowedTools.slice(0, 80) });

  const base = { ...validation.skill, files: selected.kept };
  const record: SkillRecord = {
    ...base,
    source: options.source ?? 'imported',
    sha256: await skillDigest(base),
    importedAt: (options.now?.() ?? new Date()).toISOString(),
  };
  const sorted = sortFindings(findings);
  return { ok: true, errors: [], warnings, ignored: selected.ignored, findings: sorted, highest: highestSeverity(sorted), hiddenRemoved, text: skillText, record };
}
