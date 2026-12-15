import { describe, expect, it } from 'vitest';
import { StartWindow } from '../src/window.js';

describe('StartWindow', () => {
  it('allows `limit` starts at once', () => {
    const w = new StartWindow(3, 1000);
    for (let i = 0; i < 3; i++) {
      expect(w.nextAllowedAt(0)).toBe(0);
      w.record(0);
    }
    expect(w.nextAllowedAt(0)).toBe(1000);
    expect(w.startsInWindow(0)).toBe(3);
  });

  it('is half-open: a start at t no longer counts at t + intervalMs', () => {
    const w = new StartWindow(1, 1000);
    w.record(100);
    expect(w.nextAllowedAt(1099)).toBe(1100);
    expect(w.startsInWindow(1099)).toBe(1);
    expect(w.nextAllowedAt(1100)).toBe(1100);
    expect(w.startsInWindow(1100)).toBe(0);
  });

  it('frees slots in start order after wrap-around', () => {
    const w = new StartWindow(3, 1000);
    w.record(0);
    w.record(100);
    w.record(200);
    w.record(1000); // overwrites the start at 0
    expect(w.nextAllowedAt(1000)).toBe(1100);
    w.record(1100);
    expect(w.nextAllowedAt(1100)).toBe(1200);
    w.record(1200);
    expect(w.nextAllowedAt(1200)).toBe(2000);
    expect(w.startsInWindow(1500)).toBe(3);
    expect(w.startsInWindow(2050)).toBe(2);
    expect(w.newestStart()).toBe(1200);
  });

  it('works with limit 1', () => {
    const w = new StartWindow(1, 50);
    expect(w.newestStart()).toBe(-Infinity);
    w.record(10);
    expect(w.nextAllowedAt(10)).toBe(60);
    w.record(60);
    expect(w.nextAllowedAt(70)).toBe(110);
    expect(w.newestStart()).toBe(60);
  });

  it('counts a start once regardless of how long its call runs (D-144)', () => {
    const w = new StartWindow(2, 1000);
    w.record(0);
    // The first call is still running; nothing else is recorded for it.
    expect(w.nextAllowedAt(10)).toBe(10);
    expect(w.startsInWindow(10)).toBe(1);
  });

  it('reports 0 starts when empty', () => {
    expect(new StartWindow(5, 10).startsInWindow(123)).toBe(0);
  });
});
