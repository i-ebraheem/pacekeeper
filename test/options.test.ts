import { describe, expect, it } from 'vitest';
import {
  MAX_LIMIT,
  resolveKeyOptions,
  resolvePacerOptions,
  validateForMs,
  validateRunArgs,
} from '../src/options.js';

const base = { limit: 1, intervalMs: 1000 };
const detector = { isRemoteRateLimit: () => false };
const one = (): number => 1;

describe('resolveKeyOptions', () => {
  it('fills defaults', () => {
    expect(resolveKeyOptions(base, undefined, 'k')).toEqual({
      limit: 1,
      intervalMs: 1000,
      maxConcurrent: Infinity,
      maxQueueSize: Infinity,
      overflow: 'reject',
      pauseOnRetryAfter: false,
      maxRetryAfterMs: 60_000,
      fallbackPauseMs: undefined,
      pauseOnQuotaExhausted: false,
      detector: undefined,
    });
  });

  it('lets an override replace base fields and ignores undefined values', () => {
    const r = resolveKeyOptions(
      { ...base, maxConcurrent: 3 },
      { limit: 7, maxConcurrent: undefined },
      'k',
    );
    expect(r.limit).toBe(7);
    expect(r.maxConcurrent).toBe(3);
  });

  it.each([
    ['limit', 0, RangeError],
    ['limit', -1, RangeError],
    ['limit', 1.5, RangeError],
    ['limit', Number.NaN, RangeError],
    ['limit', Infinity, RangeError],
    ['limit', MAX_LIMIT + 1, RangeError],
    ['limit', '5', RangeError],
    ['intervalMs', 0, RangeError],
    ['intervalMs', -5, RangeError],
    ['intervalMs', Infinity, RangeError],
    ['intervalMs', Number.NaN, RangeError],
    ['maxConcurrent', 0, RangeError],
    ['maxConcurrent', 2.5, RangeError],
    ['maxConcurrent', -Infinity, RangeError],
    ['maxQueueSize', -1, RangeError],
    ['maxQueueSize', 0.5, RangeError],
    ['overflow', 'drop-newest', TypeError],
    ['pauseOnRetryAfter', 'yes', TypeError],
    ['maxRetryAfterMs', -1, RangeError],
    ['maxRetryAfterMs', Infinity, RangeError],
    ['fallbackPauseMs', 0, RangeError],
    ['fallbackPauseMs', Infinity, RangeError],
    ['fallbackPauseMs', '5', RangeError],
    ['pauseOnQuotaExhausted', 1, TypeError],
    ['detector', { isRemoteRateLimit: (): boolean => true, quotaExhaustedFor: 5 }, TypeError],
    ['detector', {}, TypeError],
    ['detector', null, TypeError],
    ['detector', { isRemoteRateLimit: (): boolean => true, retryAfter: 5 }, TypeError],
  ] as const)('rejects %s = %j', (field, value, Kind) => {
    const run = () => resolveKeyOptions({ ...base, [field]: value }, undefined, 'api');
    expect(run).toThrow(Kind);
    expect(run).toThrow(`Invalid option "${field}" for key "api"`);
  });

  it('names the value received in the message', () => {
    expect(() => resolveKeyOptions({ ...base, limit: 0 }, undefined, 'api')).toThrow(
      'Invalid option "limit" for key "api": expected an integer from 1 to 1000000, received 0',
    );
  });

  it('accepts boundary values', () => {
    expect(() =>
      resolveKeyOptions(
        {
          limit: MAX_LIMIT,
          intervalMs: 0.5,
          maxConcurrent: 1,
          maxQueueSize: 0,
          overflow: 'drop-oldest',
          maxRetryAfterMs: 0,
          pauseOnRetryAfter: true,
          detector: { isRemoteRateLimit: () => true, retryAfter: () => 1 },
        },
        undefined,
        'k',
      ),
    ).not.toThrow();
  });

  it('requires a detector when pauseOnRetryAfter is true', () => {
    expect(() => resolveKeyOptions({ ...base, pauseOnRetryAfter: true }, undefined, 'k')).toThrow(
      TypeError,
    );
    expect(() =>
      resolveKeyOptions({ ...base, pauseOnRetryAfter: true, detector }, undefined, 'k'),
    ).not.toThrow();
  });

  it('rejects unknown fields in a resolver result, including pacer-only ones', () => {
    expect(() => resolveKeyOptions(base, { maxConcurent: 2 }, 'api')).toThrow(
      new TypeError(
        'Unknown option "maxConcurent" returned by keys() for key "api"; known options: limit, intervalMs, maxConcurrent, maxQueueSize, overflow, pauseOnRetryAfter, maxRetryAfterMs, fallbackPauseMs, pauseOnQuotaExhausted, detector',
      ),
    );
    expect(() => resolveKeyOptions(base, { evictIdleAfterMs: 5 }, 'api')).toThrow(
      'Unknown option "evictIdleAfterMs" returned by keys()',
    );
  });

  it('requires pauseOnRetryAfter for fallbackPauseMs', () => {
    expect(() => resolveKeyOptions({ ...base, fallbackPauseMs: 5 }, undefined, 'k')).toThrow(
      'Invalid option "fallbackPauseMs" for key "k": expected pauseOnRetryAfter to be true when set, received 5',
    );
    expect(
      resolveKeyOptions(
        { ...base, fallbackPauseMs: 5, pauseOnRetryAfter: true, detector },
        undefined,
        'k',
      ).fallbackPauseMs,
    ).toBe(5);
  });

  it('requires a detector with quotaExhaustedFor for pauseOnQuotaExhausted', () => {
    const message =
      'Invalid option "pauseOnQuotaExhausted" for key "k": expected a detector with quotaExhaustedFor to be set when true, received true';
    expect(() =>
      resolveKeyOptions({ ...base, pauseOnQuotaExhausted: true }, undefined, 'k'),
    ).toThrow(message);
    expect(() =>
      resolveKeyOptions({ ...base, pauseOnQuotaExhausted: true, detector }, undefined, 'k'),
    ).toThrow(message);
    const quotaDetector = { ...detector, quotaExhaustedFor: () => null };
    expect(
      resolveKeyOptions(
        { ...base, pauseOnQuotaExhausted: true, detector: quotaDetector },
        undefined,
        'k',
      ).pauseOnQuotaExhausted,
    ).toBe(true);
  });

  it('rejects a resolver result that is not an object', () => {
    expect(() => resolveKeyOptions(base, 5, 'k')).toThrow(TypeError);
    expect(() => resolveKeyOptions(base, null, 'k')).toThrow('keys() resolver');
  });
});

