import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { isPacekeeperError } from '../src/errors.js';
import { deferred, flush } from './helpers/deferred.js';
import { makeLane } from './helpers/lane.js';

/** A task that rejects with the signal's reason when it aborts, like fetch. */
function abortable() {
  const seen: { signal: AbortSignal | undefined }[] = [];
  const task = ({ signal }: { signal: AbortSignal | undefined }) => {
    seen.push({ signal });
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => {
        reject(signal.reason as Error);
      });
    });
  };
  return { seen, task };
}

describe('Lane: timeoutMs', () => {
  it('aborts the signal passed to fn with a TimeoutError, counted from the start', async () => {
    const { lane, clock, events } = makeLane({ limit: 1, intervalMs: 1000 });
    void lane.run(() => undefined, undefined, 0);
    const { task } = abortable();
    const call = lane.run(task, undefined, 0, 500);
    const rejection = call.catch((error: unknown) => error);
    await clock.advance(1000); // the second call starts at 1000
    await clock.advance(499);
    expect(events.filter((e) => e.event === 'done')).toHaveLength(1);
    await clock.advance(1);
    const error = await rejection;
    expect(isPacekeeperError(error, 'ERR_TIMEOUT')).toBe(true);
    expect((error as Error).message).toBe('Call for key "k" timed out after 500 ms');
    expect(events.filter((e) => e.event === 'done').at(-1)).toMatchObject({
      result: 'rejected',
      runMs: 500,
    });
  });

  it('never changes the result: fn may ignore the abort', async () => {
    const { lane, clock } = makeLane({ limit: 1, intervalMs: 1000 });
    const gate = deferred<string>();
    let aborted = false;
    const call = lane.run(
      ({ signal }) => {
        signal?.addEventListener('abort', () => (aborted = true));
        return gate.promise;
      },
      undefined,
      0,
      100,
    );
    await clock.advance(100);
    expect(aborted).toBe(true);
    gate.resolve('late');
    await expect(call).resolves.toBe('late');
  });

  it('forwards an abort of the caller signal while running', async () => {
    const { lane } = makeLane({ limit: 1, intervalMs: 1000 });
    const controller = new AbortController();
    const { seen, task } = abortable();
    const call = lane.run(task, controller.signal, 0, 10_000);
    await flush();
    expect(seen[0]?.signal).not.toBe(controller.signal);
    controller.abort(new Error('stop'));
    await expect(call).rejects.toThrow('stop');
  });

  it('clears the timer and listener when the call settles', async () => {
    const { lane, clock } = makeLane(
      { limit: 5, intervalMs: 1000 },
      { evictIdleAfterMs: Infinity },
    );
    const controller = new AbortController();
    await lane.run(() => 'done', controller.signal, 0, 10_000);
    expect(clock.pendingTimers()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('uses an unref timer, and passes the caller signal unchanged without timeoutMs', async () => {
    const { lane, clock } = makeLane({ limit: 5, intervalMs: 1000 });
    const gate = deferred();
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    void lane.run(
      ({ signal }) => {
        received = signal;
        return gate.promise;
      },
      controller.signal,
      0,
    );
    void lane.run(() => gate.promise, undefined, 0, 1000);
    await flush();
    expect(received).toBe(controller.signal);
    expect(clock.refTimers()).toBe(0);
    expect(clock.pendingTimers()).toBe(1);
    gate.resolve();
  });
});
