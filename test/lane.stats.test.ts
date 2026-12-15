import { describe, expect, it } from 'vitest';
import { deferred, flush } from './helpers/deferred.js';
import { makeLane } from './helpers/lane.js';

const WALL0 = Date.UTC(2026, 0, 1);

describe('Lane: stats', () => {
  it('is all zeros on an empty lane', () => {
    const { lane } = makeLane({ limit: 3, intervalMs: 1000 }, { key: 'api' });
    expect(lane.stats()).toEqual({
      key: 'api',
      queued: 0,
      inFlight: 0,
      startsInWindow: 0,
      paused: false,
      pauseReason: null,
      pausedUntil: null,
      oldestWaitMs: 0,
      longestRunningMs: 0,
    });
  });

  it('reports how long the longest running call has run (D-145 regression)', async () => {
    const { lane, clock } = makeLane({ limit: 2, intervalMs: 1000 });
    const slow = deferred();
    const call = lane.run(() => slow.promise, undefined, 0);
    await flush();
    await clock.advance(7400);
    expect(lane.stats().longestRunningMs).toBe(7400);
    slow.resolve();
    await call;
    expect(lane.stats().longestRunningMs).toBe(0);
  });

  it('reports in-flight and queued work and the oldest wait (ported)', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000, maxConcurrent: 1 });
    const running = deferred();
    const first = lane.run(() => running.promise, undefined, 0);
    const second = lane.run(() => undefined, undefined, 0);
    await flush();
    await clock.advance(12_400);
    expect(lane.stats()).toMatchObject({
      inFlight: 1,
      queued: 1,
      oldestWaitMs: 12_400,
      startsInWindow: 0,
    });
    running.resolve();
    await Promise.all([first, second]);
    expect(lane.stats()).toMatchObject({
      inFlight: 0,
      queued: 0,
      oldestWaitMs: 0,
      startsInWindow: 1,
    });
  });

  it('oldestWaitMs follows arrival order, not priority', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    void lane.run(() => 1, undefined, 0);
    void lane.run(() => 2, undefined, 0);
    await clock.advance(100);
    void lane.run(() => 3, undefined, 5);
    expect(lane.stats().oldestWaitMs).toBe(100);
  });

  it('pauseReason is the source with the later end, pausedUntil is wall-clock', () => {
    const { lane } = makeLane({ limit: 1, intervalMs: 1000 });
    lane.pause(300);
    expect(lane.stats()).toMatchObject({
      paused: true,
      pauseReason: 'manual',
      pausedUntil: WALL0 + 300,
    });
    lane.blockUntil(500);
    expect(lane.stats()).toMatchObject({ pauseReason: 'retry-after', pausedUntil: WALL0 + 500 });
  });
});
