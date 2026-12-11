const REDACTED = '[REDACTED]';

const credentialKey = String.raw`(?:access[_-]?token|refresh[_-]?token|auth[_-]?token|sfdx[_-]?auth[_-]?url|auth[_-]?url|password|client[_-]?secret|api[_-]?key|id[_-]?token|session[_-]?id|token|private[_-]?key|jwt|secret)`;
const sensitiveJsonValue = new RegExp(`("[\\w.\\-]*?(?:${credentialKey})[\\w.\\-]*"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, 'gi');
const sensitiveJsonArray = new RegExp(`("[\\w.\\-]*?(?:${credentialKey})[\\w.\\-]*"\\s*:\\s*\\[)(?:\\s*"(?:\\\\.|[^"\\\\])*",?)+\\s*(\\])`, 'gi');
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
  return text
    .replace(sensitiveJsonArray, `$1"${REDACTED}"$2`)
    .replace(sensitiveJsonValue, `$1"${REDACTED}"`)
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
