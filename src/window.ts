/**
 * Rolling log of the last `limit` start times, kept in a ring buffer.
 *
 * The window is half-open: a start at time `t` counts while `now < t + intervalMs`.
 */
export class StartWindow {
  readonly limit: number;
  readonly intervalMs: number;
  #times: Float64Array;
  #head = 0; // index of the oldest recorded start
  #count = 0;

  constructor(limit: number, intervalMs: number) {
    this.limit = limit;
    this.intervalMs = intervalMs;
    this.#times = new Float64Array(limit);
  }

  /** Earliest time at which one more start keeps the limit. */
  nextAllowedAt(now: number): number {
    if (this.#count < this.limit) return now;
    const oldest = this.#times[this.#head] ?? -Infinity;
    return Math.max(now, oldest + this.intervalMs);
  }

  /** Record a start at `now`, overwriting the oldest slot once full. */
  record(now: number): void {
    if (this.#count < this.limit) {
      this.#times[(this.#head + this.#count) % this.limit] = now;
      this.#count++;
    } else {
      this.#times[this.#head] = now;
      this.#head = (this.#head + 1) % this.limit;
    }
  }

  /** Number of recorded starts still inside the window at `now`. */
  startsInWindow(now: number): number {
    const cutoff = now - this.intervalMs;
    let n = 0;
    for (let i = this.#count - 1; i >= 0; i--) {
      const t = this.#times[(this.#head + i) % this.limit] ?? -Infinity;
      if (t <= cutoff) break;
      n++;
    }
    return n;
  }

  /** Time of the most recent start, or `-Infinity` when none was recorded. */
  newestStart(): number {
    if (this.#count === 0) return -Infinity;
    return this.#times[(this.#head + this.#count - 1) % this.limit] ?? -Infinity;
  }
}