describe('resolvePacerOptions', () => {
  it('validates the base options', () => {
    expect(() => resolvePacerOptions({ limit: 0, intervalMs: 1 })).toThrow(
      'Invalid option "limit" in Pacer options',
    );
    expect(() => resolvePacerOptions(undefined)).toThrow(TypeError);
    expect(() => resolvePacerOptions('x')).toThrow(TypeError);
  });

  it('rejects unknown options before checking values', () => {
    expect(() => resolvePacerOptions({ limt: 1, intervalMs: 1000 })).toThrow(
      new TypeError(
        'Unknown option "limt" in Pacer options; known options: limit, intervalMs, maxConcurrent, maxQueueSize, overflow, pauseOnRetryAfter, maxRetryAfterMs, fallbackPauseMs, pauseOnQuotaExhausted, detector, keys, evictIdleAfterMs',
      ),
    );
    expect(() => resolvePacerOptions({ ...base, interval: 5 })).toThrow(
      'Unknown option "interval"',
    );
    // Symbol keys and inherited properties are not options.
    const withExtras = Object.assign(Object.create({ inherited: 1 }) as object, base, {
      [Symbol('tag')]: 1,
    });
    expect(() => resolvePacerOptions(withExtras)).not.toThrow();
  });

  it('validates keys and evictIdleAfterMs', () => {
    expect(() => resolvePacerOptions({ ...base, keys: 5 })).toThrow(TypeError);
    expect(() => resolvePacerOptions({ ...base, evictIdleAfterMs: -1 })).toThrow(RangeError);
    expect(() => resolvePacerOptions({ ...base, evictIdleAfterMs: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => resolvePacerOptions({ ...base, evictIdleAfterMs: '1' })).toThrow(RangeError);
    expect(resolvePacerOptions({ ...base, evictIdleAfterMs: Infinity }).evictIdleAfterMs).toBe(
      Infinity,
    );
    expect(resolvePacerOptions(base).evictIdleAfterMs).toBe(60_000);
  });
});

describe('validateRunArgs', () => {
  it('returns defaults', () => {
    expect(validateRunArgs(() => 1, undefined, 'k')).toEqual({ signal: undefined, priority: 0 });
    const signal = new AbortController().signal;
    expect(validateRunArgs(() => 1, { signal, priority: -3 }, 'k')).toEqual({
      signal,
      priority: -3,
    });
  });

  it.each([
    ['fn', 'nope', undefined, TypeError],
    ['options', one, 5, TypeError],
    ['options', one, null, TypeError],
    ['signal', one, { signal: {} }, TypeError],
    ['signal', one, { signal: { aborted: false } }, TypeError],
    ['priority', one, { priority: 1.5 }, RangeError],
    ['priority', one, { priority: Infinity }, RangeError],
    ['priority', one, { priority: 2 ** 53 }, RangeError],
    ['priority', one, { priority: '1' }, RangeError],
    ['option name', one, { singal: undefined }, TypeError],
    ['timeoutMs', one, { timeoutMs: 0 }, RangeError],
    ['timeoutMs', one, { timeoutMs: Infinity }, RangeError],
    ['timeoutMs', one, { timeoutMs: '5' }, RangeError],
  ] as const)('rejects bad %s', (_name, fn, options, Kind) => {
    expect(() => validateRunArgs(fn, options, 'api')).toThrow(Kind);
    expect(() => validateRunArgs(fn, options, 'api')).toThrow('run() for key "api"');
  });
});

describe('validateRunArgs unknown options', () => {
  it('names the unknown option and the known ones', () => {
    expect(() => validateRunArgs(one, { prority: 1 }, 'api')).toThrow(
      new TypeError(
        'run() for key "api": unknown option "prority"; known options: signal, priority, timeoutMs',
      ),
    );
  });
});

describe('validateForMs', () => {
  it.each([0, -1, Number.NaN, Infinity, '5', undefined])('rejects forMs = %j', (forMs) => {
    expect(() => validateForMs({ forMs }, 'api')).toThrow(RangeError);
  });

  it('rejects a missing options object and accepts a positive number', () => {
    expect(() => validateForMs(undefined, 'api')).toThrow('pause() for key "api"');
    expect(validateForMs({ forMs: 0.5 }, 'api')).toBe(0.5);
  });
});
