import { systemClock, type Clock } from './clock.js';
import { Emitter, type Listener } from './emitter.js';
import { DisposedError } from './errors.js';
import { Lane } from './lane.js';
import {
  resolveKeyOptions,
  resolvePacerOptions,
  validateDisposeOptions,
  validateForMs,
  validateRunArgs,
  type ResolvedPacerOptions,
} from './options.js';
import type {
  DisposeOptions,
  KeyHandle,
  PacerEvents,
  PacerOptions,
  PacerStats,
  RunFn,
  RunOptions,
  WrapOptions,
  WrappedFn,
} from './types.js';

/** Key used by `pacer.run()`. */
const DEFAULT_KEY = '';

function emptyStats(key: string): PacerStats {
  return {
    key,
    queued: 0,
    inFlight: 0,
    startsInWindow: 0,
    paused: false,
    pauseReason: null,
    pausedUntil: null,
    oldestWaitMs: 0,
    longestRunningMs: 0,
  };
}

// Set by createPacer() for the duration of one constructor call. Internal.
let injectedClock: Clock | undefined;

/**
 * Paces outgoing calls per key: at most `limit` starts in any `intervalMs`
 * window and at most `maxConcurrent` running calls.
 */
export class Pacer {
  #clock: Clock;
  #options: ResolvedPacerOptions;
  #lanes = new Map<string, Lane>();
  #emitter: Emitter<PacerEvents>;
  #idleWaiters: (() => void)[] = [];
  #disposePromise: Promise<void> | undefined;

  declare readonly [Symbol.asyncDispose]: () => Promise<void>;

