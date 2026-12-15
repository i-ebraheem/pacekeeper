import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { isPacekeeperError } from '../src/errors.js';
import { deferred, flush } from './helpers/deferred.js';
import { makeLane, recorder } from './helpers/lane.js';

describe('Lane: abort', () => {
  it('rejects at once with the reason when the signal is already aborted, with no events', async () => {
    const { lane, events } = makeLane({ limit: 1, intervalMs: 1000 });
    const controller = new AbortController();
    const reason = new Error('stop');
    controller.abort(reason);
    const fn = vi.fn();
    await expect(lane.run(fn, controller.signal, 0)).rejects.toBe(reason);
    expect(events).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it('removes a queued call on abort without counting a start', async () => {
    const { lane, clock, events } = makeLane({ limit: 1, intervalMs: 1000 });
    const { starts, task } = recorder(clock);
    const controller = new AbortController();
    void lane.run(task('first'), undefined, 0);
    const aborted = lane.run(task('aborted'), controller.signal, 0);
    const third = lane.run(task('third'), undefined, 0);
    controller.abort('why');
    await expect(aborted).rejects.toBe('why');
    expect(events.find((e) => e.event === 'done' && e.result === 'aborted')).toMatchObject({
      runMs: null,
      waitMs: 0,
    });
    await clock.advance(1000);
    await third;
    expect(starts).toEqual([
      { label: 'first', at: 0 },
      { label: 'third', at: 1000 },
    ]);
  });

  it('adds one listener per signal however many calls share it, and none after they settle', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1 });
    const { signal } = new AbortController();
    const calls = Array.from({ length: 10_000 }, (_, i) => lane.run(() => i, signal, 0));
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    await clock.advance(10_000);
    await Promise.all(calls);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('removes the listener after an abort', async () => {
    const { lane } = makeLane({ limit: 1, intervalMs: 1000 });
    const controller = new AbortController();
    void lane.run(() => 1, undefined, 0);
    const calls = [1, 2, 3].map(() => lane.run(() => 1, controller.signal, 0));
    controller.abort();
    await Promise.allSettled(calls);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(lane.queued).toBe(0);
  });

  it('does not stop a running call; fn received the signal and its counts stay until it settles', async () => {
    const { lane, events } = makeLane({ limit: 5, intervalMs: 1000 });
    const controller = new AbortController();
    const gate = deferred<string>();
    let seen: AbortSignal | undefined;
    const p = lane.run(
      ({ signal }) => {
        seen = signal;
        return gate.promise;
      },
      controller.signal,
      0,
    );
    await flush();
    controller.abort();
    await flush();
    expect(seen?.aborted).toBe(true);
    expect(lane.inFlight).toBe(1);
    gate.resolve('finished anyway');
    await expect(p).resolves.toBe('finished anyway');
    expect(lane.inFlight).toBe(0);
    expect(events.find((e) => e.event === 'done')).toMatchObject({ result: 'fulfilled' });
  });
});

describe('Lane: bounded queue', () => {
  it('overflow reject: rejects the new call with QueueFullError and no events', async () => {
    const { lane, events } = makeLane({ limit: 1, intervalMs: 1000, maxQueueSize: 1 });
    void lane.run(() => 'running', undefined, 0);
    void lane.run(() => 'queued', undefined, 0);
    const before = events.length;
    const rejected = lane.run(() => 'x', undefined, 0);
    expect(events.length).toBe(before);
    const error: unknown = await rejected.catch((e: unknown) => e);
    expect(isPacekeeperError(error, 'ERR_QUEUE_FULL')).toBe(true);
    expect((error as Error).message).toBe('Queue for key "k" is full (1 entries)');
    expect(events.filter((e) => e.event === 'queued')).toHaveLength(2);
  });

  it('drop-oldest: drops the oldest call of the lowest priority', async () => {
    const { lane, clock, events } = makeLane({
      limit: 1,
      intervalMs: 1000,
      maxQueueSize: 3,
      overflow: 'drop-oldest',
    });
    void lane.run(() => 'running', undefined, 0);
    const low1 = lane.run(() => 'low1', undefined, -1);
    const low2 = lane.run(() => 'low2', undefined, -1);
    const high = lane.run(() => 'high', undefined, 5);
    const newcomer = lane.run(() => 'new', undefined, 0);
    const error: unknown = await low1.catch((e: unknown) => e);
    expect(isPacekeeperError(error, 'ERR_DROPPED')).toBe(true);
    expect(events.find((e) => e.event === 'done' && e.result === 'dropped')).toBeDefined();
    await clock.advance(3000);
    await expect(Promise.all([high, newcomer, low2])).resolves.toEqual(['high', 'new', 'low2']);
  });

  it('drop-oldest: rejects a new call whose priority is strictly lower than every queued call', async () => {
    const { lane } = makeLane({
      limit: 1,
      intervalMs: 1000,
      maxQueueSize: 1,
      overflow: 'drop-oldest',
    });
    void lane.run(() => 'running', undefined, 0);
    void lane.run(() => 'queued', undefined, 2);
    const error: unknown = await lane.run(() => 'x', undefined, 1).catch((e: unknown) => e);
    expect(isPacekeeperError(error, 'ERR_QUEUE_FULL')).toBe(true);
  });

  it('drop-oldest: an equal priority replaces the oldest (tie goes to the newcomer)', async () => {
    const { lane, clock } = makeLane({
      limit: 1,
      intervalMs: 1000,
      maxQueueSize: 1,
      overflow: 'drop-oldest',
    });
    void lane.run(() => 'running', undefined, 0);
    const old = lane.run(() => 'old', undefined, 0);
    const fresh = lane.run(() => 'fresh', undefined, 0);
    await expect(old).rejects.toMatchObject({ code: 'ERR_DROPPED' });
    await clock.advance(1000);
    await expect(fresh).resolves.toBe('fresh');
  });

  it('maxQueueSize 0 accepts only a call that can start at once', async () => {
    for (const overflow of ['reject', 'drop-oldest'] as const) {
      const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000, maxQueueSize: 0, overflow });
      await expect(lane.run(() => 'now', undefined, 0)).resolves.toBe('now');
      await expect(lane.run(() => 'later', undefined, 0)).rejects.toMatchObject({
        code: 'ERR_QUEUE_FULL',
      });
      await clock.advance(1000);
      await expect(lane.run(() => 'again', undefined, 0)).resolves.toBe('again');
    }
  });
});

describe('Lane: priority', () => {
  it('starts higher priority first and keeps arrival order within a priority', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 10 });
    const { starts, task } = recorder(clock);
    void lane.run(task('first'), undefined, 0);
    void lane.run(task('low-a'), undefined, -1);
    void lane.run(task('mid-a'), undefined, 0);
    void lane.run(task('high'), undefined, 9);
    void lane.run(task('mid-b'), undefined, 0);
    void lane.run(task('low-b'), undefined, -1);
    await clock.advance(100);
    expect(starts.map((s) => s.label)).toEqual([
      'first',
      'high',
      'mid-a',
      'mid-b',
      'low-a',
      'low-b',
    ]);
  });

  it('emits the priority and queue length on queued', () => {
    const { lane, events } = makeLane({ limit: 1, intervalMs: 10 });
    void lane.run(() => 1, undefined, 0);
    void lane.run(() => 1, undefined, 7);
    expect(events.filter((e) => e.event === 'queued')).toMatchObject([
      { priority: 0, queued: 1 },
      { priority: 7, queued: 1 },
    ]);
  });
});
