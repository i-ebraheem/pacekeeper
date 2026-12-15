import type { Clock, TimerHandle } from './clock.js';
import type { ResolvedKeyOptions } from './options.js';
import { PriorityQueue, type Entry } from './queue.js';
import type { CallResult, PacerEvents, RunFn } from './types.js';
import { StartWindow } from './window.js';

export type Emit = <E extends keyof PacerEvents>(event: E, payload: PacerEvents[E]) => void;

export interface LaneInit {
  key: string;
  options: ResolvedKeyOptions;
  clock: Clock;
  emit: Emit;
  /** Called when the lane meets every eviction condition. */
  onEvictable: (lane: Lane) => void;
  evictIdleAfterMs: number;
  /** False for the default `''` lane. */
  evictable: boolean;
}

interface Call {
  fn: RunFn<unknown>;
  signal: AbortSignal | undefined;
  priority: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  queuedAt: number;
  startedAt: number;
  settled: boolean;
  entry: Entry<Call> | undefined;
}

/** Per-key state machine: queue, start window, running calls and one timer. */
export class Lane {
  readonly key: string;
  readonly options: ResolvedKeyOptions;
  #clock: Clock;
  #emit: Emit;
  #onEvictable: (lane: Lane) => void;
  #evictIdleAfterMs: number;
  #evictable: boolean;

  #queue = new PriorityQueue<Call>();
  #window: StartWindow;
  #inFlight = 0;
  /** Running calls in start order. */
  #running = new Set<Call>();
  #lastActivity: number;
  #busy = false;

  #timer: { handle: TimerHandle } | undefined;
  #pumping = false;
  #pumpAgain = false;

  constructor(init: LaneInit) {
    this.key = init.key;
    this.options = init.options;
    this.#clock = init.clock;
    this.#emit = init.emit;
    this.#onEvictable = init.onEvictable;
    this.#evictIdleAfterMs = init.evictIdleAfterMs;
    this.#evictable = init.evictable;
    this.#window = new StartWindow(init.options.limit, init.options.intervalMs);
    this.#lastActivity = init.clock.now();
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get queued(): number {
    return this.#queue.size;
  }

  /** Queue `fn`. Arguments must already be validated. Never throws. */
  run<T>(fn: RunFn<T>, signal: AbortSignal | undefined, priority: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const now = this.#clock.now();
      const call: Call = {
        fn,
        signal,
        priority,
        resolve: resolve as (value: unknown) => void,
        reject,
        queuedAt: now,
        startedAt: 0,
        settled: false,
        entry: undefined,
      };
      call.entry = this.#queue.push(call, priority);
      this.#busy = true;
      this.#emit('queued', { key: this.key, priority, queued: this.#queue.size });
      this.#pump();
    });
  }

  #pump(): void {
    if (this.#pumping) {
      this.#pumpAgain = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#pumpAgain = false;
        const now = this.#clock.now();
        for (let next = this.#queue.peek(); next !== undefined; next = this.#queue.peek()) {
          if (this.#inFlight >= this.options.maxConcurrent) break; // a settle pumps again
          if (this.#window.nextAllowedAt(now) > now) break;
          this.#queue.remove(next);
          this.#start(next.value, now);
        }
        this.#checkIdle();
        this.#reschedule(now);
        // A listener may have called back into the lane and set #pumpAgain.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      } while (this.#pumpAgain);
    } finally {
      this.#pumping = false;
    }
  }

  #start(call: Call, now: number): void {
    call.entry = undefined;
    call.startedAt = now;
    this.#window.record(now);
    this.#inFlight++;
    this.#running.add(call);
    this.#lastActivity = now;
    this.#emit('started', {
      key: this.key,
      waitMs: now - call.queuedAt,
      inFlight: this.#inFlight,
    });
    // Defer fn to a microtask so it never runs inside run(), and so a
    // synchronous throw becomes a rejection.
    Promise.resolve()
      .then(() => call.fn({ signal: call.signal }))
      .then(
        (value: unknown) => {
          this.#finish(call, 'fulfilled', value);
        },
        (error: unknown) => {
          this.#finish(call, 'rejected', error);
        },
      );
  }

  #finish(call: Call, result: 'fulfilled' | 'rejected', value: unknown): void {
    const now = this.#clock.now();
    this.#settle(call, result, value);
    this.#inFlight--;
    this.#running.delete(call);
    this.#lastActivity = now;
    this.#emit('done', {
      key: this.key,
      result,
      waitMs: call.startedAt - call.queuedAt,
      runMs: now - call.startedAt,
    });
    this.#pump();
  }

  #settle(call: Call, result: CallResult, value: unknown): void {
    if (call.settled) return;
    call.settled = true;
    if (result === 'fulfilled') call.resolve(value);
    else call.reject(value);
  }

  #checkIdle(): void {
    if (!this.#busy || this.#queue.size > 0 || this.#inFlight > 0) return;
    this.#busy = false;
    this.#emit('idle', { key: this.key });
  }

  #reschedule(now: number): void {
    if (this.#timer !== undefined) {
      this.#clock.clearTimer(this.#timer.handle);
      this.#timer = undefined;
    }
    let at = Infinity;
    let ref = false;
    if (this.#queue.size > 0) {
      // Blocked only by maxConcurrent: a settle will pump, no timer needed.
      if (this.#inFlight < this.options.maxConcurrent) {
        at = this.#window.nextAllowedAt(now);
        ref = true;
      }
    } else if (this.#inFlight === 0 && this.#evictable && this.#evictIdleAfterMs !== Infinity) {
      at = this.#evictAt();
    }
    if (at !== Infinity) {
      const timer = {
        handle: this.#clock.setTimer(
          () => {
            if (this.#timer === timer) this.#onTimer();
          },
          at - now,
          { ref },
        ),
      };
      this.#timer = timer;
    }
  }

  #evictAt(): number {
    return Math.max(
      this.#window.newestStart() + this.options.intervalMs,
      this.#lastActivity + this.#evictIdleAfterMs,
    );
  }

  #isEvictable(now: number): boolean {
    return (
      this.#evictable && this.#queue.size === 0 && this.#inFlight === 0 && this.#evictAt() <= now
    );
  }

  #onTimer(): void {
    this.#timer = undefined;
    if (this.#isEvictable(this.#clock.now())) {
      this.#onEvictable(this);
      return;
    }
    this.#pump();
  }
}