  constructor(options: PacerOptions) {
    this.#options = resolvePacerOptions(options);
    this.#clock = injectedClock ?? systemClock;
    this.#emitter = new Emitter<PacerEvents>((error, event, payload) => {
      if (event === 'error') return; // an error listener's own error is dropped
      const { key } = payload as { key: string };
      this.#emitter.emit('error', { key, error, source: 'listener' });
    });
    // Only define the disposer where the runtime has the symbol, so no
    // property named "undefined" is ever created.
    if (typeof Symbol.asyncDispose === 'symbol') {
      Object.defineProperty(this, Symbol.asyncDispose, {
        value: () => this.dispose(),
        configurable: true,
        writable: true,
      });
    }
  }

  /** Run `fn` on the default key `''`. Never throws; always returns a promise. */
  run<T>(fn: RunFn<T>, options?: RunOptions): Promise<T> {
    return this.#run(DEFAULT_KEY, fn, options);
  }

  /**
   * Return a function that runs `fn(...args)` through `run()` on the default
   * key each time it is called. Throws TypeError or RangeError for bad
   * arguments; calls after dispose() reject with DisposedError.
   */
  wrap<A extends unknown[], T>(
    fn: (...args: A) => T | PromiseLike<T>,
    options?: WrapOptions,
  ): WrappedFn<A, T> {
    return this.#wrap(DEFAULT_KEY, fn, options);
  }

  /** A handle for `key`. Throws TypeError for a non-string, DisposedError after dispose(). */
  key(key: string): KeyHandle {
    if (typeof key !== 'string') {
      throw new TypeError(`key() expects a string, received ${typeof key}`);
    }
    if (this.#disposePromise !== undefined) throw new DisposedError();
    return {
      key,
      run: <T>(fn: RunFn<T>, options?: RunOptions): Promise<T> => this.#run(key, fn, options),
      wrap: <A extends unknown[], T>(
        fn: (...args: A) => T | PromiseLike<T>,
        options?: WrapOptions,
      ): WrappedFn<A, T> => this.#wrap(key, fn, options),
      stats: () => this.#lanes.get(key)?.stats() ?? emptyStats(key),
      onIdle: () => this.#disposePromise ?? this.#lanes.get(key)?.onIdle() ?? Promise.resolve(),
      pause: (options: { forMs: number }) => {
        if (this.#disposePromise !== undefined) return;
        const forMs = validateForMs(options, key);
        this.#laneFor(key).pause(forMs);
      },
      resume: () => {
        this.#lanes.get(key)?.resume();
      },
      clearPause: () => {
        this.#lanes.get(key)?.clearPause();
      },
      clearQueue: () => {
        this.#lanes.get(key)?.clearQueue();
      },
    };
  }

  /** Subscribe to an event. Returns an unsubscribe function. */
  on<E extends keyof PacerEvents>(event: E, listener: Listener<PacerEvents[E]>): () => void {
    return this.#emitter.on(event, listener);
  }

  off<E extends keyof PacerEvents>(event: E, listener: Listener<PacerEvents[E]>): void {
    this.#emitter.off(event, listener);
  }

  /** One entry per key that currently has state. */
  stats(): PacerStats[] {
    if (this.#disposePromise !== undefined) return [];
    return [...this.#lanes.values()].map((lane) => lane.stats());
  }

  /** Reject queued calls on every key with ClearedError. */
  clearQueue(): void {
    for (const lane of [...this.#lanes.values()]) lane.clearQueue();
  }

  /** Resolves when no key has queued or running calls. */
  onIdle(): Promise<void> {
    if (this.#disposePromise !== undefined) return this.#disposePromise;
    if (this.#allIdle()) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  /**
   * Reject every queued call with DisposedError, let running calls finish,
   * and resolve once they settle. With `abortRunning`, also abort running
   * calls' signals (this works on a dispose already in progress too).
   * Returns the same promise on every call. Throws TypeError for bad options.
   */
  dispose(options?: DisposeOptions): Promise<void> {
    const abortRunning = validateDisposeOptions(options);
    if (this.#disposePromise !== undefined) {
      if (abortRunning) for (const lane of this.#lanes.values()) lane.abortRunning();
      return this.#disposePromise;
    }
    // Close the pacer and every lane before the first event: a listener that
    // calls back must not start anything, on any key.
    let finish: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#disposePromise = promise;
    const lanes = [...this.#lanes.values()];
    for (const lane of lanes) lane.close();
    void Promise.all(lanes.map((lane) => lane.dispose(abortRunning))).then(() => {
      this.#lanes.clear();
      this.#resolveIdleWaiters();
      finish();
    });
    return promise;
  }

  #run<T>(key: string, fn: RunFn<T>, options: RunOptions | undefined): Promise<T> {
    let args: ReturnType<typeof validateRunArgs>;
    let lane: Lane;
    try {
      args = validateRunArgs(fn, options, key);
      if (this.#disposePromise !== undefined) throw new DisposedError();
      lane = this.#laneFor(key);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    return lane.run(fn, args.signal, args.priority, args.timeoutMs);
  }

  #wrap<A extends unknown[], T>(
    key: string,
    fn: (...args: A) => T | PromiseLike<T>,
    options: WrapOptions | undefined,
  ): WrappedFn<A, T> {
    validateRunArgs(fn, options, key, 'wrap');
    return (...args: A) => this.#run(key, () => fn(...args), options);
  }

  /** The lane for `key`, created (and its options resolved) on first use. */
  #laneFor(key: string): Lane {
    const existing = this.#lanes.get(key);
    if (existing !== undefined) return existing;
    const { base, keys, evictIdleAfterMs } = this.#options;
    const override = keys === undefined ? undefined : keys(key);
    const lane = new Lane({
      key,
      options: resolveKeyOptions(base, override, key),
      clock: this.#clock,
      emit: (event, payload) => {
        this.#emitter.emit(event, payload);
        if (event === 'idle') this.#checkIdle();
      },
      onEvictable: (evicted) => {
        if (this.#lanes.get(evicted.key) === evicted) this.#lanes.delete(evicted.key);
      },
      evictIdleAfterMs,
      evictable: key !== DEFAULT_KEY,
    });
    this.#lanes.set(key, lane);
    return lane;
  }

  #allIdle(): boolean {
    for (const lane of this.#lanes.values()) {
      if (lane.queued > 0 || lane.inFlight > 0) return false;
    }
    return true;
  }

  #checkIdle(): void {
    if (this.#idleWaiters.length > 0 && this.#allIdle()) this.#resolveIdleWaiters();
  }

  #resolveIdleWaiters(): void {
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

/** Internal: build a pacer on a given clock (used by tests). Not exported from the package. */
export function createPacer(options: PacerOptions, clock: Clock): Pacer {
  injectedClock = clock;
  try {
    return new Pacer(options);
  } finally {
    injectedClock = undefined;
  }
}
