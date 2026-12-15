import { describe, expect, it } from 'vitest';
import { deferred, flush } from './helpers/deferred.js';
import { makePacer } from './helpers/pacer.js';

describe('eviction', () => {
  it('removes an idle key after evictIdleAfterMs and the window', async () => {
    const { pacer, clock } = makePacer({ limit: 2, intervalMs: 1000, evictIdleAfterMs: 500 });
    await pacer.key('a').run(() => 1);
    expect(pacer.stats()).toHaveLength(1);
    // The start is still in the window at 999 ms.
    await clock.advance(999);
    expect(pacer.stats()).toHaveLength(1);
    await clock.advance(1);
    expect(pacer.stats()).toEqual([]);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('waits for evictIdleAfterMs after the last activity', async () => {
    const { pacer, clock } = makePacer({ limit: 2, intervalMs: 10, evictIdleAfterMs: 5000 });
    await pacer.key('a').run(() => 1);
    await clock.advance(4999);
    expect(pacer.stats()).toHaveLength(1);
    await clock.advance(1);
    expect(pacer.stats()).toEqual([]);
  });

  it('never evicts while a call is running or queued', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 10, evictIdleAfterMs: 0 });
    const gate = deferred();
    const running = pacer.key('a').run(() => gate.promise);
    await clock.advance(10_000);
    expect(pacer.stats()).toHaveLength(1);
    gate.resolve();
    await running;
    await clock.advance(10);
    expect(pacer.stats()).toEqual([]);
  });

  it('never evicts while paused', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 10, evictIdleAfterMs: 0 });
    pacer.key('a').pause({ forMs: 5000 });
    await clock.advance(4999);
    expect(pacer.key('a').stats().paused).toBe(true);
    await clock.advance(1);
    expect(pacer.stats()).toEqual([]);
  });

  it('never evicts the default key', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 10, evictIdleAfterMs: 0 });
    await pacer.run(() => 1);
    await clock.advance(10_000);
    expect(pacer.stats()).toHaveLength(1);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('evictIdleAfterMs Infinity keeps keys and arms no timer', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 10, evictIdleAfterMs: Infinity });
    await pacer.key('a').run(() => 1);
    await flush();
    expect(clock.pendingTimers()).toBe(0);
    await clock.advance(1e9);
    expect(pacer.stats()).toHaveLength(1);
  });

  it('a handle keeps working after its lane was evicted, with a fresh lane', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 100, evictIdleAfterMs: 0 });
    const handle = pacer.key('a');
    await handle.run(() => 1);
    await clock.advance(100);
    expect(pacer.stats()).toEqual([]);
    await expect(handle.run(() => 2)).resolves.toBe(2);
    expect(handle.stats().startsInWindow).toBe(1);
  });

  it('re-creating an evicted key cannot exceed limit in any window', async () => {
    const { pacer, clock } = makePacer({ limit: 2, intervalMs: 1000, evictIdleAfterMs: 0 });
    const starts: number[] = [];
    const handle = pacer.key('a');
    for (let round = 0; round < 5; round++) {
      const calls = [1, 2, 3].map(() => handle.run(() => starts.push(clock.now())));
      await clock.advance(2000 + 250 * round);
      await Promise.all(calls);
      expect(pacer.stats()).toEqual([]); // evicted, so the next round makes a fresh lane
    }
    expect(starts).toHaveLength(15);
    for (const t of starts) {
      expect(starts.filter((s) => s >= t && s < t + 1000).length).toBeLessThanOrEqual(2);
    }
  });
});

describe('eviction and pauses', () => {
  it('emits resumed before evicting a lane whose pause ended', async () => {
    const { pacer, clock, events } = makePacer({ limit: 1, intervalMs: 10, evictIdleAfterMs: 50 });
    pacer.key('b').pause({ forMs: 50 });
    await clock.advance(50);
    expect(events.map((e) => e.event)).toEqual(['paused', 'resumed']);
    expect(pacer.stats()).toEqual([]);
  });
});
