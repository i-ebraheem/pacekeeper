import { clampDelay, type Clock, type TimerHandle, type TimerOptions } from '../../src/clock.js';
import { flush } from './deferred.js';

interface ManualTimer {
  id: number;
  at: number;
  fn: () => void;
  ref: boolean;
}

/** A clock that only moves when a test calls `advance` or `block`. */
export class ManualClock implements Clock {
  #now: number;
  #wallOffset: number;
  #nextId = 1;
  #timers = new Map<number, ManualTimer>();

  constructor({
    now = 0,
    wallNow = Date.UTC(2026, 0, 1),
  }: { now?: number; wallNow?: number } = {}) {
    this.#now = now;
    this.#wallOffset = wallNow - now;
  }

  now(): number {
    return this.#now;
  }

  wallNow(): number {
    return this.#now + this.#wallOffset;
  }

  setTimer(fn: () => void, ms: number, { ref }: TimerOptions): TimerHandle {
    const id = this.#nextId++;
    this.#timers.set(id, { id, at: this.#now + clampDelay(ms), fn, ref });
    return id;
  }

  clearTimer(handle: TimerHandle): void {
    this.#timers.delete(handle as number);
  }

  /** Move time forward, running each due timer in time order, then flush microtasks. */
  async advance(ms: number): Promise<void> {
    let end = this.#now + ms;
    await flush();
    for (;;) {
      end = Math.max(end, this.#now); // a function may have blocked past `end`
      let next: ManualTimer | undefined;
      for (const timer of this.#timers.values()) {
        if (timer.at <= end && (next === undefined || timer.at < next.at)) next = timer;
      }
      if (next === undefined) break;
      this.#timers.delete(next.id);
      this.#now = Math.max(this.#now, next.at);
      next.fn();
      await flush();
    }
    this.#now = end;
    await flush();
  }

  /**
   * Move time forward without running anything, like synchronous code that
   * blocks the event loop. Timers that became due run on the next `advance`.
   */
  block(ms: number): void {
    this.#now += ms;
  }

  pendingTimers(): number {
    return this.#timers.size;
  }

  refTimers(): number {
    let count = 0;
    for (const timer of this.#timers.values()) if (timer.ref) count++;
    return count;
  }
}
