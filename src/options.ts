import type { Detector } from './detect.js';
import type { KeyOptions, PacerOptions, RunOptions } from './types.js';

export interface ResolvedKeyOptions {
  limit: number;
  intervalMs: number;
  maxConcurrent: number;
  maxQueueSize: number;
  overflow: 'reject' | 'drop-oldest';
  pauseOnRetryAfter: boolean;
  maxRetryAfterMs: number;
  fallbackPauseMs: number | undefined;
  pauseOnQuotaExhausted: boolean;
  detector: Detector | undefined;
}

export const MAX_LIMIT = 1_000_000;
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
export const DEFAULT_EVICT_IDLE_AFTER_MS = 60_000;

const KEY_FIELDS = [
  'limit',
  'intervalMs',
  'maxConcurrent',
  'maxQueueSize',
  'overflow',
  'pauseOnRetryAfter',
  'maxRetryAfterMs',
  'fallbackPauseMs',
  'pauseOnQuotaExhausted',
  'detector',
] as const satisfies readonly (keyof KeyOptions)[];

const PACER_FIELDS = [
  ...KEY_FIELDS,
  'keys',
  'evictIdleAfterMs',
] as const satisfies readonly (keyof PacerOptions)[];

const RUN_FIELDS = [
  'signal',
  'priority',
  'timeoutMs',
] as const satisfies readonly (keyof RunOptions)[];

