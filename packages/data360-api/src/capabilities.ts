import type { RetrievalStatus } from '@dcat/core';

/** Pull a numeric HTTP status out of a redacted CLI error message when present. */
export function extractHttpStatus(message: string): number | null {
  const patterns = [
    /\b(?:http\s+)?status(?:\s+code)?\s*[:=]?\s*([45]\d{2})\b/i,
    /\b(?:exit(?:ed)?(?:\s+with)?\s+code|error\s+code)\s*[:=]?\s*([45]\d{2})\b/i,
    /\((\d{3})\)/,
    /\b([45]\d{2})\s+(?:Forbidden|Unauthorized|Not Found|Bad Request|Server Error|Too Many Requests|Service Unavailable|Gateway Timeout|Internal Server Error|Bad Gateway|Request Timeout|error)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (!match) continue;
    const status = Number(match[1]);
    if (status >= 400 && status <= 599) return status;
  }
  return null;
}

export const OUTPUT_LIMIT_MESSAGE =
  'Salesforce CLI could not read this response because it was too large. Start a new load to use smaller pages.';

/** Human labels for the optional families, used in bridge-too-old guidance. */
export const OPTIONAL_FAMILY_LABELS: Record<string, string> = {
  'calculated-insights': 'Calculated Insights',
  segments: 'Segments',
  activations: 'Activations',
  'activation-targets': 'Activation Targets',
  'identity-resolutions': 'Identity Resolution',
  'data-graphs': 'Data Graphs',
  'data-actions': 'Data Actions',
  'data-action-targets': 'Data Action Targets',
};

/** An older bridge does not know this family's read yet; say so plainly. */
export function bridgeTooOldMessage(family: string): string {
  const label = OPTIONAL_FAMILY_LABELS[family] ?? family;
  return `Your bridge is too old to read ${label}. Update the bridge to enable it.`;
}

export const CALCULATED_INSIGHT_BRIDGE_TOO_OLD_MESSAGE = bridgeTooOldMessage('calculated-insights');

/** True when a bridge rejected an operation it does not know yet. */
export function isUnsupportedBridgeOperationMessage(message: string): boolean {
  return /Unsupported bridge operation/i.test(message);
}

/** The CLI output cap is a size problem, not an access or capability failure. */
export function isOutputLimitMessage(message: string): boolean {
  return /Salesforce CLI output exceeded the safe size limit|could not read this response because it was too large/i
    .test(message);
}

/** A 403 is access denied, not proof that Data 360 is disabled. */
export function classifyRestFailure(status: number | null, message: string): {
  status: Extract<RetrievalStatus, 'forbidden' | 'unsupported' | 'error'>;
  message: string;
} {
  if (isOutputLimitMessage(message)) {
    return { status: 'error', message: OUTPUT_LIMIT_MESSAGE };
  }
  const disabledText = /\bFUNCTIONALITY_NOT_ENABLED\b|\bnot\s+(?:currently\s+)?enabled\s+for\s+this\s+(?:user\s+type\s+or\s+org|org)\b/i;
  // FUNCTIONALITY_NOT_ENABLED can arrive wrapped in a 403; it is a
  // not-enabled answer, not a permissions problem, so it wins over 403.
  if (disabledText.test(message)) {
    return {
      status: 'unsupported',
      message: `Data 360 is not enabled for this user or org. ${message}`.trim(),
    };
  }
  if (status === 403 || /\bFORBIDDEN\b|\bINSUFFICIENT_ACCESS\b/i.test(message)) {
    return {
      status: 'forbidden',
      message: `Access denied. The current user may need Data 360 permissions or API access. ${message}`.trim(),
    };
  }
  const unsupportedText = /unsupported|not\s+(?:currently\s+)?enabled|unknown endpoint|(?:endpoint|resource|path|url)\s+not found/i;
  // A numeric HTTP status outranks free-text hints: a 500/429 whose body
  // merely contains the word "unsupported" is a transient server failure,
  // not proof the endpoint is unavailable, and must stay retryable. Only a
  // missing status (bare CLI/API text) lets the prose decide.
  // Bare errorCodes survive the adapter without a numeric status; an
  // endpoint-level NOT_FOUND is still 'unsupported', not a generic error.
  // (Word-boundary underscore form: prose like "user not found" stays error.)
  if (status === 404 || /\bNOT_FOUND\b/.test(message) || (status === null && unsupportedText.test(message))) {
    return {
      status: 'unsupported',
      message: `This endpoint is unavailable for this org or API version. ${message}`.trim(),
    };
  }
  return { status: 'error', message: message || 'The request failed.' };
}
