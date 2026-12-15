import { describe, expect, it } from 'vitest';
import { deferred, flush, type Deferred } from './helpers/deferred.js';
import { makeLane, recorder } from './helpers/lane.js';

describe('Lane: maxConcurrent', () => {
  it('never runs more than maxConcurrent calls at once', async () => {
    const { lane, clock } = makeLane({ limit: 100, intervalMs: 1000, maxConcurrent: 2 });
    const gates: Deferred<number>[] = [];
    let running = 0;
    let peak = 0;
    const calls = Array.from({ length: 6 }, (_, i) =>
      lane.run(
        async () => {
          running++;
          peak = Math.max(peak, running);
          const gate = deferred<number>();
          gates.push(gate);
          const v = await gate.promise;
          running--;
          return v + i;
        },
        undefined,
        0,
      ),
    );
    await flush();
    expect(lane.inFlight).toBe(2);
    expect(gates).toHaveLength(2);
    for (let i = 0; i < 6; i++) {
      gates[i]?.resolve(0);
      await clock.advance(0);
    }
    await expect(Promise.all(calls)).resolves.toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    expect(lane.inFlight).toBe(0);
  });

  it('starts the next call as soon as one settles (ported)', async () => {
    const { lane, clock } = makeLane({ limit: 5, intervalMs: 10, maxConcurrent: 1 });
    const first = deferred<string>();
    const { starts, task } = recorder(clock);
    const a = lane.run(
      () => {
        starts.push({ label: 'a', at: clock.now() });
        return first.promise;
      },
      undefined,
      0,
    );
    const b = lane.run(task('b', 'b'), undefined, 0);
    await clock.advance(5000);
    expect(starts.map((s) => s.label)).toEqual(['a']);
    expect(lane.queued).toBe(1);
    first.resolve('a');
    await flush();
    expect(starts).toEqual([
      { label: 'a', at: 0 },
      { label: 'b', at: 5000 },
    ]);
    await expect(Promise.all([a, b])).resolves.toEqual(['a', 'b']);
  });

  it('applies the start limit and the concurrency limit independently', async () => {
    // limit 2 per 1000 ms, at most 3 running: fast calls are held by the window,
    // slow calls by concurrency.
    const { lane, clock } = makeLane({ limit: 2, intervalMs: 1000, maxConcurrent: 3 });
    const { starts, task } = recorder(clock);
    for (let i = 0; i < 4; i++) void lane.run(task(String(i)), undefined, 0);
    await flush();
    expect(starts.map((s) => s.at)).toEqual([0, 0]);
    await clock.advance(1000);
    expect(starts.map((s) => s.at)).toEqual([0, 0, 1000, 1000]);
  });

  it('maxConcurrent 1 with limit 1 gives one at a time, at least intervalMs apart', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 100, maxConcurrent: 1 });
    const { starts } = recorder(clock);
    const run = (label: string, ms: number) =>
      lane.run(
        async () => {
          starts.push({ label, at: clock.now() });
          const d = deferred();
          clock.setTimer(
            () => {
              d.resolve();
            },
            ms,
            { ref: false },
          );
          await d.promise;
        },
        undefined,
        0,
      );
    const all = [run('slow', 250), run('fast', 10), run('next', 10)];
    await clock.advance(1000);
    await Promise.all(all);
    expect(starts).toEqual([
      { label: 'slow', at: 0 },
      { label: 'fast', at: 250 },
      { label: 'next', at: 350 },
    ]);
  });

  it('has no ref timer while blocked only by concurrency', async () => {
    const { lane, clock } = makeLane({ limit: 10, intervalMs: 1000, maxConcurrent: 1 });
    const gate = deferred();
    void lane.run(() => gate.promise, undefined, 0);
    void lane.run(() => undefined, undefined, 0);
    await flush();
    expect(lane.queued).toBe(1);
    expect(clock.refTimers()).toBe(0);
    gate.resolve();
    await flush();
    await flush();
    expect(lane.queued).toBe(0);
  });
});
