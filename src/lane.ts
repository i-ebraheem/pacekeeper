import type { Clock, TimerHandle } from './clock.js';
import { resolveRetryAfterMs, type Detector, type Outcome } from './detect.js';
import {
  ClearedError,
  DisposedError,
  DroppedError,
  QueueFullError,
  TimeoutError,
} from './errors.js';
import type { ResolvedKeyOptions } from './options.js';
import { PriorityQueue, type Entry } from './queue.js';
import type { CallResult, PacerEvents, PacerStats, PauseReason, RunFn } from './types.js';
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
  timeoutMs: number | undefined;
  /** Aborts the signal `fn` received; set while the call runs. */
  controller: AbortController | undefined;
  /** The `timeoutMs` timer of a running call. */
  timer: { handle: TimerHandle } | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  queuedAt: number;
  startedAt: number;
  settled: boolean;
  entry: Entry<Call> | undefined;
}

/** Per-key state machine: queue, start window, running calls, pauses and one timer. */
export class Lane {
  readonly key: string;
  readonly options: ResolvedKeyOptions;
  #clock: Clock;
  #emit: Emit;
  #onEvictable: (lane: Lane) => void;
  #evictIdleAfterMs: number;
  #evictable: boolean;

  #queue = new PriorityQueue<Call>();
  /** Queued calls in arrival order (the first is the oldest), for stats. */
  #waiting = new Set<Call>();
  /**
   * One abort listener per distinct signal, shared by that signal's queued
   * and running calls.
   */
  #signals = new Map<AbortSignal, { calls: Set<Call>; onAbort: () => void }>();
  #window: StartWindow;
  #inFlight = 0;
  /** Running calls in start order. */
  #running = new Set<Call>();
  #lastActivity: number;
  #busy = false;
  #idleWaiters: (() => void)[] = [];

  /** Pause end times on the monotonic clock; 0 when none. */
  #manualUntil = 0;
  #blockedUntil = 0;
  #quotaUntil = 0;
  /** Pause state as last reported through events. */
  #reportedPause = { paused: false, until: 0 };

  #disposed = false;
  #disposePromise: Promise<void> | undefined;
  #resolveDispose: (() => void) | undefined;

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

  get disposed(): boolean {
    return this.#disposed;
  }

  // ---------------------------------------------------------------- calls

