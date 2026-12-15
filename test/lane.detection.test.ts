import { describe, expect, it, vi } from 'vitest';
import type { Detector, Outcome } from '../src/detect.js';
import { flush } from './helpers/deferred.js';
import { makeLane, recorder } from './helpers/lane.js';

const WALL0 = Date.UTC(2026, 0, 1);

interface Resp {
  status: number;
  retryAfter?: string | number;
}

/** Treats { status: 429 } values and errors as rate limits; retryAfter from the object. */
const detector: Detector = {
  isRemoteRateLimit: (o) => ((o.ok ? o.value : o.error) as Resp | undefined)?.status === 429,
  retryAfter: (o) => ((o.ok ? o.value : o.error) as Resp).retryAfter,
};

describe('Lane: fallbackPauseMs', () => {
  const opts = { limit: 5, intervalMs: 1000, detector, pauseOnRetryAfter: true };

  it('pauses for fallbackPauseMs when the rate limit has no Retry-After', async () => {
    const { lane, clock, events } = makeLane({ ...opts, fallbackPauseMs: 5000 });
    await lane.run(() => ({ status: 429 }), undefined, 0);
    expect(events.find((e) => e.event === 'remoteRateLimited')).toMatchObject({
      retryAfterMs: null,
      pausedUntil: WALL0 + 5000,
    });
    const { starts, task } = recorder(clock);
    void lane.run(task('next'), undefined, 0);
    await clock.advance(4999);
    expect(starts).toEqual([]);
    await clock.advance(1);
    expect(starts).toEqual([{ label: 'next', at: 5000 }]);
  });

  it('uses the fallback for an invalid Retry-After, but not for a valid 0', async () => {
    const { lane, events } = makeLane({ ...opts, fallbackPauseMs: 5000 });
    await lane.run(() => ({ status: 429, retryAfter: 'soon' }), undefined, 0);
    expect(lane.stats()).toMatchObject({ paused: true, pauseReason: 'retry-after' });
    lane.clearPause();
    await lane.run(() => ({ status: 429, retryAfter: '0' }), undefined, 0);
    expect(lane.stats().paused).toBe(false);
    expect(events.filter((e) => e.event === 'paused')).toHaveLength(1);
  });

  it('caps the fallback at maxRetryAfterMs and prefers a valid Retry-After', async () => {
    const { lane, events } = makeLane({ ...opts, fallbackPauseMs: 5000, maxRetryAfterMs: 2000 });
    await lane.run(() => ({ status: 429 }), undefined, 0);
    expect(events.find((e) => e.event === 'paused')).toMatchObject({ until: WALL0 + 2000 });
    lane.clearPause();
    await lane.run(() => ({ status: 429, retryAfter: '1' }), undefined, 0);
    expect(lane.stats().pausedUntil).toBe(WALL0 + 1000);
  });

  it('causes no pause without fallbackPauseMs', async () => {
    const { lane } = makeLane(opts);
    await lane.run(() => ({ status: 429 }), undefined, 0);
    expect(lane.stats().paused).toBe(false);
  });
});

