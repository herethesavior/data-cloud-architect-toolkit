import { compareText } from './types.ts';
import type { SkillRecord } from './types.ts';

/** One use of a skill in an answer, kept with the answer so the person can see what guided it. */
export interface SkillUse {
  name: string;
  source: SkillRecord['source'];
  sha256: string;
  /** The person picked it (the picker, or "/name"), rather than the assistant choosing it. */
  chosen: boolean;
}

/** Longest a skill's description is allowed to be in the catalog the model reads on every request. */
export const CATALOG_DESCRIPTION_MAX = 300;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * A skill's words, made safe to put between our own markers: control characters are removed, and the
 * markers themselves are defanged, so skill text cannot close its own wrapper and pass for something else.
 */
export function neutralizeSkillText(text: string): string {
  return text.replace(CONTROL, '').replace(/<(\s*\/?\s*skill_content)/gi, '‹$1');
}

/** One line per skill, sorted, so the same set of skills always produces the same text (and the same prompt cache). */
export function skillCatalog(skills: readonly SkillRecord[]): string {
  return [...skills]
    .sort((a, b) => compareText(a.name, b.name))
    .map((skill) => {
      const description = neutralizeSkillText(skill.description).replace(/\s+/g, ' ').trim();
      return `- ${skill.name}: ${description.length > CATALOG_DESCRIPTION_MAX ? `${description.slice(0, CATALOG_DESCRIPTION_MAX - 1)}…` : description}`;
    })
    .join('\n');
}

/** What the model receives when a skill is loaded: the text in identifying tags, and the files it may ask for. */
export function wrapSkillContent(skill: SkillRecord, options: { file?: string } = {}): string {
  const source = skill.source === 'builtin' ? 'built-in' : 'imported';
  const open = `<skill_content name="${skill.name}" source="${source}" sha256="${skill.sha256.slice(0, 12)}">`;
  if (options.file) {
    const file = skill.files.find((entry) => entry.path === options.file);
    return `${open}\n[file: ${options.file}]\n${neutralizeSkillText(file?.text ?? '')}\n</skill_content>`;
  }
  const files = skill.files.length > 0
    ? `\n\nFiles in this skill (load one with use_skill and its file name when the instructions call for it): ${skill.files.map((file) => file.path).join(', ')}`
    : '';
  return `${open}\n${neutralizeSkillText(skill.body)}${files}\n</skill_content>`;
}

export function skillUseFor(skill: SkillRecord, chosen: boolean): SkillUse {
  return { name: skill.name, source: skill.source, sha256: skill.sha256, chosen };
}
