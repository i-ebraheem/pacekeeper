import { describe, expect, it } from 'vitest';
import type { Lane } from '../src/lane.js';
import { deferred, flush } from './helpers/deferred.js';
import { makeLane, type LoggedEvent } from './helpers/lane.js';

// Listeners run synchronously, in the middle of a change, and may call back
// into the lane. Whatever they do, the limits, the queue size and the promise
// of every call must hold.

const swallow = (promise: Promise<unknown>): void => {
  promise.catch(() => undefined);
};

/** How `promise` ended, or 'pending' when it has not settled. */
async function outcome(promise: Promise<unknown>): Promise<unknown> {
  let result: unknown = 'pending';
  promise.then(
    (value) => (result = { ok: value }),
    (error: unknown) => (result = { error }),
  );
  await flush();
  return result;
}

const count = (events: LoggedEvent[], name: LoggedEvent['event']) =>
  events.filter((e) => e.event === name).length;

const dropping = {
  limit: 1,
  intervalMs: 1000,
  maxQueueSize: 1,
  overflow: 'drop-oldest' as const,
};

/** Runs `action` on every `done` with this result. */
const onDone =
  (result: string, action: (lane: Lane) => void) =>
  (event: LoggedEvent, lane: Lane): void => {
    if (event.event === 'done' && event.result === result) action(lane);
  };

