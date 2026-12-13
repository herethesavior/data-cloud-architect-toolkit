// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearErdViewState,
  defaultErdViewState,
  loadErdViewState,
  saveErdViewState,
} from './erdPreferences.ts';

const store = new Map<string, string>();
const storage: Storage = {
  get length() { return store.size; },
  clear: () => store.clear(),
  getItem: (key) => store.get(key) ?? null,
  key: (index) => [...store.keys()][index] ?? null,
  removeItem: (key) => { store.delete(key); },
  setItem: (key, value) => { store.set(key, value); },
};

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  store.clear();
});

describe('erd preferences', () => {
  it('round-trips the trace mode per context and rejects nonsense values', () => {
    const state = defaultErdViewState();
    state.traceMode = 'downstream';
    state.objectType = 'both';
    saveErdViewState('demo:demo-uat', state);
    expect(storage.getItem('dcat.erd.v1.demo:demo-uat')).toBeTruthy();
    expect(loadErdViewState('demo:demo-uat')).toEqual(state);
    expect(loadErdViewState('live:prod-org:001').traceMode).toBe('off');

    store.set('dcat.erd.v1.demo:demo-uat', JSON.stringify({ traceMode: 'sideways' }));
    expect(loadErdViewState('demo:demo-uat').traceMode).toBe('off');

    clearErdViewState('demo:demo-uat');
    expect(loadErdViewState('demo:demo-uat')).toEqual(defaultErdViewState());
  });

  it('survives a throwing localStorage getter (blocked storage)', () => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('denied', 'SecurityError'); },
    });
    expect(loadErdViewState('demo:demo-uat')).toEqual(defaultErdViewState());
    expect(() => saveErdViewState('demo:demo-uat', defaultErdViewState())).not.toThrow();
    expect(() => clearErdViewState('demo:demo-uat')).not.toThrow();
  });

  it('reads older saves without a trace mode as off', () => {
    store.set('dcat.erd.v1.demo:demo-uat', JSON.stringify({ objectType: 'dlo' }));
    const loaded = loadErdViewState('demo:demo-uat');
    expect(loaded.objectType).toBe('dlo');
    expect(loaded.traceMode).toBe('off');
  });
});
