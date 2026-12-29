import { describe, expect, it } from 'vitest';
import type { TransformExplanation } from '@dcat/core';
import { fitExplanation, MAX_TRANSFORM_METADATA_BYTES } from './transforms.ts';

const step = (index: number, detailBytes: number) => ({
  id: `S${index}`, kind: 'formula' as const, action: 'formula', label: `Step ${index}`, group: null, sources: [],
  sentence: `Step ${index} does a thing.`,
  details: [{ label: 'Formula', value: 'x'.repeat(detailBytes) }],
  explained: true,
});
const make = (steps: number, detailBytes: number): TransformExplanation => ({
  version: 1, name: 'T', label: 'T', supported: true, reason: null,
  steps: Array.from({ length: steps }, (_, index) => step(index, detailBytes)),
  groups: [], outputs: [], fieldFlow: [], truncated: false, unexplained: 0,
});
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

describe('fitExplanation', () => {
  it('leaves a normal explanation alone', () => {
    const small = make(20, 100);
    expect(fitExplanation(small)).toBe(small);
  });

  it('drops the per-step detail rows first, keeps every sentence, and says it was cut', () => {
    const big = make(1_000, 700);
    expect(bytes(big)).toBeGreaterThan(MAX_TRANSFORM_METADATA_BYTES);
    const fitted = fitExplanation(big)!;
    expect(bytes(fitted)).toBeLessThanOrEqual(MAX_TRANSFORM_METADATA_BYTES);
    expect(fitted.steps).toHaveLength(1_000);
    expect(fitted.steps[0]!.details).toEqual([]);
    expect(fitted.steps[0]!.sentence).toBe('Step 0 does a thing.');
    expect(fitted.truncated).toBe(true);
  });
});
