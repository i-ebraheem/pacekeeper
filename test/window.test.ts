import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { StartWindow } from '../src/window.js';

/** Reserve a slot and use it at once, as when nothing blocks the event loop in between. */
function start(w: StartWindow, now: number): void {
  w.reserve();
  w.commit(now);
}

describe('StartWindow', () => {
  it('allows `limit` starts at once', () => {
    const w = new StartWindow(3, 1000);
    for (let i = 0; i < 3; i++) {
      expect(w.nextAllowedAt(0)).toBe(0);
      start(w, 0);
    }
    expect(w.nextAllowedAt(0)).toBe(1000);
    expect(w.startsInWindow(0)).toBe(3);
  });

  it('is half-open: a start at t no longer counts at t + intervalMs', () => {
    const w = new StartWindow(1, 1000);
    start(w, 100);
    expect(w.nextAllowedAt(1099)).toBe(1100);
    expect(w.startsInWindow(1099)).toBe(1);
    expect(w.nextAllowedAt(1100)).toBe(1100);
    expect(w.startsInWindow(1100)).toBe(0);
  });

  it('frees slots in start order after wrap-around', () => {
    const w = new StartWindow(3, 1000);
    start(w, 0);
    start(w, 100);
    start(w, 200);
    expect(w.nextAllowedAt(1000)).toBe(1000);
    start(w, 1000); // reuses the slot of the start at 0
    expect(w.nextAllowedAt(1000)).toBe(1100);
    expect(w.nextAllowedAt(1100)).toBe(1100);
    start(w, 1100);
    expect(w.nextAllowedAt(1100)).toBe(1200);
    expect(w.nextAllowedAt(1200)).toBe(1200);
    start(w, 1200);
    expect(w.nextAllowedAt(1200)).toBe(2000);
    expect(w.startsInWindow(1500)).toBe(3);
    expect(w.startsInWindow(2050)).toBe(2);
    expect(w.newestStart()).toBe(1200);
  });

  it('works with limit 1', () => {
    const w = new StartWindow(1, 50);
    expect(w.newestStart()).toBe(-Infinity);
    start(w, 10);
    expect(w.nextAllowedAt(10)).toBe(60);
    expect(w.nextAllowedAt(60)).toBe(60);
    start(w, 60);
    expect(w.nextAllowedAt(70)).toBe(110);
    expect(w.newestStart()).toBe(60);
  });

  it('counts a start once regardless of how long its call runs (D-144)', () => {
    const w = new StartWindow(2, 1000);
    start(w, 0);
    // The first call is still running; nothing else is recorded for it.
    expect(w.nextAllowedAt(10)).toBe(10);
    expect(w.startsInWindow(10)).toBe(1);
  });

  it('reports 0 starts when empty', () => {
    expect(new StartWindow(5, 10).startsInWindow(123)).toBe(0);
  });

  it('counts a reserved slot until its start has left the window', () => {
    const w = new StartWindow(2, 100);
    w.reserve();
    w.reserve();
    // Both slots are taken, but nobody knows yet from when they count.
    expect(w.startsInWindow(0)).toBe(2);
    expect(w.nextAllowedAt(0)).toBe(Infinity);
    expect(w.nextAllowedAt(5000)).toBe(Infinity);
    w.commit(5000);
    expect(w.nextAllowedAt(5000)).toBe(5100);
    w.commit(5030);
    expect(w.nextAllowedAt(5030)).toBe(5100);
    expect(w.startsInWindow(5100)).toBe(1);
    expect(w.newestStart()).toBe(5030);
  });

  it('keeps the order of the starts when the log grows after wrapping around', () => {
    const w = new StartWindow(1000, 100);
    for (let t = 0; t < 10; t++) start(w, t);
    expect(w.startsInWindow(106)).toBe(3); // 7, 8 and 9: the log now starts in the middle
    for (let t = 107; t < 207; t++) {
      expect(w.nextAllowedAt(t)).toBe(t);
      start(w, t); // more than fits, so the log grows several times
    }
    expect(w.startsInWindow(206)).toBe(100);
    for (let t = 207; t < 307; t++) expect(w.startsInWindow(t)).toBe(306 - t);
  });

  it('agrees with a plain list of start times', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 1, max: 50 }),
        fc.array(fc.tuple(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 40 })), {
          maxLength: 60,
        }),
        (limit, intervalMs, steps) => {
          const w = new StartWindow(limit, intervalMs);
          const starts: number[] = [];
          let now = 0;
          for (const [wait, burst] of steps) {
            now += wait;
            for (let i = 0; i < burst; i++) {
              const inWindow = starts.filter((t) => now < t + intervalMs);
              expect(w.startsInWindow(now)).toBe(inWindow.length);
              const [oldest = 0] = inWindow;
              expect(w.nextAllowedAt(now)).toBe(
                inWindow.length < limit ? now : oldest + intervalMs,
              );
              if (inWindow.length >= limit) break;
              start(w, now);
              starts.push(now);
            }
          }
        },
      ),
    );
  });
});
