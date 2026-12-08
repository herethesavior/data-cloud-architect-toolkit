import { describe, expect, it } from 'vitest';
import { statusTone } from './statusTone.ts';

describe('statusTone', () => {
  it('maps known statuses to honest tones and leaves unknown values neutral', () => {
    expect(statusTone('Active')).toBe('success');
    expect(statusTone('Paused')).toBe('warning');
    expect(statusTone('Failed')).toBe('danger');
    expect(statusTone('Custom status')).toBe('neutral');
    expect(statusTone(null)).toBe('neutral');
  });

  it('treats inactive as stopped even though it contains "active"', () => {
    expect(statusTone('INACTIVE')).toBe('warning');
    expect(statusTone('Inactive')).toBe('warning');
    expect(statusTone('inactive')).toBe('warning');
  });

  it('prioritizes an error over a completion word in mixed statuses', () => {
    expect(statusTone('Completed with errors')).toBe('danger');
  });
});
