/** Slots allocated at first; the log doubles when it needs more, up to `limit`. */
const INITIAL_SLOTS = 16;

/**
 * Rolling log of start times, kept in a ring buffer.
 *
 * A slot is taken in two steps. `reserve()` claims it when the lane lets a call
 * go; `commit()` records the time at which the call's function really begins. A
 * reserved slot always counts as used, so code that blocks the event loop in
 * between can never squeeze extra starts into one window.
 *
 * The window is half-open: a start at time `t` counts while `now < t + intervalMs`.
 */
export class StartWindow {
  #limit: number;
  #intervalMs: number;
  #times: Float64Array;
  #head = 0; // index of the oldest recorded start
  #count = 0;
  #reserved = 0;
  #newest = -Infinity;

  constructor(limit: number, intervalMs: number) {
    this.#limit = limit;
    this.#intervalMs = intervalMs;
    this.#times = new Float64Array(Math.min(limit, INITIAL_SLOTS));
  }

  /**
   * Earliest time at which one more start keeps the limit. `Infinity` when
   * every slot is reserved: a `commit()` has to come first.
   */
  nextAllowedAt(now: number): number {
    this.#forget(now);
    if (this.#count + this.#reserved < this.#limit) return now;
    return this.#count === 0 ? Infinity : this.#oldest() + this.#intervalMs;
  }

  /** Claim a slot. Only allowed when `nextAllowedAt(now) <= now`. */
  reserve(): void {
    this.#reserved++;
  }

  /** Turn one reserved slot into a start at `now`. */
  commit(now: number): void {
    this.#reserved--;
    if (this.#count === this.#times.length) this.#grow();
    this.#times[(this.#head + this.#count) % this.#times.length] = now;
    this.#count++;
    this.#newest = now;
  }

  /** Number of starts inside the window at `now`, reserved slots included. */
  startsInWindow(now: number): number {
    this.#forget(now);
    return this.#count + this.#reserved;
  }

  /** Time of the most recent start, or `-Infinity` when none was recorded. */
  newestStart(): number {
    return this.#newest;
  }

  #oldest(): number {
    return this.#times[this.#head] ?? -Infinity;
  }

  /** Drop starts that have left the window. */
  #forget(now: number): void {
    while (this.#count > 0 && this.#oldest() + this.#intervalMs <= now) {
      this.#head = (this.#head + 1) % this.#times.length;
      this.#count--;
    }
  }

  #grow(): void {
    const old = this.#times;
    this.#times = new Float64Array(Math.min(this.#limit, old.length * 2));
    // Copy in start order: from the oldest to the end, then the part that wrapped around.
    this.#times.set(old.subarray(this.#head));
    this.#times.set(old.subarray(0, this.#head), old.length - this.#head);
    this.#head = 0;
  }
}
