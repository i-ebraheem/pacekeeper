import { afterEach, describe, expect, it, vi } from 'vitest';
import { clampDelay, MAX_TIMER_MS, systemClock } from '../src/clock.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('systemClock', () => {
  it('now() does not go backwards', () => {
    const a = systemClock.now();
    const b = systemClock.now();
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it('wallNow() is Date.now() scale', () => {
    expect(Math.abs(systemClock.wallNow() - Date.now())).toBeLessThan(1000);
  });

  it('runs a timer', async () => {
    await new Promise<void>((resolve) => {
      systemClock.setTimer(resolve, 1, { ref: true });
    });
  });

  it('does not run a cleared timer', async () => {
    const fn = vi.fn();
    const handle = systemClock.setTimer(fn, 1, { ref: false });
    systemClock.clearTimer(handle);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fn).not.toHaveBeenCalled();
  });

  it('tolerates a timer handle without unref (browsers return numbers)', () => {
    const spy = vi.spyOn(globalThis, 'setTimeout').mockReturnValue(42 as never);
    expect(() => systemClock.setTimer(() => undefined, 5, { ref: false })).not.toThrow();
    expect(spy).toHaveBeenCalledOnce();
  });

  it('unrefs numeric handles with Deno.unrefTimer when it exists', () => {
    const unrefTimer = vi.fn();
    vi.stubGlobal('Deno', { unrefTimer });
    try {
      vi.spyOn(globalThis, 'setTimeout').mockReturnValue(42 as never);
      systemClock.setTimer(() => undefined, 5, { ref: false });
      expect(unrefTimer).toHaveBeenCalledExactlyOnceWith(42);
      systemClock.setTimer(() => undefined, 5, { ref: true });
      expect(unrefTimer).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prefers the handle's own unref()", () => {
    const unrefTimer = vi.fn();
    const unref = vi.fn();
    vi.stubGlobal('Deno', { unrefTimer });
    try {
      vi.spyOn(globalThis, 'setTimeout').mockReturnValue({ unref } as never);
      systemClock.setTimer(() => undefined, 5, { ref: false });
      expect(unref).toHaveBeenCalledOnce();
      expect(unrefTimer).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('clamps delays above MAX_TIMER_MS', () => {
    const spy = vi.spyOn(globalThis, 'setTimeout').mockReturnValue(1 as never);
    systemClock.setTimer(() => undefined, 30 * 24 * 3600 * 1000, { ref: false });
    expect(spy.mock.calls[0]?.[1]).toBe(MAX_TIMER_MS);
  });
});

describe('clampDelay', () => {
  it.each([
    [-5, 0],
    [Number.NaN, 0],
    [0, 0],
    [10, 10],
    [MAX_TIMER_MS + 1, MAX_TIMER_MS],
    [Infinity, MAX_TIMER_MS],
  ])('%d -> %d', (input, expected) => {
    expect(clampDelay(input)).toBe(expected);
  });
});
