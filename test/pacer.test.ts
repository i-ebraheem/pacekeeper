import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { DisposedError, isPacekeeperError, Pacer } from '../src/index.js';
import { deferred, flush } from './helpers/deferred.js';
import { makePacer } from './helpers/pacer.js';

describe('Pacer', () => {
  it('validates options in the constructor', () => {
    expect(() => new Pacer({ limit: 0, intervalMs: 1 })).toThrow(RangeError);
    expect(() => new Pacer(undefined as never)).toThrow(TypeError);
  });

  it('copies options, so changing the object later has no effect', async () => {
    const options = { limit: 1, intervalMs: 1000, maxConcurrent: 1 };
    const { pacer } = makePacer(options);
    options.limit = 0;
    options.maxConcurrent = 5;
    const gate = deferred();
    void pacer.key('a').run(() => gate.promise);
    void pacer.key('a').run(() => undefined);
    await flush();
    expect(pacer.key('a').stats()).toMatchObject({ inFlight: 1, queued: 1 });
    gate.resolve();
  });

  it('treats options set to undefined as not given', async () => {
    const { pacer } = makePacer({
      limit: 1,
      intervalMs: 1000,
      maxConcurrent: undefined,
      maxQueueSize: undefined,
      overflow: undefined,
      pauseOnRetryAfter: undefined,
      maxRetryAfterMs: undefined,
      detector: undefined,
      keys: undefined,
      evictIdleAfterMs: undefined,
    });
    await expect(pacer.run(() => 1, { signal: undefined, priority: undefined })).resolves.toBe(1);
  });

  it('passes timeoutMs through to the call', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 1000 });
    const call = pacer.key('a').run(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => {
            reject(signal.reason as Error);
          });
        }),
      { timeoutMs: 50 },
    );
    const settled = call.catch((error: unknown) => error);
    await clock.advance(50);
    expect(isPacekeeperError(await settled, 'ERR_TIMEOUT')).toBe(true);
  });

  it('works with the system clock', async () => {
    const pacer = new Pacer({ limit: 2, intervalMs: 50 });
    const t0 = performance.now();
    const results = await Promise.all([1, 2, 3].map((n) => pacer.run(() => n)));
    expect(results).toEqual([1, 2, 3]);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(45);
    await pacer.dispose();
  });

  it('pacer.run uses the key ""', async () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
    const gate = deferred();
    void pacer.run(() => gate.promise);
    await flush();
    expect(pacer.stats()).toMatchObject([{ key: '', inFlight: 1 }]);
    expect(pacer.key('').stats().inFlight).toBe(1);
    gate.resolve();
  });

  it('keys are independent', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 1000 });
    const started: string[] = [];
    const a = pacer.key('a');
    const b = pacer.key('b');
    void a.run(() => started.push('a1'));
    void a.run(() => started.push('a2'));
    void b.run(() => started.push('b1'));
    await flush();
    expect(started).toEqual(['a1', 'b1']);
    await clock.advance(1000);
    expect(started).toEqual(['a1', 'b1', 'a2']);
  });

  it('applies and validates resolver overrides once per lane', async () => {
    const keys = vi.fn((key: string) =>
      key === 'slow' ? { limit: 1, maxConcurrent: 1 } : undefined,
    );
    const { pacer } = makePacer({ limit: 10, intervalMs: 1000, keys });
    const gate = deferred();
    void pacer.key('slow').run(() => gate.promise);
    void pacer.key('slow').run(() => 1);
    for (let i = 0; i < 3; i++) void pacer.key('fast').run(() => gate.promise);
    await flush();
    expect(pacer.key('slow').stats()).toMatchObject({ inFlight: 1, queued: 1 });
    expect(pacer.key('fast').stats()).toMatchObject({ inFlight: 3, queued: 0 });
    expect(keys.mock.calls.map((c) => c[0])).toEqual(['slow', 'fast']);
    gate.resolve();
  });

  it('calls the resolver for the default key too', async () => {
    const keys = vi.fn(() => undefined);
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000, keys });
    await pacer.run(() => 1);
    expect(keys).toHaveBeenCalledWith('');
  });

  it('a throwing or invalid resolver makes run() reject, never throw', async () => {
    const boom = new Error('resolver');
    const { pacer } = makePacer({
      limit: 1,
      intervalMs: 1000,
      keys: (key) => {
        if (key === 'throws') throw boom;
        if (key === 'bad') return { limit: -1 };
        return undefined;
      },
    });
    await expect(pacer.key('throws').run(() => 1)).rejects.toBe(boom);
    await expect(pacer.key('bad').run(() => 1)).rejects.toThrow(
      'Invalid option "limit" for key "bad"',
    );
    expect(() => {
      pacer.key('throws').pause({ forMs: 10 });
    }).toThrow(boom);
    expect(pacer.stats()).toEqual([]);
  });

  it('run() reports problems as rejections in precedence order', async () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000, maxQueueSize: 0 });
    await expect(pacer.run('nope' as never)).rejects.toThrow(TypeError);
    await expect(pacer.run(() => 1, { priority: 0.5 })).rejects.toThrow(RangeError);
    const controller = new AbortController();
    controller.abort('reason');
    await expect(pacer.run(() => 1, { signal: controller.signal })).rejects.toBe('reason');
    await pacer.run(() => 1);
    await expect(pacer.run(() => 1)).rejects.toMatchObject({ code: 'ERR_QUEUE_FULL' });
    await pacer.dispose();
    await expect(pacer.run('nope' as never)).rejects.toThrow(TypeError);
    await expect(pacer.run(() => 1)).rejects.toBeInstanceOf(DisposedError);
  });

  it('stats() and onIdle() on an unknown key create no lane', async () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
    const handle = pacer.key('ghost');
    expect(handle.stats()).toMatchObject({ key: 'ghost', queued: 0, inFlight: 0 });
    await handle.onIdle();
    handle.resume();
    handle.clearPause();
    handle.clearQueue();
    expect(pacer.stats()).toEqual([]);
  });

  it('key() rejects non-strings', () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
    expect(() => pacer.key(5 as never)).toThrow(TypeError);
  });

  it('pause() validates forMs and resume()/clearPause() work through handles', async () => {
    const { pacer, clock } = makePacer({ limit: 5, intervalMs: 1000 });
    const handle = pacer.key('k');
    expect(() => {
      handle.pause({ forMs: 0 });
    }).toThrow(RangeError);
    handle.pause({ forMs: 1000 });
    expect(handle.stats()).toMatchObject({ paused: true, pauseReason: 'manual' });
    const started: number[] = [];
    void handle.run(() => started.push(clock.now()));
    handle.resume();
    await flush();
    expect(started).toEqual([0]);
    handle.clearPause();
  });

  it('clearQueue() clears every key', async () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
    void pacer.key('a').run(() => 1);
    const qa = pacer.key('a').run(() => 2);
    void pacer.key('b').run(() => 1);
    const qb = pacer.key('b').run(() => 2);
    pacer.clearQueue();
    await expect(qa).rejects.toMatchObject({ code: 'ERR_CLEARED' });
    await expect(qb).rejects.toMatchObject({ code: 'ERR_CLEARED' });
  });

  it('onIdle() resolves when no key has queued or running calls', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 1000 });
    await pacer.onIdle();
    void pacer.key('a').run(() => 1);
    void pacer.key('a').run(() => 2);
    const gate = deferred();
    void pacer.key('b').run(() => gate.promise);
    let idle = false;
    void pacer.onIdle().then(() => {
      idle = true;
    });
    await clock.advance(1000);
    expect(idle).toBe(false);
    gate.resolve();
    await flush();
    expect(idle).toBe(true);
  });

  it('events carry keys and a throwing listener is reported as error', async () => {
    const { pacer, events } = makePacer({ limit: 1, intervalMs: 1000 });
    const boom = new Error('listener');
    pacer.on('started', () => {
      throw boom;
    });
    const stop = pacer.on('error', () => {
      throw new Error('error listener fails too');
    });
    await expect(pacer.key('x').run(() => 'ok')).resolves.toBe('ok');
    stop();
    const errors = events.filter((e) => e.event === 'error');
    expect(errors).toEqual([
      { event: 'error', payload: { key: 'x', error: boom, source: 'listener' } },
    ]);
    const listener = vi.fn();
    pacer.on('queued', listener);
    pacer.off('queued', listener);
    await pacer.run(() => 1);
    expect(listener).not.toHaveBeenCalled();
  });

  describe('dispose', () => {
    it('rejects queued calls, waits for running ones, and is idempotent', async () => {
      const { pacer, clock } = makePacer({ limit: 1, intervalMs: 1000 });
      const gate = deferred<string>();
      const handle = pacer.key('a');
      const running = handle.run(() => gate.promise);
      const queued = handle.run(() => 'never');
      await flush();
      const first = pacer.dispose();
      expect(pacer.dispose()).toBe(first);
      await expect(queued).rejects.toMatchObject({ code: 'ERR_DISPOSED' });
      let done = false;
      void first.then(() => {
        done = true;
      });
      await flush();
      expect(done).toBe(false);
      gate.resolve('ok');
      await expect(running).resolves.toBe('ok');
      await first;
      expect(clock.pendingTimers()).toBe(0);
    });

    it('defines behaviour of key() and existing handles afterwards', async () => {
      const { pacer, clock, events } = makePacer({ limit: 1, intervalMs: 1000 });
      const handle = pacer.key('a');
      await handle.run(() => 1);
      await pacer.dispose();
      expect(() => pacer.key('b')).toThrow(DisposedError);
      const error: unknown = await handle.run(() => 1).catch((e: unknown) => e);
      expect(isPacekeeperError(error, 'ERR_DISPOSED')).toBe(true);
      const before = events.length;
      handle.pause({ forMs: 0 }); // ignored, not even validated
      handle.resume();
      handle.clearPause();
      handle.clearQueue();
      expect(events.length).toBe(before);
      expect(handle.stats()).toMatchObject({ queued: 0, inFlight: 0 });
      expect(pacer.stats()).toEqual([]);
      await handle.onIdle();
      await pacer.onIdle();
      expect(clock.pendingTimers()).toBe(0);
    });

    it('refuses run() and returns the same promise to listeners while it rejects calls', async () => {
      const { pacer, clock } = makePacer({ limit: 1, intervalMs: 1000 });
      const other = pacer.key('other');
      const late: Promise<unknown>[] = [];
      let inner: Promise<void> | undefined;
      const fn = vi.fn();
      pacer.on('done', ({ result }) => {
        if (result !== 'disposed') return;
        inner = pacer.dispose();
        late.push(other.run(fn), pacer.run(fn));
      });
      void pacer.run(() => 1);
      const queued = pacer.run(() => 2);
      const outer = pacer.dispose();
      expect(inner).toBe(outer);
      await expect(queued).rejects.toBeInstanceOf(DisposedError);
      expect(late).toHaveLength(2);
      for (const call of late) await expect(call).rejects.toBeInstanceOf(DisposedError);
      await outer;
      expect(fn).not.toHaveBeenCalled();
      expect(clock.pendingTimers()).toBe(0);
    });

    it('starts nothing on another key when a listener reacts to the first rejection', async () => {
      const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
      const b = pacer.key('b');
      const fn = vi.fn();
      void pacer.key('a').run(() => 1);
      const first = pacer.key('a').run(() => 2);
      b.pause({ forMs: 500 });
      const second = b.run(fn);
      pacer.on('done', ({ key }) => {
        if (key === 'a') b.resume();
      });
      const disposed = pacer.dispose();
      await expect(first).rejects.toBeInstanceOf(DisposedError);
      await expect(second).rejects.toBeInstanceOf(DisposedError);
      await disposed;
      expect(fn).not.toHaveBeenCalled();
    });

    it('supports await using when Symbol.asyncDispose exists', async () => {
      const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
      expect(typeof pacer[Symbol.asyncDispose]).toBe('function');
      await pacer[Symbol.asyncDispose]();
      await expect(pacer.run(() => 1)).rejects.toBeInstanceOf(DisposedError);
      expect(Object.keys(pacer)).not.toContain('undefined');
    });
  });
});

