import { describe, expect, it } from 'vitest';
import { isPacekeeperError } from '../src/errors.js';
import { deferred, flush } from './helpers/deferred.js';
import { makeLane, recorder } from './helpers/lane.js';

const WALL0 = Date.UTC(2026, 0, 1);

describe('Lane: manual pause', () => {
  it('stops starts, then resumes by itself with one resumed event', async () => {
    const { lane, clock, events, names } = makeLane({ limit: 10, intervalMs: 1000 });
    const { starts, task } = recorder(clock);
    lane.pause(500);
    expect(events.at(-1)).toEqual({
      event: 'paused',
      at: 0,
      key: 'k',
      reason: 'manual',
      until: WALL0 + 500,
    });
    void lane.run(task('a'), undefined, 0);
    expect(clock.refTimers()).toBe(1);
    await clock.advance(499);
    expect(starts).toEqual([]);
    await clock.advance(1);
    expect(starts).toEqual([{ label: 'a', at: 500 }]);
    expect(names().filter((n) => n === 'resumed')).toHaveLength(1);
    expect(names().filter((n) => n === 'paused')).toHaveLength(1);
  });

  it('uses an unref timer when nothing is queued and still emits resumed', async () => {
    const { lane, clock, names } = makeLane({ limit: 1, intervalMs: 1000 });
    lane.pause(200);
    expect(clock.pendingTimers()).toBe(1);
    expect(clock.refTimers()).toBe(0);
    await clock.advance(200);
    expect(names()).toEqual(['paused', 'resumed']);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('a longer pause extends the end and emits paused again; a shorter one changes nothing', () => {
    const { lane, events } = makeLane({ limit: 1, intervalMs: 1000 });
    lane.pause(100);
    lane.pause(300);
    lane.pause(50);
    const paused = events.filter((e) => e.event === 'paused');
    expect(paused.map((e) => e.until)).toEqual([WALL0 + 100, WALL0 + 300]);
  });

  it('resume() ends the manual pause at once', async () => {
    const { lane, clock, names } = makeLane({ limit: 1, intervalMs: 1000 });
    const { starts, task } = recorder(clock);
    lane.pause(10_000);
    void lane.run(task('a'), undefined, 0);
    lane.resume();
    await flush();
    expect(starts).toEqual([{ label: 'a', at: 0 }]);
    expect(names().slice(0, 4)).toEqual(['paused', 'queued', 'resumed', 'started']);
  });

  it('reports resumed when the pause ends, even if the window or maxConcurrent still blocks', async () => {
    for (const maxConcurrent of [1, Infinity]) {
      const { lane, clock, events } = makeLane({ limit: 1, intervalMs: 1000, maxConcurrent });
      const gate = deferred();
      void lane.run(() => gate.promise, undefined, 0);
      void lane.run(() => 'waits', undefined, 0);
      lane.pause(100);
      await clock.advance(3000);
      expect(events.filter((e) => e.event === 'resumed')).toMatchObject([{ at: 100 }]);
      gate.resolve();
    }
  });
});

describe('Lane: Retry-After block', () => {
  it('resume() does not end a Retry-After block; clearPause() does', async () => {
    const { lane, clock, events } = makeLane({ limit: 10, intervalMs: 1000 });
    const { starts, task } = recorder(clock);
    lane.blockUntil(1000);
    expect(events.at(-1)).toMatchObject({ event: 'paused', reason: 'retry-after' });
    void lane.run(task('a'), undefined, 0);
    lane.resume();
    await flush();
    expect(starts).toEqual([]);
    lane.clearPause();
    await flush();
    expect(starts).toEqual([{ label: 'a', at: 0 }]);
  });

  it('both sources take the later end; the reason is the later source', async () => {
    const { lane, clock, events } = makeLane({ limit: 10, intervalMs: 1000 });
    lane.pause(100);
    lane.blockUntil(400);
    expect(events.filter((e) => e.event === 'paused')).toMatchObject([
      { reason: 'manual', until: WALL0 + 100 },
      { reason: 'retry-after', until: WALL0 + 400 },
    ]);
    // Ending the Retry-After block leaves the manual pause.
    lane.clearPause();
    const { starts, task } = recorder(clock);
    void lane.run(task('a'), undefined, 0);
    await clock.advance(99);
    expect(starts).toEqual([]);
    await clock.advance(1);
    expect(starts).toEqual([{ label: 'a', at: 100 }]);
  });

  it('a block in the past changes nothing', () => {
    const { lane, events } = makeLane({ limit: 1, intervalMs: 1000 });
    lane.blockUntil(0);
    expect(events).toEqual([]);
  });

  it('a paused lane wakes at the later of pause end and window', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    const { starts, task } = recorder(clock);
    void lane.run(task('a'), undefined, 0);
    void lane.run(task('b'), undefined, 0);
    lane.blockUntil(300);
    await clock.advance(1000);
    expect(starts).toEqual([
      { label: 'a', at: 0 },
      { label: 'b', at: 1000 },
    ]);
  });
});

describe('Lane: clearQueue', () => {
  it('rejects queued calls with ClearedError and leaves running calls alone', async () => {
    const { lane, events } = makeLane({ limit: 1, intervalMs: 1000 });
    const gate = deferred<string>();
    const running = lane.run(() => gate.promise, undefined, 0);
    const queued = [lane.run(() => 1, undefined, 0), lane.run(() => 2, undefined, 0)];
    await flush();
    lane.clearQueue();
    for (const p of queued) await expect(p).rejects.toMatchObject({ code: 'ERR_CLEARED' });
    expect(events.filter((e) => e.event === 'done' && e.result === 'cleared')).toHaveLength(2);
    gate.resolve('ok');
    await expect(running).resolves.toBe('ok');
  });
});

describe('Lane: dispose', () => {
  it('rejects queued calls, waits for running ones, and leaves no timers', async () => {
    const { lane, clock, events } = makeLane(
      { limit: 1, intervalMs: 1000 },
      { evictIdleAfterMs: 5000 },
    );
    const gate = deferred<string>();
    const running = lane.run(() => gate.promise, undefined, 0);
    const queued = lane.run(() => 'never', undefined, 0);
    lane.pause(10_000);
    await flush();

    let disposed = false;
    const done = lane.dispose().then(() => {
      disposed = true;
    });
    const error: unknown = await queued.catch((e: unknown) => e);
    expect(isPacekeeperError(error, 'ERR_DISPOSED')).toBe(true);
    expect(events.find((e) => e.event === 'done' && e.result === 'disposed')).toBeDefined();
    await flush();
    expect(disposed).toBe(false);
    expect(clock.pendingTimers()).toBe(0);

    gate.resolve('finished');
    await expect(running).resolves.toBe('finished');
    await done;
    expect(disposed).toBe(true);
    expect(clock.pendingTimers()).toBe(0);
    expect(events.at(-1)).toMatchObject({ event: 'idle' });
  });

  it('is idempotent and later calls reject with DisposedError', async () => {
    const { lane } = makeLane({ limit: 1, intervalMs: 1000 });
    const first = lane.dispose();
    expect(lane.dispose()).toBe(first);
    await first;
    expect(lane.disposed).toBe(true);
    await expect(lane.run(() => 1, undefined, 0)).rejects.toMatchObject({ code: 'ERR_DISPOSED' });
  });

  it('pause, resume, clearPause and blockUntil do nothing after dispose', async () => {
    const { lane, clock, events } = makeLane({ limit: 1, intervalMs: 1000 });
    await lane.dispose();
    lane.pause(100);
    lane.blockUntil(100);
    lane.resume();
    lane.clearPause();
    lane.clearQueue();
    expect(events).toEqual([]);
    expect(clock.pendingTimers()).toBe(0);
  });
});

describe('Lane: onIdle', () => {
  it('resolves at once when empty, and after work otherwise', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    await lane.onIdle();
    void lane.run(() => 1, undefined, 0);
    void lane.run(() => 2, undefined, 0);
    let idle = false;
    void lane.onIdle().then(() => {
      idle = true;
    });
    await flush();
    expect(idle).toBe(false);
    await clock.advance(1000);
    expect(idle).toBe(true);
  });
});
