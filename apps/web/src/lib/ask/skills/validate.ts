import type { ParsedSkill } from './parse.ts';
import { compareText, SKILL_LIMITS } from './types.ts';
import type { IgnoredFile, SkillFile } from './types.ts';

export const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Names Anthropic reserves for itself, and that a skill must not borrow. */
const RESERVED = /anthropic|claude/;
const XML_TAG = /<[^>]*>/;

export interface ValidatedSkill {
  name: string;
  description: string;
  license?: string;
  body: string;
}

export interface Validation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  skill?: ValidatedSkill;
}

/** The rules from the open Agent Skills format, plus the limits DCAT adds to keep a skill small and safe. */
export function validateSkill(parsed: ParsedSkill, options: { folderName?: string } = {}): Validation {
  const errors = parsed.diagnostics.filter((entry) => entry.level === 'error').map((entry) => entry.message);
  const warnings = parsed.diagnostics.filter((entry) => entry.level === 'warning').map((entry) => entry.message);
  if (errors.length > 0) return { ok: false, errors, warnings };

  const { name, description } = parsed.fields;
  if (!name) errors.push('The skill needs a name. Add a "name:" line at the top, such as "reviewing-an-inherited-org".');
  else if (name.length > SKILL_LIMITS.nameMax) errors.push(`The name is longer than ${SKILL_LIMITS.nameMax} characters.`);
  else if (!NAME_PATTERN.test(name)) errors.push('The name may use only lowercase letters, numbers and single hyphens, and cannot start or end with a hyphen.');
  else if (RESERVED.test(name)) errors.push('The name cannot contain "anthropic" or "claude".');

  if (!description) errors.push('The skill needs a description. Add a "description:" line that says what the skill does and when to use it.');
  else {
    if (description.length > SKILL_LIMITS.descriptionMax) errors.push(`The description is longer than ${SKILL_LIMITS.descriptionMax} characters.`);
    if (XML_TAG.test(description)) errors.push('The description cannot contain tags such as <this>.');
    if (/^(?:i|you|we|my|your)\b/i.test(description)) warnings.push('Write the description in the third person ("Reviews ...", not "I review ..." or "You can ..."): it is read by the assistant, not by you.');
    if (!/\b(?:use|when|if|for)\b/i.test(description)) warnings.push('Say when to use the skill in its description, so the assistant knows when it applies.');
  }

  if (parsed.body.trim() === '') errors.push('The skill has no instructions after its header.');
  else if (parsed.body.length > SKILL_LIMITS.bodyMax) errors.push(`The instructions are longer than ${SKILL_LIMITS.bodyMax.toLocaleString()} characters (about ${Math.round(SKILL_LIMITS.bodyMax / 4).toLocaleString()} tokens). Move detail into a reference file.`);
  else {
    if (parsed.body.length > SKILL_LIMITS.bodyWarn) warnings.push('The instructions are long. Every token is paid for each time the skill is used; shorter is better.');
    if (parsed.body.split('\n').length > 500) warnings.push('The instructions run past 500 lines. Move detail into a reference file.');
  }
  if (options.folderName && name && options.folderName !== name) warnings.push(`The folder is called "${options.folderName}" but the skill is named "${name}". The name in the file is used.`);
  if (parsed.fields.allowedTools) warnings.push('The skill asks for tools ("allowed-tools"). DCAT ignores this: a skill can never grant a tool.');

  if (errors.length > 0 || !name || !description) return { ok: false, errors, warnings };
  return {
    ok: true,
    errors,
    warnings,
    skill: { name, description, license: parsed.fields.license?.slice(0, 200) || undefined, body: parsed.body },
  };
}

/** A file path inside a skill: relative, forward slashes, at most two segments, no way out of the skill. */
export function normalizeSkillPath(path: string): string | null {
  const cleaned = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cleaned === '' || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return null;
  const segments = cleaned.split('/');
  if (segments.length > 2 || segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.startsWith('.'))) return null;
  return segments.join('/');
}

const TEXT_FILE = /\.(?:md|txt)$/i;

/**
 * Keep the text files a skill may read on request, and say why each of the others is left out.
 * Scripts and everything that is not plain text are never imported: DCAT cannot run code from a skill.
 */
export function selectSkillFiles(files: readonly SkillFile[]): { kept: SkillFile[]; ignored: IgnoredFile[]; errors: string[] } {
  const kept: SkillFile[] = [];
  const ignored: IgnoredFile[] = [];
  const errors: string[] = [];
  let total = 0;
  for (const file of files) {
    const path = normalizeSkillPath(file.path);
    if (path === null) {
      ignored.push({ path: file.path.slice(0, 120), reason: 'Not inside the skill folder, or too deeply nested.' });
    } else if (path.toLowerCase() === 'skill.md') {
      continue;
    } else if (!TEXT_FILE.test(path)) {
      ignored.push({ path, reason: /\.(?:py|js|mjs|ts|sh|bash|ps1|bat|cmd|rb|pl|exe|dll)$/i.test(path) ? 'A script. DCAT never runs code from a skill.' : 'Only .md and .txt files are used.' });
    } else if (file.text.length > SKILL_LIMITS.fileMax) {
      ignored.push({ path, reason: `Longer than ${SKILL_LIMITS.fileMax.toLocaleString()} characters.` });
    } else if (kept.length >= SKILL_LIMITS.filesMax) {
      ignored.push({ path, reason: `More than ${SKILL_LIMITS.filesMax} files; the rest are left out.` });
    } else {
      total += file.text.length;
      kept.push({ path, text: file.text });
    }
  }
  if (total > SKILL_LIMITS.totalMax) errors.push('The skill and its files are far larger than a skill needs to be.');
  return { kept: kept.sort((a, b) => compareText(a.path, b.path)), ignored, errors };
}