describe('wrap()', () => {
  it('runs every call of the wrapped function through the pacer', async () => {
    const { pacer, clock } = makePacer({ limit: 1, intervalMs: 1000 });
    const seen: [number, string][] = [];
    const add = pacer.key('a').wrap((x: number, y: string) => {
      seen.push([x, y]);
      return `${y}${String(x)}`;
    });
    const first = add(1, 'a');
    const second = add(2, 'b');
    await expect(first).resolves.toBe('a1');
    expect(seen).toEqual([[1, 'a']]);
    await clock.advance(1000);
    await expect(second).resolves.toBe('b2');
    expect(pacer.key('a').stats().startsInWindow).toBe(1);
  });

  it('uses the default key and applies wrap options to each call', async () => {
    const { pacer, events } = makePacer({ limit: 5, intervalMs: 1000 });
    const double = pacer.wrap((x: number) => Promise.resolve(x * 2), { priority: 3 });
    await expect(double(21)).resolves.toBe(42);
    expect(events.find((e) => e.event === 'queued')?.payload).toMatchObject({
      key: '',
      priority: 3,
    });
  });

  it('validates arguments at wrap time and rejects timeoutMs', () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
    expect(() => pacer.wrap(5 as never)).toThrow(
      new TypeError('wrap() for key "": expected fn to be a function, received 5'),
    );
    expect(() => pacer.key('a').wrap(() => 1, { priority: 1.5 })).toThrow(RangeError);
    expect(() => pacer.wrap(() => 1, { timeoutMs: 5 } as never)).toThrow(
      new TypeError(
        'wrap() for key "": timeoutMs is not supported, because a wrapped function does not receive the signal; use run() instead',
      ),
    );
  });

  it('rejects calls after dispose()', async () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
    const fn = pacer.wrap(() => 1);
    await pacer.dispose();
    await expect(fn()).rejects.toBeInstanceOf(DisposedError);
  });
});

