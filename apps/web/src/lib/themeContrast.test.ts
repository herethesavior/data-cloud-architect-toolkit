import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * WCAG contrast guard for the design tokens in styles.css.
 *
 * Every text pair actually rendered by the explorers (and shared chrome)
 * must meet AA normal-text contrast (4.5:1) in all three themes — light,
 * dark/Forest, dark/Midnight — and graphical pairs (borders, edge strokes,
 * minimap marks, focus outlines) must meet the 3:1 non-text floor. Editing
 * a token that breaks a pair fails here instead of shipping unreadable text.
 */

const css = readFileSync(fileURLToPath(new URL('../styles.css', import.meta.url)), 'utf8');

function blockVars(selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`theme block not found: ${selector}`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  const vars: Record<string, string> = {};
  for (const match of css.slice(open + 1, close).matchAll(/(--color-[a-z-]+):\s*(#[0-9a-f]{6});/gi)) {
    vars[match[1]] = match[2]!.toLowerCase();
  }
  return vars;
}

const THEMES: Record<string, Record<string, string>> = {
  light: blockVars('@theme {'),
  'dark/forest': blockVars("html[data-theme='dark'] {"),
  'dark/midnight': blockVars("html[data-theme='dark'][data-palette='midnight'] {"),
};

function luminance(hex: string): number {
  const channels = [0, 2, 4].map((offset) => parseInt(hex.slice(1 + offset, 3 + offset), 16) / 255);
  const linear = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrastRatio(foreground: string, background: string): number {
  const [high, low] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (high! + 0.05) / (low! + 0.05);
}

function token(vars: Record<string, string>, theme: string, name: string): string {
  const value = vars[`--color-${name}`];
  if (!value) throw new Error(`${theme} theme is missing --color-${name}`);
  return value;
}

/** [foreground, background] pairs rendered as text at normal sizes. */
const TEXT_PAIRS: Array<[string, string]> = [
  ['ink', 'surface'], ['ink', 'surface-alt'], ['ink', 'canvas'],
  ['ink-soft', 'surface'], ['ink-soft', 'surface-alt'], ['ink-soft', 'canvas'],
  ['ink-faint', 'surface'], ['ink-faint', 'surface-alt'], ['ink-faint', 'canvas'],
  ['brand', 'surface'], ['brand', 'surface-alt'], ['brand', 'brand-soft'],
  ['brand-strong', 'brand-soft'], ['brand-strong', 'surface'],
  ['on-brand', 'brand'], ['on-brand', 'brand-strong'], ['on-brand', 'danger'],
  ['success', 'success-soft'], ['warning', 'warning-soft'], ['danger', 'danger-soft'],
  ['success', 'surface'], ['warning', 'surface'], ['danger', 'surface'],
  ['violet', 'violet-soft'], ['info', 'info-soft'],
];

/** [foreground, background] pairs rendered as graphics/boundaries (WCAG 1.4.11). */
const NON_TEXT_PAIRS: Array<[string, string]> = [
  ['line-strong', 'surface'], ['line-strong', 'surface-alt'],
  ['brand', 'surface'], ['brand', 'surface-alt'],
  ['success', 'surface-alt'], ['warning', 'surface-alt'], ['danger', 'surface-alt'],
  ['ink-faint', 'surface-alt'], ['ink-soft', 'surface'], ['ink-soft', 'surface-alt'],
];

describe('theme token contrast (WCAG AA)', () => {
  it.each(Object.entries(THEMES))('%s text pairs meet 4.5:1', (theme, vars) => {
    for (const [foreground, background] of TEXT_PAIRS) {
      const ratio = contrastRatio(token(vars, theme, foreground), token(vars, theme, background));
      expect(ratio, `${theme}: ${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(Object.entries(THEMES))('%s graphical pairs meet 3:1', (theme, vars) => {
    for (const [foreground, background] of NON_TEXT_PAIRS) {
      const ratio = contrastRatio(token(vars, theme, foreground), token(vars, theme, background));
      expect(ratio, `${theme}: ${foreground} on ${background}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(['@theme {', "html[data-theme='dark'] {", "html[data-theme='dark'][data-palette='midnight'] {"])(
    'minimap mask in %s is translucent so off-viewport nodes stay visible',
    (selector) => {
      const start = css.indexOf(selector);
      expect(start, `theme block not found: ${selector}`).toBeGreaterThanOrEqual(0);
      const open = css.indexOf('{', start);
      const close = css.indexOf('}', open);
      const match = css.slice(open + 1, close).match(/--color-minimap-mask:\s*rgba\(\d+,\s*\d+,\s*\d+,\s*([0-9.]+)\)/);
      expect(match, `${selector} must define --color-minimap-mask`).not.toBeNull();
      const alpha = Number(match![1]);
      expect(alpha).toBeGreaterThan(0);
      expect(alpha).toBeLessThan(1);
    },
  );
});
