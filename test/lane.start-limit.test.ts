import { describe, expect, it, vi } from 'vitest';
import { deferred, flush } from './helpers/deferred.js';
import { makeLane, recorder } from './helpers/lane.js';

describe('Lane: start limit', () => {
  it('starts queued calls one window apart in submission order (ported)', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    const { starts, task } = recorder(clock);
    const results = [1, 2, 3].map((n) => lane.run(task(String(n), n * 10), undefined, 0));

    await flush();
    expect(starts.map((s) => s.label)).toEqual(['1']);
    await clock.advance(999);
    expect(starts).toHaveLength(1);
    await clock.advance(1);
    expect(starts.map((s) => s.label)).toEqual(['1', '2']);
    await clock.advance(1000);
    expect(starts).toEqual([
      { label: '1', at: 0 },
      { label: '2', at: 1000 },
      { label: '3', at: 2000 },
    ]);
    await expect(Promise.all(results)).resolves.toEqual([10, 20, 30]);
  });

  it('starts a call at once when the window is empty (ported)', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    await lane.run(() => 'first', undefined, 0);
    await clock.advance(1000);
    const { starts, task } = recorder(clock);
    const second = lane.run(task('second', 'second'), undefined, 0);
    await flush();
    expect(starts).toEqual([{ label: 'second', at: 1000 }]);
    await expect(second).resolves.toBe('second');
  });

  it('calls fn once and passes its error through without retrying (ported)', async () => {
    const { lane, clock } = makeLane({ limit: 5, intervalMs: 1000 });
    const error = Object.assign(new Error('boom'), { status: 500 });
    const fn = vi.fn(() => Promise.reject(error));
    await expect(lane.run(fn, undefined, 0)).rejects.toBe(error);
    await clock.advance(5000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('keeps going after a rejected call (ported)', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 100 });
    const failed = lane.run(() => Promise.reject(new Error('first')), undefined, 0);
    const next = lane.run(() => 'second', undefined, 0);
    await expect(failed).rejects.toThrow('first');
    await clock.advance(100);
    await expect(next).resolves.toBe('second');
  });

  describe('each call counts once per window (D-144 regression)', () => {
    it('with limit 2, a second call starts in the same window as the first', async () => {
      const { lane, clock } = makeLane({ limit: 2, intervalMs: 1000 });
      const { starts, task } = recorder(clock);
      const a = lane.run(task('a', 'a'), undefined, 0);
      const b = lane.run(task('b', 'b'), undefined, 0);
      await flush();
      expect(starts.map((s) => s.label)).toEqual(['a', 'b']);
      await expect(Promise.all([a, b])).resolves.toEqual(['a', 'b']);
    });

    it('with limit 4, four slow calls all start in the first window', async () => {
      const { lane, clock } = makeLane({ limit: 4, intervalMs: 1000 });
      const work = deferred();
      const started: number[] = [];
      const calls = [1, 2, 3, 4].map((n) =>
        lane.run(
          async () => {
            started.push(n);
            await work.promise;
            return n;
          },
          undefined,
          0,
        ),
      );
      await clock.advance(999);
      expect(started).toEqual([1, 2, 3, 4]);
      expect(lane.inFlight).toBe(4);
      work.resolve();
      await expect(Promise.all(calls)).resolves.toEqual([1, 2, 3, 4]);
    });
  });

  it('a synchronous throw rejects only its caller and leaks nothing', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 10 });
    const boom = new Error('sync');
    const bad = lane.run(
      () => {
        throw boom;
      },
      undefined,
      0,
    );
    const good = [lane.run(() => 1, undefined, 0), lane.run(() => 2, undefined, 0)];
    await expect(bad).rejects.toBe(boom);
    expect(lane.inFlight).toBe(0);
    await clock.advance(20);
    await expect(Promise.all(good)).resolves.toEqual([1, 2]);
    expect(lane.inFlight).toBe(0);
    expect(lane.queued).toBe(0);
  });

  it('never runs fn inside run()', async () => {
    const { lane } = makeLane({ limit: 1, intervalMs: 10 });
    const fn = vi.fn(() => 'x');
    const p = lane.run(fn, undefined, 0);
    expect(fn).not.toHaveBeenCalled();
    await flush();
    expect(fn).toHaveBeenCalledOnce();
    await expect(p).resolves.toBe('x');
  });

  it('passes fn a signal that follows the caller signal, or its own when there is none', async () => {
    const { lane } = makeLane({ limit: 5, intervalMs: 10 });
    const controller = new AbortController();
    const gate = deferred();
    let seen: AbortSignal | undefined;
    const call = lane.run(
      async ({ signal: s }) => {
        seen = s;
        await gate.promise;
        return s?.reason as unknown;
      },
      controller.signal,
      0,
    );
    await flush();
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(false);
    const reason = new Error('stop');
    controller.abort(reason);
    expect(seen?.aborted).toBe(true);
    gate.resolve();
    await expect(call).resolves.toBe(reason);
    const own = await lane.run(({ signal: s }) => s, undefined, 0);
    expect(own).toBeInstanceOf(AbortSignal);
    expect(own?.aborted).toBe(false);
  });

  it('adopts a thenable result', async () => {
    const { lane } = makeLane({ limit: 1, intervalMs: 10 });
    const thenable: PromiseLike<number> = {
      then: (ok) => Promise.resolve(ok?.(42)) as never,
    };
    await expect(lane.run(() => thenable, undefined, 0)).resolves.toBe(42);
  });

  it('emits queued, started, done, idle in order, and idle once', async () => {
    const { lane, clock, events, names } = makeLane({ limit: 1, intervalMs: 1000 });
    await clock.advance(5);
    const p = lane.run(() => 'v', undefined, 0);
    await p;
    await flush();
    expect(names()).toEqual(['queued', 'started', 'done', 'idle']);
    expect(events[0]).toMatchObject({ event: 'queued', key: 'k', priority: 0, queued: 1 });
    expect(events[1]).toMatchObject({ event: 'started', key: 'k', waitMs: 0, inFlight: 1 });
    expect(events[2]).toMatchObject({ event: 'done', result: 'fulfilled', waitMs: 0, runMs: 0 });
    await clock.advance(5000);
    expect(names().filter((n) => n === 'idle')).toHaveLength(1);
  });

  it('reports waitMs and runMs from the clock', async () => {
    const { lane, clock, events } = makeLane({ limit: 1, intervalMs: 1000 });
    const slow = deferred<string>();
    void lane.run(() => slow.promise, undefined, 0);
    const second = lane.run(() => 'b', undefined, 0);
    await clock.advance(300);
    slow.resolve('a');
    await clock.advance(700);
    await second;
    const done = events.filter((e) => e.event === 'done');
    expect(done[0]).toMatchObject({ result: 'fulfilled', waitMs: 0, runMs: 300 });
    expect(done[1]).toMatchObject({ result: 'fulfilled', waitMs: 1000, runMs: 0 });
    const started = events.filter((e) => e.event === 'started');
    expect(started[1]).toMatchObject({ waitMs: 1000 });
  });

  it('keeps a ref timer only while calls wait for the window', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    void lane.run(() => 1, undefined, 0);
    void lane.run(() => 2, undefined, 0);
    await flush();
    expect(clock.refTimers()).toBe(1);
    await clock.advance(1000);
    expect(clock.refTimers()).toBe(0);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('keeps the timer it has while calls join a queue that already waits', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    void lane.run(() => 1, undefined, 0);
    void lane.run(() => 2, undefined, 0);
    await flush();
    const setTimer = vi.spyOn(clock, 'setTimer');
    for (let i = 0; i < 100; i++) void lane.run(() => i, undefined, 0);
    await flush();
    expect(setTimer).not.toHaveBeenCalled();
    expect(clock.refTimers()).toBe(1);
  });

  describe('when other code blocks the event loop', () => {
    it('counts a start from when fn begins, so one window never holds more than limit', async () => {
      const { lane, clock } = makeLane({ limit: 2, intervalMs: 100 });
      const { starts, task } = recorder(clock);
      for (const label of ['a', 'b', 'c', 'd']) {
        void lane.run(task(label), undefined, 0);
        clock.block(60); // work done by the caller; no fn can begin meanwhile
      }
      expect(starts).toEqual([]);
      expect(lane.stats()).toMatchObject({ inFlight: 2, queued: 2, startsInWindow: 2 });
      await flush();
      expect(starts).toEqual([
        { label: 'a', at: 240 },
        { label: 'b', at: 240 },
      ]);
      await clock.advance(99);
      expect(starts).toHaveLength(2);
      await clock.advance(1);
      expect(starts.slice(2)).toEqual([
        { label: 'c', at: 340 },
        { label: 'd', at: 340 },
      ]);
    });

    it('starts what the window allows as soon as the loop is free again', async () => {
      const { lane, clock } = makeLane({ limit: 1, intervalMs: 100 });
      const { starts, task } = recorder(clock);
      void lane.run(task('a'), undefined, 0);
      void lane.run(task('b'), undefined, 0);
      await flush();
      clock.block(250);
      await clock.advance(0);
      expect(starts).toEqual([
        { label: 'a', at: 0 },
        { label: 'b', at: 250 },
      ]);
    });

    it('a slow listener does not delay the next start', async () => {
      const { lane, clock } = makeLane(
        { limit: 1, intervalMs: 100 },
        {
          onEvent: ({ event }) => {
            if (event === 'done') clock.block(30);
          },
        },
      );
      const { starts, task } = recorder(clock);
      void lane.run(task('a'), undefined, 0);
      void lane.run(task('b'), undefined, 0);
      await clock.advance(100);
      expect(starts).toEqual([
        { label: 'a', at: 0 },
        { label: 'b', at: 100 },
      ]);
    });
  });
});