describe('dispose({ abortRunning })', () => {
  /** A task that settles when its signal aborts, recording the reason. */
  function abortable(reasons: unknown[]) {
    return ({ signal }: { signal: AbortSignal | undefined }) =>
      new Promise<string>((resolve) => {
        signal?.addEventListener('abort', () => {
          reasons.push(signal.reason);
          resolve('stopped');
        });
      });
  }

  it('aborts running calls with DisposedError and waits for them', async () => {
    const { pacer } = makePacer({ limit: 5, intervalMs: 1000 });
    const reasons: unknown[] = [];
    const a = pacer.key('a').run(abortable(reasons));
    const b = pacer.key('b').run(abortable(reasons));
    await flush();
    await pacer.dispose({ abortRunning: true });
    await expect(Promise.all([a, b])).resolves.toEqual(['stopped', 'stopped']);
    expect(reasons).toHaveLength(2);
    expect(reasons.every((r) => isPacekeeperError(r, 'ERR_DISPOSED'))).toBe(true);
  });

  it('can be asked for after a plain dispose() is already waiting', async () => {
    const { pacer } = makePacer({ limit: 5, intervalMs: 1000 });
    const reasons: unknown[] = [];
    const call = pacer.run(abortable(reasons));
    await flush();
    const first = pacer.dispose();
    await flush();
    expect(reasons).toEqual([]);
    expect(pacer.dispose({ abortRunning: true })).toBe(first);
    await first;
    await expect(call).resolves.toBe('stopped');
  });

  it('leaves running calls alone without abortRunning', async () => {
    const { pacer } = makePacer({ limit: 5, intervalMs: 1000 });
    const gate = deferred<string>();
    let signal: AbortSignal | undefined;
    const call = pacer.run((ctx) => {
      signal = ctx.signal;
      return gate.promise;
    });
    await flush();
    const disposed = pacer.dispose({ abortRunning: false });
    await flush();
    expect(signal?.aborted).toBe(false);
    gate.resolve('done');
    await disposed;
    await expect(call).resolves.toBe('done');
  });

  it('validates its options', () => {
    const { pacer } = makePacer({ limit: 1, intervalMs: 1000 });
    expect(() => pacer.dispose(5 as never)).toThrow(
      new TypeError('dispose(): expected options to be an object, received 5'),
    );
    expect(() => pacer.dispose({ abort: true } as never)).toThrow(
      new TypeError('dispose(): unknown option "abort"; known options: abortRunning'),
    );
    expect(() => pacer.dispose({ abortRunning: 'yes' } as never)).toThrow(
      new TypeError('dispose(): expected abortRunning to be a boolean, received "yes"'),
    );
    expect(() => pacer.dispose({ abortRunning: undefined })).not.toThrow();
  });
});

describe('a caller signal shared by running calls', () => {
  it('reaches every running call through one listener', async () => {
    const { pacer } = makePacer({ limit: 10, intervalMs: 1000 });
    const controller = new AbortController();
    const aborted: boolean[] = [];
    const calls = Array.from({ length: 5 }, () =>
      pacer.run(
        ({ signal }) =>
          new Promise<void>((resolve) => {
            signal?.addEventListener('abort', () => {
              aborted.push(true);
              resolve();
            });
          }),
        { signal: controller.signal },
      ),
    );
    await flush();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    controller.abort();
    await Promise.all(calls);
    expect(aborted).toHaveLength(5);
  });
});