function show(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** The first own enumerable key of `value` that is not in `known`. */
function findUnknown(value: object, known: readonly string[]): string | undefined {
  return Object.keys(value).find((name) => !known.includes(name));
}

function knownList(known: readonly string[]): string {
  return `known options: ${known.join(', ')}`;
}

function where(key: string | undefined): string {
  return key === undefined ? 'in Pacer options' : `for key ${JSON.stringify(key)}`;
}

function fail(
  Kind: typeof TypeError | typeof RangeError,
  field: string,
  key: string | undefined,
  expected: string,
  value: unknown,
): never {
  throw new Kind(
    `Invalid option "${field}" ${where(key)}: expected ${expected}, received ${show(value)}`,
  );
}

const isNum = (v: unknown): v is number => typeof v === 'number';
const isInt = (v: unknown): v is number => Number.isInteger(v);

function isDetector(value: unknown): value is Detector {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  return (
    typeof d['isRemoteRateLimit'] === 'function' &&
    (d['retryAfter'] === undefined || typeof d['retryAfter'] === 'function') &&
    (d['quotaExhaustedFor'] === undefined || typeof d['quotaExhaustedFor'] === 'function')
  );
}

/** Merge base options with a key's override and validate the result. */
export function resolveKeyOptions(
  base: Partial<KeyOptions>,
  override: unknown,
  key: string | undefined,
): ResolvedKeyOptions {
  if (override !== undefined && (typeof override !== 'object' || override === null)) {
    throw new TypeError(
      `The keys() resolver must return an object or undefined ${where(key)}, received ${show(override)}`,
    );
  }
  const unknown = override === undefined ? undefined : findUnknown(override, KEY_FIELDS);
  if (unknown !== undefined) {
    throw new TypeError(
      `Unknown option ${JSON.stringify(unknown)} returned by keys() ${where(key)}; ${knownList(KEY_FIELDS)}`,
    );
  }
  const merged: Record<string, unknown> = {};
  for (const field of KEY_FIELDS) {
    const fromOverride = (override as Record<string, unknown> | undefined)?.[field];
    merged[field] = fromOverride !== undefined ? fromOverride : base[field];
  }

  const { limit, intervalMs, maxConcurrent, maxQueueSize, maxRetryAfterMs } = merged;
  if (!isInt(limit) || limit < 1 || limit > MAX_LIMIT) {
    fail(RangeError, 'limit', key, `an integer from 1 to ${String(MAX_LIMIT)}`, limit);
  }
  if (!isNum(intervalMs) || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    fail(RangeError, 'intervalMs', key, 'a finite number greater than 0', intervalMs);
  }
  const concurrent = maxConcurrent ?? Infinity;
  if (concurrent !== Infinity && (!isInt(concurrent) || concurrent < 1)) {
    fail(RangeError, 'maxConcurrent', key, 'an integer >= 1 or Infinity', maxConcurrent);
  }
  const queueSize = maxQueueSize ?? Infinity;
  if (queueSize !== Infinity && (!isInt(queueSize) || queueSize < 0)) {
    fail(RangeError, 'maxQueueSize', key, 'an integer >= 0 or Infinity', maxQueueSize);
  }
  const overflow = merged['overflow'] ?? 'reject';
  if (overflow !== 'reject' && overflow !== 'drop-oldest') {
    fail(TypeError, 'overflow', key, '"reject" or "drop-oldest"', overflow);
  }
  const detector: unknown = merged['detector'];
  if (detector !== undefined && !isDetector(detector)) {
    fail(
      TypeError,
      'detector',
      key,
      'an object with an isRemoteRateLimit function and optional retryAfter and quotaExhaustedFor functions',
      detector,
    );
  }
  const pauseOnRetryAfter = merged['pauseOnRetryAfter'] ?? false;
  if (typeof pauseOnRetryAfter !== 'boolean') {
    fail(TypeError, 'pauseOnRetryAfter', key, 'a boolean', pauseOnRetryAfter);
  }
  if (pauseOnRetryAfter && detector === undefined) {
    fail(TypeError, 'pauseOnRetryAfter', key, 'a detector to be set when true', pauseOnRetryAfter);
  }
  const pauseOnQuota = merged['pauseOnQuotaExhausted'] ?? false;
  if (typeof pauseOnQuota !== 'boolean') {
    fail(TypeError, 'pauseOnQuotaExhausted', key, 'a boolean', pauseOnQuota);
  }
  if (pauseOnQuota && detector?.quotaExhaustedFor === undefined) {
    fail(
      TypeError,
      'pauseOnQuotaExhausted',
      key,
      'a detector with quotaExhaustedFor to be set when true',
      pauseOnQuota,
    );
  }
  const maxRetry = maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
  if (!isNum(maxRetry) || !Number.isFinite(maxRetry) || maxRetry < 0) {
    fail(RangeError, 'maxRetryAfterMs', key, 'a finite number >= 0', maxRetryAfterMs);
  }
  const fallback = merged['fallbackPauseMs'];
  if (fallback !== undefined) {
    if (!isNum(fallback) || !Number.isFinite(fallback) || fallback <= 0) {
      fail(RangeError, 'fallbackPauseMs', key, 'a finite number greater than 0', fallback);
    }
    if (!pauseOnRetryAfter) {
      fail(TypeError, 'fallbackPauseMs', key, 'pauseOnRetryAfter to be true when set', fallback);
    }
  }

  return {
    limit,
    intervalMs,
    maxConcurrent: concurrent,
    maxQueueSize: queueSize,
    overflow,
    pauseOnRetryAfter,
    maxRetryAfterMs: maxRetry,
    fallbackPauseMs: fallback,
    pauseOnQuotaExhausted: pauseOnQuota,
    detector,
  };
}

export interface ResolvedPacerOptions {
  /** A copy of the key fields, so later changes to the caller's object have no effect. */
  base: Partial<KeyOptions>;
  keys: ((key: string) => unknown) | undefined;
  evictIdleAfterMs: number;
}

/** Validate the options given to `new Pacer()`. */
export function resolvePacerOptions(options: unknown): ResolvedPacerOptions {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(`Pacer options must be an object, received ${show(options)}`);
  }
  const input = options as Record<string, unknown>;
  const unknown = findUnknown(input, PACER_FIELDS);
  if (unknown !== undefined) {
    throw new TypeError(
      `Unknown option ${JSON.stringify(unknown)} ${where(undefined)}; ${knownList(PACER_FIELDS)}`,
    );
  }
  const base: Record<string, unknown> = {};
  for (const field of KEY_FIELDS) base[field] = input[field];
  resolveKeyOptions(base, undefined, undefined);
  const keys: unknown = input['keys'];
  if (keys !== undefined && typeof keys !== 'function') {
    fail(TypeError, 'keys', undefined, 'a function or undefined', keys);
  }
  const evict: unknown = input['evictIdleAfterMs'] ?? DEFAULT_EVICT_IDLE_AFTER_MS;
  if (!isNum(evict) || Number.isNaN(evict) || evict < 0 || evict === -Infinity) {
    fail(RangeError, 'evictIdleAfterMs', undefined, 'a number >= 0 or Infinity', evict);
  }
  return { base, keys: keys as ((key: string) => unknown) | undefined, evictIdleAfterMs: evict };
}

