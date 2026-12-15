/** Opaque handle returned by {@link Clock.setTimer}. */
export type TimerHandle = unknown;

export interface TimerOptions {
  /** When false, the timer does not keep a Node process alive. */
  ref: boolean;
}

/** Time source and timer API used by every lane. Internal. */
export interface Clock {
  /** Monotonic milliseconds. */
  now(): number;
  /** Wall-clock epoch milliseconds (`Date.now()` scale). */
  wallNow(): number;
  setTimer(fn: () => void, ms: number, options: TimerOptions): TimerHandle;
  clearTimer(handle: TimerHandle): void;
}

/** Largest delay `setTimeout` accepts without firing at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Clamp a delay to `0..MAX_TIMER_MS`; negative values and NaN become 0. */
export function clampDelay(ms: number): number {
  if (!(ms > 0)) return 0;
  return ms > MAX_TIMER_MS ? MAX_TIMER_MS : ms;
}

interface Unrefable {
  unref(): unknown;
}

function hasUnref(value: unknown): value is Unrefable {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as Partial<Unrefable>).unref === 'function'
  );
}

/** Let a timer not keep the process alive, where the runtime supports it. */
function unrefTimer(handle: unknown): void {
  if (hasUnref(handle)) {
    handle.unref(); // Node, Bun, recent Deno
    return;
  }
  // Older Deno releases return numeric ids and offer Deno.unrefTimer instead.
  const deno = (globalThis as { Deno?: { unrefTimer?: unknown } }).Deno;
  if (typeof handle === 'number' && typeof deno?.unrefTimer === 'function') {
    (deno.unrefTimer as (id: number) => void)(handle);
  }
}

export const systemClock: Clock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  setTimer(fn, ms, { ref }) {
    const handle: unknown = setTimeout(fn, clampDelay(ms));
    if (!ref) unrefTimer(handle);
    return handle;
  },
  clearTimer(handle) {
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  },
};