describe('Lane: pauseOnQuotaExhausted', () => {
  interface QuotaResp {
    status: number;
    exhaustedFor?: unknown;
  }
  const quotaDetector: Detector = {
    ...detector,
    quotaExhaustedFor: (o) =>
      ((o.ok ? o.value : o.error) as QuotaResp).exhaustedFor as number | null | undefined,
  };
  const opts = { limit: 5, intervalMs: 1000, detector: quotaDetector, pauseOnQuotaExhausted: true };

  it('pauses after a successful response that shows no quota left', async () => {
    const { lane, clock, events } = makeLane(opts);
    await lane.run(() => ({ status: 200, exhaustedFor: 3000 }), undefined, 0);
    expect(events.find((e) => e.event === 'paused')).toMatchObject({
      reason: 'quota',
      until: WALL0 + 3000,
    });
    expect(lane.stats()).toMatchObject({ paused: true, pauseReason: 'quota' });
    expect(events.map((e) => e.event)).not.toContain('remoteRateLimited');
    const { starts, task } = recorder(clock);
    void lane.run(task('next'), undefined, 0);
    await clock.advance(2999);
    expect(starts).toEqual([]);
    await clock.advance(1);
    expect(starts).toEqual([{ label: 'next', at: 3000 }]);
  });

  it('passes wall time, caps at maxRetryAfterMs, and ignores non-positive values', async () => {
    const seen: number[] = [];
    const { lane } = makeLane({
      ...opts,
      maxRetryAfterMs: 1000,
      detector: {
        ...quotaDetector,
        quotaExhaustedFor: (o, wallNow) => {
          seen.push(wallNow);
          return ((o.ok ? o.value : o.error) as QuotaResp).exhaustedFor as number;
        },
      },
    });
    for (const exhaustedFor of [0, -5, Number.NaN, '100']) {
      await lane.run(() => ({ status: 200, exhaustedFor }), undefined, 0);
      expect(lane.stats().paused).toBe(false);
    }
    await lane.run(() => ({ status: 200, exhaustedFor: 60_000 }), undefined, 0);
    expect(lane.stats().pausedUntil).toBe(WALL0 + 1000);
    expect(seen[0]).toBe(WALL0);
  });

  it('does nothing unless pauseOnQuotaExhausted is on', async () => {
    const { lane } = makeLane({ limit: 5, intervalMs: 1000, detector: quotaDetector });
    await lane.run(() => ({ status: 200, exhaustedFor: 3000 }), undefined, 0);
    expect(lane.stats().paused).toBe(false);
  });

  it('reports a throwing quotaExhaustedFor as a detector error', async () => {
    const boom = new Error('boom');
    const { lane, events } = makeLane({
      ...opts,
      detector: {
        isRemoteRateLimit: () => false,
        quotaExhaustedFor: () => {
          throw boom;
        },
      },
    });
    await expect(lane.run(() => 1, undefined, 0)).resolves.toBe(1);
    expect(events.find((e) => e.event === 'error')).toMatchObject({
      error: boom,
      source: 'detector',
    });
  });

  it('clearPause() ends it; reason follows the latest end with manual winning ties', async () => {
    const { lane } = makeLane({ ...opts, detector: quotaDetector, pauseOnRetryAfter: true });
    await lane.run(() => ({ status: 429, retryAfter: '2', exhaustedFor: 5000 }), undefined, 0);
    expect(lane.stats().pauseReason).toBe('quota');
    lane.pause(5000);
    expect(lane.stats().pauseReason).toBe('manual');
    lane.resume();
    expect(lane.stats().pauseReason).toBe('quota');
    lane.clearPause();
    expect(lane.stats().paused).toBe(false);
  });
});

