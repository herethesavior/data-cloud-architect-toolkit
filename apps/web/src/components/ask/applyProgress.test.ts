// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { applyProgress } from './AskPanel.tsx';
import type { LiveEntry } from './ThinkingView.tsx';

describe('the live steps list', () => {
  it('never repeats a key once the list is capped, so no step is mistaken for another', () => {
    let entries: LiveEntry[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < 60; index += 1) {
      entries = applyProgress(entries, { type: index % 2 === 0 ? 'thought' : 'tool', label: `step ${index}`, ...(index % 2 === 1 ? {} : {}) });
      const keys = entries.map((entry) => entry.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const key of keys) seen.add(key);
    }
    expect(entries).toHaveLength(14);
    // 60 events made 60 different keys: a key is never reused for a later entry.
    expect(seen.size).toBe(60);
  });

  it('still finishes the right step when several run side by side', () => {
    let entries = applyProgress([], { type: 'tool', label: 'Reading A', id: 'a' });
    entries = applyProgress(entries, { type: 'tool', label: 'Reading B', id: 'b' });
    entries = applyProgress(entries, { type: 'tool-done', label: 'Read B', id: 'b' });
    expect(entries.map((entry) => entry.type === 'step' && entry.status)).toEqual(['running', 'done']);
  });
});