export interface ValidRunArgs {
  signal: AbortSignal | undefined;
  priority: number;
  timeoutMs: number | undefined;
}

/** Validate `run(fn, options)` (or `wrap`). Throws TypeError or RangeError. */
export function validateRunArgs(
  fn: unknown,
  options: unknown,
  key: string,
  method: 'run' | 'wrap' = 'run',
): ValidRunArgs {
  // A function, so that a valid call (nearly all of them) does not build the text.
  const at = (): string => `${method}() for key ${JSON.stringify(key)}`;
  if (typeof fn !== 'function') {
    throw new TypeError(`${at()}: expected fn to be a function, received ${show(fn)}`);
  }
  if (options === undefined) return { signal: undefined, priority: 0, timeoutMs: undefined };
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(`${at()}: expected options to be an object, received ${show(options)}`);
  }
  if (method === 'wrap' && (options as { timeoutMs?: unknown }).timeoutMs !== undefined) {
    throw new TypeError(
      `${at()}: timeoutMs is not supported, because a wrapped function does not receive the signal; use run() instead`,
    );
  }
  const unknown = findUnknown(options, RUN_FIELDS);
  if (unknown !== undefined) {
    throw new TypeError(
      `${at()}: unknown option ${JSON.stringify(unknown)}; ${knownList(RUN_FIELDS)}`,
    );
  }
  const { signal, priority, timeoutMs } = options as Record<keyof RunOptions, unknown>;
  if (signal !== undefined) {
    const s = signal as Record<string, unknown> | null;
    if (
      typeof s !== 'object' ||
      s === null ||
      typeof s['aborted'] !== 'boolean' ||
      typeof s['addEventListener'] !== 'function' ||
      typeof s['removeEventListener'] !== 'function'
    ) {
      throw new TypeError(
        `${at()}: expected signal to be an AbortSignal, received ${show(signal)}`,
      );
    }
  }
  if (priority !== undefined && !Number.isSafeInteger(priority)) {
    throw new RangeError(
      `${at()}: expected priority to be a safe integer, received ${show(priority)}`,
    );
  }
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new RangeError(
      `${at()}: expected timeoutMs to be a finite number greater than 0, received ${show(timeoutMs)}`,
    );
  }
  return {
    signal: signal as AbortSignal | undefined,
    priority: (priority as number | undefined) ?? 0,
    timeoutMs,
  };
}

/** Validate `pause({ forMs })`. Throws RangeError. */
export function validateForMs(options: unknown, key: string): number {
  const forMs = (options as { forMs?: unknown } | null | undefined)?.forMs;
  if (typeof forMs !== 'number' || !Number.isFinite(forMs) || forMs <= 0) {
    throw new RangeError(
      `pause() for key ${JSON.stringify(key)}: expected forMs to be a finite number greater than 0, received ${show(forMs)}`,
    );
  }
  return forMs;
}

/** Validate `dispose(options)` and return `abortRunning`. Throws TypeError. */
export function validateDisposeOptions(options: unknown): boolean {
  if (options === undefined) return false;
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(`dispose(): expected options to be an object, received ${show(options)}`);
  }
  const known = ['abortRunning'];
  const unknown = findUnknown(options, known);
  if (unknown !== undefined) {
    throw new TypeError(
      `dispose(): unknown option ${JSON.stringify(unknown)}; ${knownList(known)}`,
    );
  }
  const abortRunning = (options as { abortRunning?: unknown }).abortRunning ?? false;
  if (typeof abortRunning !== 'boolean') {
    throw new TypeError(
      `dispose(): expected abortRunning to be a boolean, received ${show(abortRunning)}`,
    );
  }
  return abortRunning;
}
