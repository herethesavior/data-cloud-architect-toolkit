/**
 * Skills: short written guidance for a kind of task, in the open Agent Skills format
 * (a SKILL.md with a name, a description, and instructions).
 *
 * A skill here is INSTRUCTIONS ONLY. DCAT never runs a script, never grants a tool,
 * and never lets a skill change what the assistant is allowed to do: the tools, the
 * read-only rule, the citation check, and the caveats all live in code. A skill can
 * change how the assistant approaches a question and how it writes the answer.
 */

export type SkillSource = 'builtin' | 'imported';

/** A text file that came with a skill (reference material the model may ask to read). */
export interface SkillFile {
  /** Relative, forward slashes, at most two segments, `.md` or `.txt`. */
  path: string;
  text: string;
}

/** What a skill is, after it has been parsed, checked and cleaned. */
export interface SkillRecord {
  /** `a-z`, `0-9` and single hyphens, 1 to 64 characters. The skill's identity. */
  name: string;
  /** One line: what it does and when to use it. Shown to the model in a catalog. */
  description: string;
  /** The instructions (the SKILL.md after its frontmatter). */
  body: string;
  files: SkillFile[];
  license?: string;
  source: SkillSource;
  /** SHA-256 of the content above. Approval is bound to it: changed content needs a new review. */
  sha256: string;
  importedAt: string;
}

export type FindingSeverity = 'high' | 'medium' | 'info';

/** Something in a skill a person should read before trusting it. Heuristic, never proof either way. */
export interface SkillFinding {
  severity: FindingSeverity;
  rule: string;
  message: string;
  /** Which file, and the 1-based line in it (0 when the finding is about the file as a whole). */
  source: string;
  line: number;
  excerpt: string;
}

export interface IgnoredFile {
  path: string;
  reason: string;
}

/** What is saved for an imported skill. */
export interface StoredSkill {
  record: SkillRecord;
  enabled: boolean;
  /** The sha256 the person approved. The skill is usable only while this equals `record.sha256`. */
  approvedSha: string;
}

/** A skill as the rest of the app sees it. */
export interface SkillEntry {
  record: SkillRecord;
  enabled: boolean;
  /** Built-in skills are trusted. An imported skill is approved when its content matches what was reviewed. */
  approved: boolean;
  /** Enabled and approved: the model can be given it. */
  active: boolean;
}

/**
 * Order by code unit, not by locale. Skill names, file lists and the catalog feed a checksum and the
 * provider's prompt cache, so they must sort the same way on every machine and after every browser update.
 */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const SKILL_LIMITS = {
  nameMax: 64,
  descriptionMax: 1_024,
  /** Over this the review warns; over the hard cap the skill is refused. About 4k and 6k tokens. */
  bodyWarn: 16_000,
  bodyMax: 24_000,
  filesMax: 8,
  fileMax: 24_000,
  totalMax: 160_000,
  /** A single pasted or chosen file is refused above this before anything parses it. */
  inputMax: 200_000,
  importedMax: 20,
  /** More than this at once makes the model worse at choosing, so the limit is enforced. */
  activeMax: 6,
  /** At most this many are loaded into one answer. */
  perQuestion: 2,
} as const;
