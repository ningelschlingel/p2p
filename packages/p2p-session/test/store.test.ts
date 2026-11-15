import { describe, expect, it, vi } from 'vitest';
import { derived, WritableStore } from '../src/shared/store.js';

describe('WritableStore', () => {
  it('reports the current value on subscribe, then every change', () => {
    const store = new WritableStore(1);
    const listener = vi.fn();
    store.subscribe(listener);
    store.set(2);
    store.set(2);
    expect(listener.mock.calls).toEqual([[1], [2]]);
  });
});

describe('derived', () => {
  it('returns the same value object while its inputs stay the same', () => {
    const source = new WritableStore({ count: 1 });
    const doubled = derived([source], ({ count }) => ({ value: count * 2 }));
    expect(doubled.get()).toBe(doubled.get());
  });

  it('follows its sources while subscribed', () => {
    const a = new WritableStore(1);
    const b = new WritableStore(10);
    const sum = derived([a, b], (x, y) => x + y);
    const listener = vi.fn();
    const unsubscribe = sum.subscribe(listener);
    a.set(2);
    b.set(20);
    unsubscribe();
    a.set(3);
    expect(listener.mock.calls).toEqual([[11], [12], [22]]);
    expect(sum.get()).toBe(23);
  });
});