describe('Lane: detection', () => {
  it('passes both fulfilled and rejected outcomes to the detector', async () => {
    const seen: Outcome[] = [];
    const { lane } = makeLane({
      limit: 5,
      intervalMs: 1000,
      detector: {
        isRemoteRateLimit: (o) => {
          seen.push(o);
          return false;
        },
      },
    });
    await lane.run(() => 'value', undefined, 0);
    const err = new Error('e');
    await lane.run(() => Promise.reject(err), undefined, 0).catch(() => undefined);
    expect(seen).toEqual([
      { ok: true, value: 'value' },
      { ok: false, error: err },
    ]);
  });

  it('emits remoteRateLimited without pausing unless pauseOnRetryAfter is on', async () => {
    const { lane, events, names } = makeLane({ limit: 5, intervalMs: 1000, detector });
    const value = { status: 429, retryAfter: '30' };
    await expect(lane.run(() => value, undefined, 0)).resolves.toBe(value);
    expect(events.find((e) => e.event === 'remoteRateLimited')).toMatchObject({
      retryAfterMs: 30_000,
      pausedUntil: null,
    });
    expect(names()).not.toContain('paused');
  });

  it('pauses the key until Retry-After and does not retry the call', async () => {
    const { lane, clock, names, events } = makeLane({
      limit: 5,
      intervalMs: 1000,
      detector,
      pauseOnRetryAfter: true,
    });
    const error = Object.assign(new Error('429'), { status: 429, retryAfter: '30' });
    const fn = vi.fn(() => Promise.reject(error));
    await expect(lane.run(fn, undefined, 0)).rejects.toBe(error);
    expect(fn).toHaveBeenCalledOnce();
    expect(names()).toEqual(['queued', 'started', 'remoteRateLimited', 'paused', 'done', 'idle']);
    expect(events.find((e) => e.event === 'paused')).toMatchObject({
      reason: 'retry-after',
      until: WALL0 + 30_000,
    });
    expect(events.find((e) => e.event === 'remoteRateLimited')).toMatchObject({
      retryAfterMs: 30_000,
      pausedUntil: WALL0 + 30_000,
    });

    const { starts, task } = recorder(clock);
    void lane.run(task('next'), undefined, 0);
    await clock.advance(29_999);
    expect(starts).toEqual([]);
    await clock.advance(1);
    expect(starts).toEqual([{ label: 'next', at: 30_000 }]);
    expect(names()).toContain('resumed');
  });

  it('a retry made straight away by the caller waits for the pause', async () => {
    const { lane, clock } = makeLane({
      limit: 5,
      intervalMs: 1000,
      detector,
      pauseOnRetryAfter: true,
    });
    const { starts, task } = recorder(clock);
    const result = await lane.run(() => ({ status: 429, retryAfter: '2' }), undefined, 0);
    expect(result.status).toBe(429);
    void lane.run(task('retry'), undefined, 0);
    await flush();
    expect(starts).toEqual([]);
    await clock.advance(2000);
    expect(starts).toEqual([{ label: 'retry', at: 2000 }]);
  });

  it('caps the pause at maxRetryAfterMs but reports the uncapped delay', async () => {
    const { lane, events } = makeLane({
      limit: 5,
      intervalMs: 1000,
      detector,
      pauseOnRetryAfter: true,
      maxRetryAfterMs: 5000,
    });
    await lane.run(() => ({ status: 429, retryAfter: '3600' }), undefined, 0);
    expect(events.find((e) => e.event === 'remoteRateLimited')).toMatchObject({
      retryAfterMs: 3_600_000,
      pausedUntil: WALL0 + 5000,
    });
    expect(lane.stats().pausedUntil).toBe(WALL0 + 5000);
  });

  it.each([
    ['no Retry-After', undefined],
    ['a zero delay', '0'],
    ['an invalid value', 'soon'],
    ['a negative number', -5],
  ])('does not pause for %s', async (_label, retryAfter) => {
    const { lane, events, names } = makeLane({
      limit: 5,
      intervalMs: 1000,
      detector,
      pauseOnRetryAfter: true,
    });
    await lane.run(() => ({ status: 429, retryAfter }), undefined, 0);
    expect(names()).not.toContain('paused');
    expect(events.find((e) => e.event === 'remoteRateLimited')).toMatchObject({
      pausedUntil: null,
    });
    expect(lane.stats().paused).toBe(false);
  });

  it('accepts a number of milliseconds from retryAfter', async () => {
    const { lane } = makeLane({
      limit: 5,
      intervalMs: 1000,
      pauseOnRetryAfter: true,
      detector: { isRemoteRateLimit: () => true, retryAfter: () => 1500 },
    });
    await lane.run(() => 'x', undefined, 0);
    expect(lane.stats().pausedUntil).toBe(WALL0 + 1500);
  });

  it('a throwing isRemoteRateLimit still settles the caller and emits error', async () => {
    const boom = new Error('detector bug');
    const { lane, events } = makeLane({
      limit: 5,
      intervalMs: 1000,
      detector: {
        isRemoteRateLimit: () => {
          throw boom;
        },
      },
    });
    await expect(lane.run(() => 'v', undefined, 0)).resolves.toBe('v');
    expect(events.find((e) => e.event === 'error')).toMatchObject({
      error: boom,
      source: 'detector',
    });
    expect(events.find((e) => e.event === 'remoteRateLimited')).toBeUndefined();
  });

  it('a throwing retryAfter counts as no delay and emits error', async () => {
    const boom = new Error('retryAfter bug');
    const { lane, events } = makeLane({
      limit: 5,
      intervalMs: 1000,
      pauseOnRetryAfter: true,
      detector: {
        isRemoteRateLimit: () => true,
        retryAfter: () => {
          throw boom;
        },
      },
    });
    await expect(lane.run(() => 'v', undefined, 0)).resolves.toBe('v');
    expect(events.find((e) => e.event === 'error')).toMatchObject({ error: boom });
    expect(events.find((e) => e.event === 'remoteRateLimited')).toMatchObject({
      retryAfterMs: null,
    });
    expect(lane.stats().paused).toBe(false);
  });

  it('overlapping Retry-After pauses end at the later end, not the sum', async () => {
    const { lane } = makeLane({ limit: 5, intervalMs: 1000, detector, pauseOnRetryAfter: true });
    await Promise.all([
      lane.run(() => ({ status: 429, retryAfter: '10' }), undefined, 0),
      lane.run(() => ({ status: 429, retryAfter: '4' }), undefined, 0),
    ]);
    expect(lane.stats().pausedUntil).toBe(WALL0 + 10_000);
  });
});