describe('Lane: listeners that call back', () => {
  it('dispose() while a call is dropped: the new call is refused, not lost', async () => {
    const { lane } = makeLane(dropping, {
      onEvent: onDone('dropped', (l) => void l.dispose()),
    });
    void lane.run(() => 1, undefined, 0);
    swallow(lane.run(() => 2, undefined, 0));
    const late = lane.run(() => 3, undefined, 0);
    expect(await outcome(late)).toMatchObject({ error: { code: 'ERR_DISPOSED' } });
  });

  it('run() while a call is dropped: the queue never holds more than maxQueueSize', async () => {
    const { lane, clock } = makeLane(dropping, {
      onEvent: onDone('dropped', (l) => {
        swallow(l.run(() => 'from the listener', undefined, 0));
      }),
    });
    void lane.run(() => 'running', undefined, 0);
    const calls = [1, 2, 3].map((n) => lane.run(() => n, undefined, 0));
    calls.forEach(swallow);
    expect(lane.queued).toBe(1);
    await clock.advance(5000);
    expect(lane.queued).toBe(0);
    for (const call of calls) expect(await outcome(call)).not.toBe('pending');
  });

  it("aborting the new call's own signal while another is dropped for it", async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const { lane, clock } = makeLane(dropping, {
      onEvent: onDone('dropped', () => {
        controller.abort(reason);
      }),
    });
    void lane.run(() => 1, undefined, 0);
    swallow(lane.run(() => 2, undefined, 0));
    let ran = false;
    const call = lane.run(() => (ran = true), controller.signal, 0);
    swallow(call);
    await clock.advance(1000);
    expect(await outcome(call)).toEqual({ error: reason });
    expect(ran).toBe(false);
  });

  it('abort inside started: fn sees an aborted signal, and the call ends once', async () => {
    const controller = new AbortController();
    const { lane, events } = makeLane(
      { limit: 1, intervalMs: 1000 },
      {
        onEvent: ({ event }) => {
          if (event === 'started') controller.abort('stop');
        },
      },
    );
    const call = lane.run(({ signal }) => signal?.reason as unknown, controller.signal, 0);
    expect(await outcome(call)).toEqual({ ok: 'stop' });
    expect(count(events, 'done')).toBe(1);
  });

  it('dispose with abortRunning inside started reaches the call that is starting', async () => {
    let disposed: Promise<void> | undefined;
    const { lane } = makeLane(
      { limit: 1, intervalMs: 1000 },
      {
        onEvent: ({ event }, l) => {
          if (event === 'started') disposed = l.dispose(true);
        },
      },
    );
    const call = lane.run(({ signal }) => signal?.aborted, undefined, 0);
    expect(await outcome(call)).toEqual({ ok: true });
    await disposed;
  });

  it.each([
    [
      'aborted',
      (l: Lane) => {
        l.clearQueue();
      },
      (_: Lane, c: AbortController) => {
        c.abort();
      },
    ],
    [
      'cleared',
      (_: Lane, c: AbortController) => {
        c.abort();
      },
      (l: Lane) => {
        l.clearQueue();
      },
    ],
    [
      'disposed',
      (_: Lane, c: AbortController) => {
        c.abort();
      },
      (l: Lane) => {
        void l.dispose();
      },
    ],
  ] as const)(
    'emits done once per call when another removal runs inside done (%s)',
    async (result, inner, outer) => {
      const controller = new AbortController();
      const { lane, events } = makeLane(
        { limit: 1, intervalMs: 1000 },
        {
          onEvent: onDone(result, (l) => {
            inner(l, controller);
          }),
        },
      );
      void lane.run(() => 1, undefined, 0);
      for (let i = 0; i < 3; i++) swallow(lane.run(() => i, controller.signal, 0));
      outer(lane, controller);
      await flush();
      expect(count(events, 'queued')).toBe(4);
      expect(count(events, 'done')).toBe(4);
    },
  );

  it('idle comes after the done of every call that was removed', async () => {
    const { lane, names } = makeLane(
      { limit: 1, intervalMs: 1000 },
      {
        onEvent: onDone('cleared', (l) => {
          l.clearQueue();
        }),
      },
    );
    lane.pause(5000);
    for (let i = 0; i < 3; i++) swallow(lane.run(() => i, undefined, 0));
    lane.clearQueue();
    await flush();
    expect(names().slice(-4)).toEqual(['done', 'done', 'done', 'idle']);
  });

  it('reports idle when the call that dropped the last one is refused itself', async () => {
    const controller = new AbortController();
    const { lane, names } = makeLane(dropping, {
      onEvent: onDone('dropped', () => {
        controller.abort();
      }),
    });
    lane.pause(5000);
    swallow(lane.run(() => 1, undefined, 0));
    const idle = lane.onIdle();
    swallow(lane.run(() => 2, controller.signal, 0));
    expect(names().at(-1)).toBe('idle');
    await idle;
  });

  it('resume() inside paused: resumed is reported before the next start', async () => {
    const { lane, names } = makeLane(
      { limit: 5, intervalMs: 1000 },
      {
        onEvent: ({ event }, l) => {
          if (event === 'queued') l.pause(50);
          if (event === 'paused') l.resume();
        },
      },
    );
    void lane.run(() => 1, undefined, 0);
    await flush();
    expect(names()).toEqual(['queued', 'paused', 'resumed', 'started', 'done', 'idle']);
  });

  it('pause() inside started holds back the calls behind it', async () => {
    const { lane, names } = makeLane(
      { limit: 5, intervalMs: 1000 },
      {
        onEvent: ({ event }, l) => {
          if (event === 'started') l.pause(100);
        },
      },
    );
    lane.pause(10);
    for (let i = 0; i < 3; i++) void lane.run(() => i, undefined, 0);
    lane.resume();
    await flush();
    expect(names().filter((n) => n === 'started')).toHaveLength(1);
    expect(lane.queued).toBe(2);
  });

  it('dispose() inside done of a disposed call returns the same promise', async () => {
    let inner: Promise<void> | undefined;
    const { lane } = makeLane(
      { limit: 1, intervalMs: 1000 },
      {
        onEvent: onDone('disposed', (l) => {
          inner = l.dispose();
        }),
      },
    );
    const gate = deferred();
    void lane.run(() => gate.promise, undefined, 0);
    swallow(lane.run(() => 2, undefined, 0));
    await flush();
    const outer = lane.dispose();
    expect(inner).toBe(outer);
    gate.resolve();
    await outer;
  });

  it('a call made inside started runs too', async () => {
    let inner: Promise<string> | undefined;
    const { lane } = makeLane(
      { limit: 5, intervalMs: 1000 },
      {
        onEvent: ({ event }, l) => {
          if (event === 'started') inner ??= l.run(() => 'inner', undefined, 0);
        },
      },
    );
    await expect(lane.run(() => 'outer', undefined, 0)).resolves.toBe('outer');
    await expect(inner).resolves.toBe('inner');
  });
});
