/**
 * Literal values in a definition (`email = x@y.com`, a phone number in a filter) are criteria,
 * not people data, but they can still look personal. Mask them wherever a definition is turned
 * into text, so a snapshot, a shared export, or a question to an AI model never carries them.
 */

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_SHAPED = /\+?\d[\d\s().-]{8,}\d/g;

function maskDigits(match: string, quoted: boolean): string {
  // Dates and short numbers are ordinary criteria.
  if (/^\d{4}-\d{2}-\d{2}/.test(match) || match.replace(/\D/g, '').length < 10) return match;
  // A bare integer such as 1000000000 or an epoch timestamp is a threshold, not a phone number,
  // unless it sits inside a quoted value like '4155550134'.
  if (/^\d+$/.test(match) && !quoted) return match;
  return '‹number›';
}

export function maskLiteral(value: string): string {
  return value
    .replace(EMAIL, '‹email›')
    // Even-numbered parts are outside single quotes, odd-numbered parts are inside them.
    .split(/('[^']*')/)
    .map((part, index) => part.replace(PHONE_SHAPED, (match) => maskDigits(match, index % 2 === 1)))
    .join('');
}
