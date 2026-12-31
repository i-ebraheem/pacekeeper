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
  /** Aborts the signal `fn` receives; set from the start of the call to its end. */
  controller: AbortController | undefined;
  /** The `timeoutMs` timer of a running call. */
  timer: { handle: TimerHandle } | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  queuedAt: number;
  startedAt: number;
  /** Its place in the queue; undefined once it has left. */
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
  /** Running calls in start order. */
  #running = new Set<Call>();
  #lastActivity: number;
  #busy = false;
  /** Withdrawn calls whose `done` has not been emitted yet; `idle` waits for them. */
  #unreported = 0;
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

  #timer: { handle: TimerHandle; at: number; ref: boolean } | undefined;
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
    return this.#running.size;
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
      const now = this.#clock.now();
      const refusal = this.#refuse(signal, priority, now);
      if (refusal !== undefined) {
        // Aborts reject with the signal's reason unchanged, whatever it is.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(refusal.reason);
        this.#checkIdle(); // it may have dropped the last call before it was refused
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
   * Why a new call cannot be accepted, or undefined when it can. Drops one
   * queued call to make room, if the overflow policy allows.
   */
  #refuse(
    signal: AbortSignal | undefined,
    priority: number,
    now: number,
  ): { reason: unknown } | undefined {
    for (let dropped = false; ; dropped = true) {
      if (this.#disposed) return { reason: new DisposedError() };
      if (signal?.aborted === true) return { reason: signal.reason };
      if (this.#hasRoom(now)) return undefined;
      const oldest = dropped ? undefined : this.#dropFor(priority);
      if (oldest === undefined) {
        return { reason: new QueueFullError(this.key, this.options.maxQueueSize) };
      }
      this.#withdraw([oldest], () => new DroppedError(this.key));
      this.#reportWithdrawn([oldest], 'dropped');
      // A listener of that `done` may have disposed the lane, aborted the
      // signal or taken the room, so check everything once more.
    }
  }

  /** Whether one more call may wait. With `maxQueueSize: 0`, only one that starts at once. */
  #hasRoom(now: number): boolean {
    const { size } = this.#queue;
    return size < this.options.maxQueueSize || (size === 0 && this.#canStart(now));
  }

  /** Take out the call that makes room for one of `priority`, if the policy allows. */
  #dropFor(priority: number): Call | undefined {
    const lowest = this.#queue.lowestPriority();
    if (this.options.overflow === 'reject' || lowest === undefined || priority < lowest) {
      return undefined;
    }
    return this.#queue.dropOldestLowest()?.value;
  }

  /** The three rules for a start: no pause, a free place, and room in the window. */
  #canStart(now: number): boolean {
    return (
      this.#pauseEnd() <= now &&
      this.#running.size < this.options.maxConcurrent &&
      this.#window.nextAllowedAt(now) <= now
    );
  }

  /** Take calls that have not started out of the lane and reject them. Emits nothing. */
  #withdraw(calls: readonly Call[], reason: () => unknown): void {
    for (const call of calls) {
      if (call.entry !== undefined) this.#queue.remove(call.entry);
      call.entry = undefined;
      this.#waiting.delete(call);
      this.#detachSignal(call);
      call.reject(reason());
    }
    this.#unreported += calls.length;
  }

  /**
   * Emit `done` for withdrawn calls. Kept apart from `#withdraw`, so that every
   * call has left the lane before the first listener can call back into it.
   */
  #reportWithdrawn(calls: readonly Call[], result: CallResult): void {
    const now = this.#clock.now();
    for (const { queuedAt } of calls) {
      this.#unreported--;
      this.#emit('done', { key: this.key, result, waitMs: now - queuedAt, runMs: null });
    }
  }

  /** Let a call go: it holds a slot and counts as running from here on. */
  #start(call: Call, now: number): void {
    // The call stays attached to its signal: an abort now reaches this controller.
    const controller = new AbortController();
    call.controller = controller;
    call.entry = undefined;
    call.startedAt = now;
    this.#waiting.delete(call);
    this.#running.add(call);
    this.#window.reserve();
    this.#lastActivity = now;
    this.#emit('started', {
      key: this.key,
      waitMs: now - call.queuedAt,
      inFlight: this.#running.size,
    });
    // Defer fn to a microtask so it never runs inside run(), and so a
    // synchronous throw becomes a rejection.
    Promise.resolve()
      .then(() => this.#begin(call, controller))
      .then(
        (value: unknown) => {
          this.#finish(call, { ok: true, value });
        },
        (error: unknown) => {
          this.#finish(call, { ok: false, error });
        },
      );
  }

  /**
   * Run `fn`. The window counts the start from this moment, not from `#start`:
   * the caller may have blocked the event loop in between.
   *
   * `fn` receives the signal of the call's own controller, aborted when the
   * caller's signal aborts (its reason is forwarded), when `timeoutMs` runs out
   * (TimeoutError), or by `dispose({ abortRunning })` (DisposedError).
   */
  #begin(call: Call, controller: AbortController): unknown {
    const now = this.#clock.now();
    this.#window.commit(now);
    // Queued calls may be waiting for this time to be known.
    if (this.#queue.size > 0) this.#reschedule(now);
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
    return call.fn({ signal: controller.signal });
  }

  #finish(call: Call, outcome: Outcome): void {
    if (call.timer !== undefined) this.#clock.clearTimer(call.timer.handle);
    call.timer = undefined;
    call.controller = undefined;
    this.#detachSignal(call);
    const now = this.#clock.now();
    // Detect before settling, so a retry the caller makes at once finds the key paused.
    this.#detect(outcome, now);
    if (outcome.ok) call.resolve(outcome.value);
    else call.reject(outcome.error);
    this.#running.delete(call);
    this.#lastActivity = now;
    this.#emit('done', {
      key: this.key,
      result: outcome.ok ? 'fulfilled' : 'rejected',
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
      inFlight: this.#running.size,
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
    const queued = [...record.calls].filter((call) => call.entry !== undefined);
    this.#withdraw(queued, () => signal.reason as unknown);
    // A running call has a controller: forward the abort to fn's signal.
    for (const call of record.calls) call.controller?.abort(signal.reason);
    this.#reportWithdrawn(queued, 'aborted');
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
    if (this.#disposed) return;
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
    const queued = this.#queue.clear().map((entry) => entry.value);
    this.#withdraw(queued, () => new ClearedError(this.key));
    this.#reportWithdrawn(queued, 'cleared');
    this.#pump();
  }

  /** Resolves when nothing is queued or running. */
  onIdle(): Promise<void> {
    if (this.#queue.size === 0 && this.#running.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  /** Abort the signal of every running call with DisposedError. */
  abortRunning(): void {
    for (const call of [...this.#running]) call.controller?.abort(new DisposedError());
  }

  /**
   * Start nothing from now on and stop the timer. Emits nothing, so the pacer
   * can close every lane before the first event of `dispose()`.
   */
  close(): void {
    this.#disposed = true;
    this.#clearTimer();
  }

  /**
   * Reject queued calls, stop timers, and resolve once running calls settle.
   * With `abortRunning`, also abort running calls' signals, even when a
   * dispose is already in progress. Returns the same promise every time.
   */
  dispose(abortRunning = false): Promise<void> {
    if (this.#disposePromise !== undefined) {
      if (abortRunning) this.abortRunning();
      return this.#disposePromise;
    }
    // Change everything before the first event: a listener may call dispose() again.
    this.close();
    const promise = new Promise<void>((resolve) => {
      this.#resolveDispose = resolve;
    });
    this.#disposePromise = promise;
    const queued = this.#queue.clear().map((entry) => entry.value);
    this.#withdraw(queued, () => new DisposedError());
    if (abortRunning) this.abortRunning();
    this.#reportWithdrawn(queued, 'disposed');
    this.#checkDisposed();
    this.#checkIdle();
    return promise;
  }

  #checkDisposed(): void {
    if (this.#running.size === 0) this.#resolveDispose?.();
  }

  #checkIdle(): void {
    if (!this.#busy || this.#unreported > 0) return;
    if (this.#queue.size > 0 || this.#running.size > 0) return;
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
    // A listener that calls back into the lane sets #pumpAgain. Then begin again
    // at once: it may have paused or resumed the key, and that must be reported
    // before anything else starts.
    const calledBack = (): boolean => this.#pumpAgain;
    try {
      do {
        this.#pumpAgain = false;
        const now = this.#clock.now();
        this.#updatePauseState(now); // `resumed` comes before the starts it allows
        while (!calledBack() && this.#canStart(now)) {
          const next = this.#queue.shift();
          if (next === undefined) break;
          this.#start(next.value, now);
        }
        if (calledBack()) continue;
        this.#checkIdle();
        this.#reschedule(now);
      } while (calledBack());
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
    const ref = this.#queue.size > 0;
    const at = this.#nextWake(now);
    // Often nothing changed, for example when a call joins a queue that already waits.
    if (this.#timer?.at === at && this.#timer.ref === ref) return;
    this.#clearTimer();
    if (at === Infinity) return;
    const timer = {
      at,
      ref,
      handle: this.#clock.setTimer(
        () => {
          if (this.#timer === timer) this.#onTimer();
        },
        at - this.#clock.now(), // not `now`: listeners may have taken time since
        { ref },
      ),
    };
    this.#timer = timer;
  }

  /** When the lane has to look again by itself, or `Infinity` if something else will wake it. */
  #nextWake(now: number): number {
    if (this.#disposed) return Infinity;
    const pauseEnd = this.#pauseEnd();
    if (pauseEnd > now) return pauseEnd; // also with an empty queue, to emit `resumed`
    if (this.#queue.size > 0) {
      // Blocked only by maxConcurrent: a settling call pumps, no timer needed.
      if (this.#running.size >= this.options.maxConcurrent) return Infinity;
      return this.#window.nextAllowedAt(now);
    }
    return this.#running.size === 0 && this.#evictable ? this.#evictAt() : Infinity;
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
      this.#running.size === 0 &&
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
