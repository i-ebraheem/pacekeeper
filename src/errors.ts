const BRAND = Symbol.for('pacekeeper.error');

export type PacekeeperErrorCode =
  'ERR_QUEUE_FULL' | 'ERR_DROPPED' | 'ERR_CLEARED' | 'ERR_DISPOSED' | 'ERR_TIMEOUT';

/** Base class of every error this library creates. */
export class PacekeeperError extends Error {
  readonly code: PacekeeperErrorCode;
  readonly [BRAND] = true;

  constructor(code: PacekeeperErrorCode, message: string) {
    super(message);
    // For classes that extend this one. The classes below set a fixed name,
    // because bundlers shorten class names when they minify.
    this.name = new.target.name;
    this.code = code;
  }
}

/** The queue is full and the new call was rejected. */
export class QueueFullError extends PacekeeperError {
  override name = 'QueueFullError';

  constructor(key: string, size: number) {
    super('ERR_QUEUE_FULL', `Queue for key "${key}" is full (${String(size)} entries)`);
  }
}

/** A queued call was removed to make room under `overflow: 'drop-oldest'`. */
export class DroppedError extends PacekeeperError {
  override name = 'DroppedError';

  constructor(key: string) {
    super('ERR_DROPPED', `Call dropped from the full queue for key "${key}"`);
  }
}

/** A queued call was removed by `clearQueue()`. */
export class ClearedError extends PacekeeperError {
  override name = 'ClearedError';

  constructor(key: string) {
    super('ERR_CLEARED', `Queue cleared for key "${key}"`);
  }
}

/** The pacer is, or became, disposed. */
export class DisposedError extends PacekeeperError {
  override name = 'DisposedError';

  constructor() {
    super('ERR_DISPOSED', 'Pacer is disposed');
  }
}

/** A running call reached its `timeoutMs`; used as the abort reason of its signal. */
export class TimeoutError extends PacekeeperError {
  override name = 'TimeoutError';

  constructor(key: string, timeoutMs: number) {
    super('ERR_TIMEOUT', `Call for key "${key}" timed out after ${String(timeoutMs)} ms`);
  }
}

/**
 * True when `value` is an error created by this library, including one from
 * another copy of it (ES module and CommonJS builds loaded side by side).
 */
export function isPacekeeperError(
  value: unknown,
  code?: PacekeeperErrorCode,
): value is PacekeeperError {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<PropertyKey, unknown>;
  if (record[BRAND] !== true) return false;
  return code === undefined || record['code'] === code;
}
