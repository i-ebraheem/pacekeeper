import type { Detector, Outcome } from './detect.js';

export type { Detector, Outcome };

/**
 * The function a caller wants paced. `signal` is aborted when the caller's
 * signal aborts, when `timeoutMs` runs out, or by `dispose({ abortRunning })`.
 * It is always set; the type keeps `undefined` for compatibility.
 */
export type RunFn<T> = (ctx: { signal: AbortSignal | undefined }) => T | PromiseLike<T>;

/** Limits and behaviour for one key. */
export interface KeyOptions {
  /** Starts allowed per window. Integer from 1 to 1 000 000. */
  limit: number;
  /** Window length in milliseconds. Finite, greater than 0. */
  intervalMs: number;
  /** Calls allowed to run at once. Integer >= 1 or `Infinity` (default). */
  maxConcurrent?: number | undefined;
  /** Calls allowed to wait. Integer >= 0 or `Infinity` (default). */
  maxQueueSize?: number | undefined;
  /** What to do when the queue is full. Default `'reject'`. */
  overflow?: 'reject' | 'drop-oldest' | undefined;
  /** Pause the key when the detector reports a `Retry-After`. Requires `detector`. Default false. */
  pauseOnRetryAfter?: boolean | undefined;
  /** Upper bound for one `Retry-After` pause, in milliseconds. Default 60 000. */
  maxRetryAfterMs?: number | undefined;
  /**
   * Pause, in milliseconds, when a detected rate limit has no valid
   * `Retry-After`. Requires `pauseOnRetryAfter`. Default: no pause.
   */
  fallbackPauseMs?: number | undefined;
  /**
   * Pause the key when a response shows that no requests are left in the
   * server's quota, until the quota resets (capped by `maxRetryAfterMs`).
   * Requires a detector with `quotaExhaustedFor`. Default false.
   */
  pauseOnQuotaExhausted?: boolean | undefined;
  /** Recognizes the remote service's rate-limit responses. Default: none. */
  detector?: Detector | undefined;
}

export interface PacerOptions extends KeyOptions {
  /** Per-key overrides. Called once each time a key's state is created. */
  keys?: ((key: string) => Partial<KeyOptions> | undefined) | undefined;
  /** Remove a key's state after this long unused, in milliseconds. Default 60 000. */
  evictIdleAfterMs?: number | undefined;
}

export interface RunOptions {
  /** Aborting removes the call if it is still queued, and is passed to `fn`. */
  signal?: AbortSignal | undefined;
  /** Safe integer. Higher starts first; default 0. */
  priority?: number | undefined;
  /**
   * Abort the signal passed to `fn` this many milliseconds after the call
   * starts, with a `TimeoutError` as the reason. `fn` decides what to do;
   * the call's result is never changed. Finite, greater than 0. Default: none.
   */
  timeoutMs?: number | undefined;
}

/**
 * Options for `wrap()`: like `RunOptions` without `timeoutMs`, because a
 * wrapped function never receives the signal a timeout would abort.
 */
export type WrapOptions = Omit<RunOptions, 'timeoutMs'>;

export interface DisposeOptions {
  /**
   * Also abort the signal of every running call, with a `DisposedError` as
   * the reason. `fn` decides what to do; `dispose()` still waits for running
   * calls to settle. Default false.
   */
  abortRunning?: boolean | undefined;
}

/** A function whose every call goes through `run()`. */
export type WrappedFn<A extends unknown[], T> = (...args: A) => Promise<T>;

export interface PacerStats {
  key: string;
  queued: number;
  inFlight: number;
  startsInWindow: number;
  /** A manual, `Retry-After` or quota pause is active. */
  paused: boolean;
  /** The pause source with the latest end. */
  pauseReason: PauseReason | null;
  /** Wall-clock epoch milliseconds at which the pause ends. */
  pausedUntil: number | null;
  /** How long the oldest queued call has waited; 0 when nothing is queued. */
  oldestWaitMs: number;
  /** How long the longest running call has run; 0 when nothing is running. */
  longestRunningMs: number;
}

/**
 * Why a key is paused: `pause()`, a `Retry-After` (or `fallbackPauseMs`)
 * pause, or an exhausted quota.
 */
export type PauseReason = 'manual' | 'retry-after' | 'quota';

export type CallResult = 'fulfilled' | 'rejected' | 'aborted' | 'dropped' | 'cleared' | 'disposed';

export interface PacerEvents {
  queued: { key: string; priority: number; queued: number };
  started: { key: string; waitMs: number; inFlight: number };
  done: { key: string; result: CallResult; waitMs: number; runMs: number | null };
  remoteRateLimited: { key: string; retryAfterMs: number | null; pausedUntil: number | null };
  paused: { key: string; reason: PauseReason; until: number };
  resumed: { key: string };
  idle: { key: string };
  error: { key: string; error: unknown; source: 'detector' | 'listener' };
}

/** Handle for one key. It looks up the key's state on every call. */
export interface KeyHandle {
  readonly key: string;
  run<T>(fn: RunFn<T>, options?: RunOptions): Promise<T>;
  /**
   * Return a function that runs `fn(...args)` through `run()` on this key
   * each time it is called. Throws TypeError or RangeError for bad arguments.
   */
  wrap<A extends unknown[], T>(
    fn: (...args: A) => T | PromiseLike<T>,
    options?: WrapOptions,
  ): WrappedFn<A, T>;
  /** Zeros if the key has no state; never creates it. */
  stats(): PacerStats;
  /** Resolves at once if the key has no state. */
  onIdle(): Promise<void>;
  /** Start no calls for `forMs` milliseconds. Extends an active pause to the later end. */
  pause(options: { forMs: number }): void;
  /** End the manual pause. */
  resume(): void;
  /** End the `Retry-After` and quota pauses. */
  clearPause(): void;
  /** Reject every queued call with `ClearedError`. */
  clearQueue(): void;
}
