export type StatusTone = 'neutral' | 'success' | 'warning' | 'danger';

/**
 * Classify a free-form metadata status into a badge tone. Salesforce status
 * strings are not a controlled vocabulary ("Completed with errors",
 * "INACTIVE"), so match word families and check failure words first.
 */
export function statusTone(status: string | null | undefined): StatusTone {
  const value = status?.trim().toLowerCase() ?? '';
  if (/\b(?:failed|failure|failures|error|errors|invalid)\b/.test(value)) return 'danger';
  if (/\b(?:paused|stopped|suspended|inactive|disabled)\b/.test(value)) return 'warning';
  if (/\b(?:active|running|healthy|success|successful|complete|completed)\b/.test(value)) return 'success';
  return 'neutral';
}
