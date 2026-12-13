const REDACTED = '[REDACTED]';

const credentialKey = String.raw`(?:access[_-]?token|refresh[_-]?token|auth[_-]?token|sfdx[_-]?auth[_-]?url|auth[_-]?url|password|client[_-]?secret|api[_-]?key|id[_-]?token|session[_-]?id|token|private[_-]?key|jwt|secret)`;
const sensitiveJsonValue = new RegExp(`("[\\w.\\-]*?(?:${credentialKey})[\\w.\\-]*"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, 'gi');
// Numeric credential scalars ({"token":123456}): the key must END at the
// credential segment (allowing an id/key tail like token_id) so lookalikes
// like "tokenCount":5 stay intact.
const sensitiveJsonNumber = new RegExp(`("[\\w.\\-]*?(?:${credentialKey})(?:[_\\-]?id|[_\\-]?key)?"\\s*:\\s*)-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?`, 'gi');
const sensitiveJsonArrayStart = new RegExp(`"[\\w.\\-]*?(?:${credentialKey})[\\w.\\-]*"\\s*:\\s*\\[`, 'gi');

/**
 * Redact every element of a credential-keyed JSON array, whatever it holds
 * (mixed scalars, nested arrays). Matches the opening bracket after the
 * key, then scans with bracket balancing so nested shapes cannot slip past
 * a flat character-class regex; the replacement stays valid JSON.
 */
function redactSensitiveArrays(text: string): string {
  let result = '';
  let cursor = 0;
  sensitiveJsonArrayStart.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = sensitiveJsonArrayStart.exec(text)) !== null) {
    const bracketAt = sensitiveJsonArrayStart.lastIndex - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let index = bracketAt; index < text.length; index += 1) {
      const char = text[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '[') depth += 1;
      else if (char === ']') {
        depth -= 1;
        if (depth === 0) { end = index; break; }
      }
    }
    if (end === -1) {
      // Unterminated array (truncated/prose text): leave it untouched but
      // keep scanning — later credential arrays must still be redacted.
      sensitiveJsonArrayStart.lastIndex = bracketAt + 1;
      continue;
    }
    result += `${text.slice(cursor, bracketAt)}${end === bracketAt + 1 ? '[]' : `["${REDACTED}"]`}`;
    cursor = end + 1;
    sensitiveJsonArrayStart.lastIndex = end + 1;
  }
  return cursor === 0 ? text : `${result}${text.slice(cursor)}`;
}
const sensitiveAssignment = new RegExp(String.raw`(?<![\w"'])([\w.\-]*?(?:${credentialKey})[\w.\-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',}\]]+)`, 'gi');
const authUrl = /\b(?:force|sf):\/\/[^\s"'<>]+/gi;
const urlUserinfo = /(:\/\/)[^/\s"'<>@]+:[^/\s"'<>@]*@/g;
const bearerValue = /\bBearer\s*[:=]?\s*[A-Za-z0-9._~+/=!-]{20,}/gi;
const basicValue = /\bBasic\s*[:=]?\s*[A-Za-z0-9+/=]{8,}/g;
const salesforceTokenShape = /\b(?:00D|AQEA)[A-Za-z0-9!_.-]{20,}\b/g;

// The CLI prints these on every REST call. They are advisory, not failures, and
// must never be mistaken for the Salesforce API error on a non-zero exit.
const cliNotices = [
  /(?:^|[\r\n])[^\r\n]*\bWarning:\s*@salesforce\/cli update available from [^\r\n]*/gi,
  /\bWarning:\s*This command is currently in beta\.\s*Any aspect[\s\S]*?Don't use beta commands in your scripts\./gi,
  /\bWarning:\s*This command is currently in developer preview\.\s*Developer preview commands[\s\S]*?Don't use developer preview commands in your scripts\./gi,
];

/** Drop advisory CLI notices while preserving real error output. */
export function stripCliNotices(text: string): string {
  return cliNotices
    .reduce((value, pattern) => value.replace(pattern, ''), text)
    .replace(/[\r\n]{3,}/g, '\n\n')
    .trim();
}

/** Remove credential-shaped values from any text before it is logged or returned. */
export function redactSensitive(text: string): string {
  return redactSensitiveArrays(text)
    .replace(sensitiveJsonValue, `$1"${REDACTED}"`)
    .replace(sensitiveJsonNumber, `$1"${REDACTED}"`)
    .replace(sensitiveAssignment, `$1${REDACTED}`)
    .replace(authUrl, REDACTED)
    .replace(urlUserinfo, `$1${REDACTED}@`)
    .replace(bearerValue, REDACTED)
    .replace(basicValue, REDACTED)
    .replace(salesforceTokenShape, REDACTED);
}

/** Build a user-facing error message that cannot leak process output. */
export function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return redactSensitive(error.message).slice(0, 500);
  }
  return 'Unexpected Salesforce CLI error.';
}