  /** Queue `fn`. Arguments must already be validated. Never throws. */
  run<T>(
    fn: RunFn<T>,
    signal: AbortSignal | undefined,
    priority: number,
    timeoutMs?: number,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#disposed) {
        reject(new DisposedError());
        return;
      }
      if (signal?.aborted === true) {
        // Aborts reject with the signal's reason unchanged, whatever it is.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(signal.reason);
        return;
      }
      const now = this.#clock.now();
      if (!this.#hasRoomFor(priority, now)) {
        reject(new QueueFullError(this.key, this.options.maxQueueSize));
        return;
      }
      const call: Call = {
        fn,
        signal,
        priority,
        timeoutMs,
        controller: undefined,
        timer: undefined,
        resolve: resolve as (value: unknown) => void,
        reject,
        queuedAt: now,
        startedAt: 0,
        settled: false,
        entry: undefined,
      };
      call.entry = this.#queue.push(call, priority);
      this.#waiting.add(call);
      this.#attachSignal(call);
      this.#busy = true;
      this.#emit('queued', { key: this.key, priority, queued: this.#queue.size });
      this.#pump();
    });
  }

  /**
   * Make room for a new call of `priority`, dropping one queued call if the
   * overflow policy allows. Returns false when the new call must be rejected.
   */
  #hasRoomFor(priority: number, now: number): boolean {
    const { maxQueueSize, overflow } = this.options;
    if (this.#queue.size < maxQueueSize) return true;
    // An empty queue that can start the call at once never needs room.
    if (this.#queue.size === 0) return this.#canStart(now);
    const lowest = this.#queue.lowestPriority();
    if (overflow === 'reject' || lowest === undefined || priority < lowest) return false;
    const dropped = this.#queue.dropOldestLowest();
    if (dropped !== undefined) {
      this.#removeQueued(dropped.value, new DroppedError(this.key), 'dropped', now);
    }
    return true;
  }

  #canStart(now: number): boolean {
    return (
      this.#pauseEnd() <= now &&
      this.#inFlight < this.options.maxConcurrent &&
      this.#window.nextAllowedAt(now) <= now
    );
  }

  /** Reject a call that has not started and emit its `done`. */
  #removeQueued(call: Call, reason: unknown, result: CallResult, now: number): void {
    if (call.entry !== undefined) this.#queue.remove(call.entry);
    call.entry = undefined;
    this.#waiting.delete(call);
    this.#detachSignal(call);
    this.#settle(call, result, reason);
    this.#emit('done', { key: this.key, result, waitMs: now - call.queuedAt, runMs: null });
  }

  #start(call: Call, now: number): void {
    call.entry = undefined;
    this.#waiting.delete(call);
    // The call stays attached to its signal: an abort now reaches its controller.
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
    const signal = this.#runSignal(call);
    // Defer fn to a microtask so it never runs inside run(), and so a
    // synchronous throw becomes a rejection.
    Promise.resolve()
      .then(() => call.fn({ signal }))
      .then(
        (value: unknown) => {
          this.#finish(call, 'fulfilled', value);
        },
        (error: unknown) => {
          this.#finish(call, 'rejected', error);
        },
      );
  }

  /**
   * The signal `fn` receives. Each running call gets its own controller,
   * aborted when the caller's signal aborts (its reason is forwarded), when
   * `timeoutMs` runs out (TimeoutError), or by `dispose({ abortRunning })`
   * (DisposedError).
   */
  #runSignal(call: Call): AbortSignal {
    const controller = new AbortController();
    call.controller = controller;
    const { timeoutMs } = call;
    if (timeoutMs !== undefined) {
      // Unref'd: while fn waits on real I/O, that I/O keeps the process alive.
      const handle = this.#clock.setTimer(
        () => {
          controller.abort(new TimeoutError(this.key, timeoutMs));
        },
        timeoutMs,
        { ref: false },
      );
      call.timer = { handle };
    }
    return controller.signal;
  }

  /** Remove the timer and signal listener a running call holds. */
  #releaseRunSignal(call: Call): void {
    if (call.timer !== undefined) this.#clock.clearTimer(call.timer.handle);
    call.timer = undefined;
    call.controller = undefined;
    this.#detachSignal(call);
  }

  #finish(call: Call, result: 'fulfilled' | 'rejected', value: unknown): void {
    this.#releaseRunSignal(call);
    const now = this.#clock.now();
    // Detect before settling, so a retry the caller makes at once finds the key paused.
    this.#detect(result === 'fulfilled' ? { ok: true, value } : { ok: false, error: value }, now);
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
    this.#checkDisposed();
    this.#pump();
  }

  /** Run the detector on a settled call and apply any Retry-After or quota pause. */
  #detect(outcome: Outcome, now: number): void {
    const { detector } = this.options;
    if (detector === undefined) return;
    this.#detectRateLimit(detector, outcome, now);
    this.#detectQuota(detector, outcome, now);
  }

  #detectRateLimit(detector: Detector, outcome: Outcome, now: number): void {
    const { pauseOnRetryAfter, maxRetryAfterMs, fallbackPauseMs } = this.options;
    // Only a literal `true` counts; JS detectors may return anything.
    let hit: unknown = false;
    try {
      hit = detector.isRemoteRateLimit(outcome);
    } catch (error) {
      this.#emit('error', { key: this.key, error, source: 'detector' });
    }
    if (hit !== true) return;
    let retryAfterMs: number | null = null;
    if (detector.retryAfter !== undefined) {
      try {
        retryAfterMs = resolveRetryAfterMs(detector.retryAfter(outcome), this.#clock.wallNow());
      } catch (error) {
        this.#emit('error', { key: this.key, error, source: 'detector' });
      }
    }
    let pausedUntil: number | null = null;
    // A missing or invalid Retry-After falls back to fallbackPauseMs (if set);
    // a valid 0 or past date still means "no pause".
    const requestedMs = retryAfterMs ?? fallbackPauseMs ?? 0;
    const pauseMs = Math.min(requestedMs, maxRetryAfterMs);
    if (pauseOnRetryAfter && pauseMs > 0 && !this.#disposed) {
      this.#blockedUntil = Math.max(this.#blockedUntil, now + pauseMs);
      pausedUntil = this.#toWall(this.#pauseEnd());
    }
    this.#emit('remoteRateLimited', { key: this.key, retryAfterMs, pausedUntil });
    this.#updatePauseState(now);
  }

  /** Pause until the quota resets when the response shows none left. */
  #detectQuota(detector: Detector, outcome: Outcome, now: number): void {
    if (!this.options.pauseOnQuotaExhausted || this.#disposed) return;
    let ms: unknown = null;
    try {
      ms = detector.quotaExhaustedFor?.(outcome, this.#clock.wallNow());
    } catch (error) {
      this.#emit('error', { key: this.key, error, source: 'detector' });
    }
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return;
    const until = now + Math.min(ms, this.options.maxRetryAfterMs);
    this.#quotaUntil = Math.max(this.#quotaUntil, until);
    this.#updatePauseState(now);
  }

  #settle(call: Call, result: CallResult, value: unknown): void {
    if (call.settled) return;
    call.settled = true;
    if (result === 'fulfilled') call.resolve(value);
    else call.reject(value);
  }

  /** Snapshot of this key's state. */
  stats(): PacerStats {
    const now = this.#clock.now();
    const end = this.#pauseEnd();
    const paused = end > now;
    const oldestQueued = this.#waiting.values().next();
    const oldestRunning = this.#running.values().next();
    return {
      key: this.key,
      queued: this.#queue.size,
      inFlight: this.#inFlight,
      startsInWindow: this.#window.startsInWindow(now),
      paused,
      pauseReason: paused ? this.#pauseReason() : null,
      pausedUntil: paused ? this.#toWall(end) : null,
      oldestWaitMs: oldestQueued.done === true ? 0 : now - oldestQueued.value.queuedAt,
      longestRunningMs: oldestRunning.done === true ? 0 : now - oldestRunning.value.startedAt,
    };
  }

  // --------------------------------------------------------------- aborts

  #attachSignal(call: Call): void {
    const { signal } = call;
    if (signal === undefined) return;
    let record = this.#signals.get(signal);
    if (record === undefined) {
      const onAbort = (): void => {
        this.#onAbort(signal);
      };
      record = { calls: new Set(), onAbort };
      this.#signals.set(signal, record);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    record.calls.add(call);
  }

  #detachSignal(call: Call): void {
    const { signal } = call;
    if (signal === undefined) return;
    const record = this.#signals.get(signal);
    if (record === undefined) return;
    record.calls.delete(call);
    if (record.calls.size === 0) {
      this.#signals.delete(signal);
      signal.removeEventListener('abort', record.onAbort);
    }
  }

  #onAbort(signal: AbortSignal): void {
    const record = this.#signals.get(signal);
    if (record === undefined) return;
    this.#signals.delete(signal);
    const now = this.#clock.now();
    for (const call of [...record.calls]) {
      // A running call has a controller: forward the abort to fn's signal.
      if (call.controller !== undefined) call.controller.abort(signal.reason);
      else this.#removeQueued(call, signal.reason, 'aborted', now);
    }
    this.#pump();
  }

  // --------------------------------------------------------------- pauses

  /** Manual pause: start nothing for `forMs`. Extends an active pause to the later end. */
  pause(forMs: number): void {
    if (this.#disposed) return;
    this.#manualUntil = Math.max(this.#manualUntil, this.#clock.now() + forMs);
    this.#pump();
  }

  /** End the manual pause. */
  resume(): void {
    if (this.#disposed) return;
    this.#manualUntil = 0;
    this.#pump();
  }

  /** End the Retry-After and quota pauses. */
  clearPause(): void {
    if (this.#disposed) return;
    this.#blockedUntil = 0;
    this.#quotaUntil = 0;
    this.#pump();
  }

  /** Retry-After pause until `until` (monotonic). Extends to the later end. Does not pump. */
  blockUntil(until: number): void {
    if (this.#disposed) return;
    this.#blockedUntil = Math.max(this.#blockedUntil, until);
    this.#updatePauseState(this.#clock.now());
  }

  #pauseEnd(): number {
    return Math.max(this.#manualUntil, this.#blockedUntil, this.#quotaUntil);
  }

  /** The source with the latest end; ties go to manual, then retry-after. */
  #pauseReason(): PauseReason {
    const end = this.#pauseEnd();
    if (this.#manualUntil === end) return 'manual';
    return this.#blockedUntil === end ? 'retry-after' : 'quota';
  }

  /** Convert a monotonic time to wall-clock epoch milliseconds. */
  #toWall(t: number): number {
    return t - this.#clock.now() + this.#clock.wallNow();
  }

  /** Emit `paused` when a pause starts or its end moves later, `resumed` when it ends. */
  #updatePauseState(now: number): void {
    const end = this.#pauseEnd();
    const reported = this.#reportedPause;
    if (end > now) {
      if (!reported.paused || end > reported.until) {
        this.#reportedPause = { paused: true, until: end };
        this.#emit('paused', {
          key: this.key,
          reason: this.#pauseReason(),
          until: this.#toWall(end),
        });
      } else {
        reported.until = end;
      }
    } else if (reported.paused) {
      this.#reportedPause = { paused: false, until: 0 };
      this.#emit('resumed', { key: this.key });
    }
  }

  // ------------------------------------------------------ queue lifecycle

  /** Reject every queued call with ClearedError. */
  clearQueue(): void {
    const now = this.#clock.now();
    for (const entry of this.#queue.clear()) {
      this.#removeQueued(entry.value, new ClearedError(this.key), 'cleared', now);
    }
    this.#pump();
  }

  /** Resolves when nothing is queued or running. */
  onIdle(): Promise<void> {
    if (this.#queue.size === 0 && this.#inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  /** Abort the signal of every running call with DisposedError. */
  abortRunning(): void {
    for (const call of [...this.#running]) call.controller?.abort(new DisposedError());
  }

  /**
   * Reject queued calls, stop timers, and resolve once running calls settle.
   * With `abortRunning`, also abort running calls' signals, even when a
   * dispose is already in progress. Returns the same promise every time.
   */
  dispose(abortRunning = false): Promise<void> {
    if (abortRunning) this.abortRunning();
    if (this.#disposePromise !== undefined) return this.#disposePromise;
    this.#disposed = true;
    this.#clearTimer();
    const now = this.#clock.now();
    for (const entry of this.#queue.clear()) {
      this.#removeQueued(entry.value, new DisposedError(), 'disposed', now);
    }
    this.#disposePromise = new Promise((resolve) => {
      this.#resolveDispose = resolve;
    });
    this.#checkDisposed();
    this.#checkIdle();
    return this.#disposePromise;
  }

  #checkDisposed(): void {
    if (this.#disposed && this.#inFlight === 0 && this.#resolveDispose !== undefined) {
      this.#resolveDispose();
      this.#resolveDispose = undefined;
    }
  }

  #checkIdle(): void {
    if (!this.#busy || this.#queue.size > 0 || this.#inFlight > 0) return;
    this.#busy = false;
    this.#emit('idle', { key: this.key });
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // ----------------------------------------------------------- scheduling

  /** Start every call the limits allow, then arm the timer for the next useful time. */
  #pump(): void {
    if (this.#disposed) {
      this.#checkIdle();
      return;
    }
    if (this.#pumping) {
      this.#pumpAgain = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#pumpAgain = false;
        const now = this.#clock.now();
        this.#updatePauseState(now); // `resumed` comes before the starts it allows
        for (let next = this.#queue.peek(); next !== undefined; next = this.#queue.peek()) {
          if (this.#pauseEnd() > now) break; // paused
          if (this.#inFlight >= this.options.maxConcurrent) break; // a settle pumps again
          if (this.#window.nextAllowedAt(now) > now) break; // window full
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

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      this.#clock.clearTimer(this.#timer.handle);
      this.#timer = undefined;
    }
  }

  /**
   * One timer per lane. Ref'd (keeps the process alive) only while calls are
   * queued and waiting for a known time; unref'd for pause ends and eviction.
   */
  #reschedule(now: number): void {
    this.#clearTimer();
    if (this.#disposed) return;
    const pauseEnd = this.#pauseEnd();
    let at = Infinity;
    let ref = false;
    if (this.#queue.size > 0) {
      if (pauseEnd > now) {
        at = Math.max(pauseEnd, this.#window.nextAllowedAt(now));
        ref = true;
      } else if (this.#inFlight < this.options.maxConcurrent) {
        // Blocked only by maxConcurrent: a settle will pump, no timer needed.
        at = this.#window.nextAllowedAt(now);
        ref = true;
      }
    } else if (pauseEnd > now) {
      // Wake at the pause end so `resumed` is emitted, without keeping the process alive.
      at = pauseEnd;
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
      this.#pauseEnd(),
    );
  }

  #isEvictable(now: number): boolean {
    return (
      this.#evictable &&
      !this.#disposed &&
      this.#queue.size === 0 &&
      this.#inFlight === 0 &&
      this.#evictAt() <= now
    );
  }

  #onTimer(): void {
    this.#timer = undefined;
    const now = this.#clock.now();
    // Report a pause that just ended before the lane can be evicted.
    this.#updatePauseState(now);
    if (this.#isEvictable(now)) {
      this.#onEvictable(this);
      return;
    }
    this.#pump();
  }
}
