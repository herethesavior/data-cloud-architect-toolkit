/**
 * A small, strict reader for the frontmatter of a SKILL.md. It understands what the format needs and
 * nothing else: plain, quoted and block (`>` `|`) scalars, and a one-level `metadata:` map. Anything
 * it does not understand is kept as plain text or ignored, never executed or interpreted further.
 */

export interface ParsedSkill {
  fields: {
    name?: string;
    description?: string;
    license?: string;
    compatibility?: string;
    /** Present when the file asked for tools. DCAT ignores it: a skill can never grant a tool. */
    allowedTools?: string;
    metadata: Record<string, string>;
  };
  body: string;
  /** Plain-language problems and notes found while reading. `error` ones mean the file cannot be used. */
  diagnostics: { level: 'error' | 'warning'; message: string }[];
}

/** Keys that could reach into an object's prototype are never accepted, whatever the file says. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_FRONTMATTER_LINES = 200;
const MAX_FRONTMATTER_CHARS = 16_000;

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\nt])/g, (_match, character: string) => (character === 'n' ? '\n' : character === 't' ? '\t' : character));
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

const isIndented = (line: string) => /^[ \t]+\S/.test(line) || line.trim() === '';
const KEY_LINE = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]*:(?:[ \t]+(.*))?$/;

/** Read the lines that belong to a value that starts on the next line (indented), up to the next top-level key. */
function takeIndented(lines: string[], from: number): { lines: string[]; next: number } {
  const taken: string[] = [];
  let index = from;
  while (index < lines.length && isIndented(lines[index]!)) {
    taken.push(lines[index]!);
    index += 1;
  }
  // Blank lines at the end belong to the gap before the next key, not to this value.
  while (taken.length > 0 && taken[taken.length - 1]!.trim() === '') taken.pop();
  return { lines: taken, next: index };
}

function blockScalar(style: string, indented: string[]): string {
  const dedent = Math.min(...indented.filter((line) => line.trim() !== '').map((line) => line.match(/^[ \t]*/)![0].length), Infinity);
  const stripped = indented.map((line) => (Number.isFinite(dedent) ? line.slice(dedent) : line).trimEnd());
  return style.startsWith('|')
    ? stripped.join('\n')
    : stripped.reduce((text, line) => (line === '' ? `${text}\n` : text === '' || text.endsWith('\n') ? `${text}${line}` : `${text} ${line}`), '');
}

export function parseSkillFile(source: string): ParsedSkill {
  const diagnostics: ParsedSkill['diagnostics'] = [];
  const fields: ParsedSkill['fields'] = { metadata: {} };
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  if (lines[0]?.trim() !== '---') {
    return { fields, body: text.trim(), diagnostics: [{ level: 'error', message: 'A skill file must start with a line of three dashes (---), then its name and description, then another line of three dashes.' }] };
  }
  let close = -1;
  for (let index = 1; index < lines.length && index <= MAX_FRONTMATTER_LINES; index += 1) {
    if (lines[index]!.trim() === '---') {
      close = index;
      break;
    }
  }
  if (close === -1) {
    return { fields, body: '', diagnostics: [{ level: 'error', message: 'The skill file has no closing line of three dashes (---) after its name and description.' }] };
  }
  const front = lines.slice(1, close);
  if (front.join('\n').length > MAX_FRONTMATTER_CHARS) {
    return { fields, body: '', diagnostics: [{ level: 'error', message: 'The name-and-description section at the top of the file is far longer than a skill needs.' }] };
  }
  const body = lines.slice(close + 1).join('\n').trim();

  const seen = new Set<string>();
  let index = 0;
  while (index < front.length) {
    const line = front[index]!;
    index += 1;
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const match = KEY_LINE.exec(line);
    if (!match) {
      diagnostics.push({ level: 'warning', message: `Ignored a line in the header that is not "name: value": "${line.trim().slice(0, 60)}".` });
      continue;
    }
    const key = match[1]!.toLowerCase();
    const inline = (match[2] ?? '').trim();
    if (UNSAFE_KEYS.has(key)) {
      diagnostics.push({ level: 'warning', message: `Ignored the header key "${key}".` });
      index = takeIndented(front, index).next;
      continue;
    }
    if (seen.has(key)) diagnostics.push({ level: 'warning', message: `The header sets "${key}" more than once; the last one is used.` });
    seen.add(key);

    let value = inline;
    let map: Record<string, string> | null = null;
    if (/^[>|][+-]?$/.test(inline)) {
      const block = takeIndented(front, index);
      index = block.next;
      value = blockScalar(inline, block.lines);
    } else if (inline === '') {
      const block = takeIndented(front, index);
      index = block.next;
      if (key === 'metadata') {
        map = {};
        for (const nested of block.lines) {
          const entry = KEY_LINE.exec(nested.trim());
          if (!entry || UNSAFE_KEYS.has(entry[1]!.toLowerCase())) continue;
          map[entry[1]!] = unquote(entry[2] ?? '');
        }
      } else {
        // A value continued over several indented lines reads as one line of text.
        value = block.lines.map((entry) => entry.trim()).filter(Boolean).join(' ');
      }
    } else {
      value = unquote(inline);
      // A plain value may wrap onto indented lines, which YAML folds into one line. A quoted value does not.
      if (!/^["']/.test(inline) && key !== 'metadata') {
        const rest = takeIndented(front, index);
        if (rest.lines.length > 0) {
          value = [value, ...rest.lines.map((entry) => entry.trim()).filter(Boolean)].join(' ');
          index = rest.next;
        }
      }
    }

    switch (key) {
      case 'name': fields.name = value.trim(); break;
      case 'description': fields.description = value.replace(/\s+/g, ' ').trim(); break;
      case 'license': fields.license = value.trim(); break;
      case 'compatibility': fields.compatibility = value.replace(/\s+/g, ' ').trim(); break;
      case 'allowed-tools': fields.allowedTools = value.trim(); break;
      case 'metadata': if (map) fields.metadata = map; break;
      default: break;
    }
  }
  return { fields, body, diagnostics };
}
