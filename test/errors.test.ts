import { describe, expect, it } from 'vitest';
import {
  ClearedError,
  DisposedError,
  DroppedError,
  isPacekeeperError,
  PacekeeperError,
  QueueFullError,
  TimeoutError,
} from '../src/errors.js';

describe('error classes', () => {
  it.each<[PacekeeperError, string, string, string]>([
    [
      new QueueFullError('api', 3),
      'QueueFullError',
      'ERR_QUEUE_FULL',
      'Queue for key "api" is full (3 entries)',
    ],
    [
      new DroppedError('api'),
      'DroppedError',
      'ERR_DROPPED',
      'Call dropped from the full queue for key "api"',
    ],
    [new ClearedError('api'), 'ClearedError', 'ERR_CLEARED', 'Queue cleared for key "api"'],
    [new DisposedError(), 'DisposedError', 'ERR_DISPOSED', 'Pacer is disposed'],
    [
      new TimeoutError('api', 500),
      'TimeoutError',
      'ERR_TIMEOUT',
      'Call for key "api" timed out after 500 ms',
    ],
  ])('%s has name, code and message', (error, name, code, message) => {
    expect(error).toBeInstanceOf(PacekeeperError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe(name);
    expect(error.code).toBe(code);
    expect(error.message).toBe(message);
  });
});

describe('error names', () => {
  it('do not depend on class names, which bundlers shorten', () => {
    for (const error of [new DisposedError(), new ClearedError('k')]) {
      expect(Object.hasOwn(error, 'name')).toBe(true);
      Object.defineProperty(error.constructor, 'name', { value: 'x', configurable: true });
    }
    expect(new DisposedError().name).toBe('DisposedError');
    expect(new ClearedError('k').name).toBe('ClearedError');
  });

  it('a class that extends PacekeeperError gets its own name', () => {
    class QuotaError extends PacekeeperError {}
    expect(new QuotaError('ERR_CLEARED', 'm').name).toBe('QuotaError');
  });
});

describe('isPacekeeperError', () => {
  it('accepts library errors and filters by code', () => {
    const error = new DroppedError('k');
    expect(isPacekeeperError(error)).toBe(true);
    expect(isPacekeeperError(error, 'ERR_DROPPED')).toBe(true);
    expect(isPacekeeperError(error, 'ERR_CLEARED')).toBe(false);
  });

  it('accepts an error from another copy of the module (brand only)', () => {
    const foreign = { [Symbol.for('pacekeeper.error')]: true, code: 'ERR_DISPOSED' };
    expect(isPacekeeperError(foreign, 'ERR_DISPOSED')).toBe(true);
  });

  it('rejects look-alikes without the brand', () => {
    expect(isPacekeeperError({ code: 'ERR_DISPOSED', name: 'DisposedError' })).toBe(false);
    expect(isPacekeeperError(new Error('x'))).toBe(false);
    expect(isPacekeeperError(null)).toBe(false);
    expect(isPacekeeperError('ERR_DISPOSED')).toBe(false);
  });
});
