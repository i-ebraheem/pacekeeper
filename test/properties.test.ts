import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Detector } from '../src/detect.js';
import { createPacer } from '../src/pacer.js';
import type { KeyOptions } from '../src/types.js';
import { flush } from './helpers/deferred.js';
import { ManualClock } from './helpers/manual-clock.js';

const KEYS = ['a', 'b', 'c'] as const;
type Key = (typeof KEYS)[number];
const EVENTS = [
  'queued',
  'started',
  'done',
  'remoteRateLimited',
  'paused',
  'resumed',
  'idle',
] as const;

type Step =
  | {
      kind: 'run';
      key: Key;
      duration: number;
      priority: number;
      ending: 'fulfil' | 'reject' | 'throw' | 'limited';
      retryAfterMs: number;
      signal: number | null;
      /** Synchronous work the caller does right after `run()`. */
      blockMs: number;
    }
  | { kind: 'abort'; signal: number }
  | { kind: 'pause'; key: Key; forMs: number }
  | { kind: 'resume'; key: Key }
  | { kind: 'clearPause'; key: Key }
  | { kind: 'clearQueue'; key: Key | null }
  | { kind: 'dispose'; abortRunning: boolean }
  | { kind: 'advance'; ms: number };

/** What a listener does when the event with this number arrives. */
interface Reaction {
  at: number;
  step: Exclude<Step, { kind: 'advance' }>;
}

const keyArb = fc.constantFrom(...KEYS);
const runArb = fc.record({
  kind: fc.constant('run' as const),
  key: keyArb,
  duration: fc.integer({ min: 0, max: 300 }),
  priority: fc.integer({ min: -1, max: 1 }),
  ending: fc.constantFrom(
    'fulfil' as const,
    'reject' as const,
    'throw' as const,
    'limited' as const,
  ),
  retryAfterMs: fc.integer({ min: 0, max: 400 }),
  signal: fc.option(fc.integer({ min: 0, max: 1 }), { nil: null }),
  blockMs: fc.oneof({ weight: 4, arbitrary: fc.constant(0) }, fc.integer({ min: 1, max: 80 })),
});
const actionArbs = [
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('abort' as const),
      signal: fc.integer({ min: 0, max: 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('pause' as const),
      key: keyArb,
      forMs: fc.integer({ min: 1, max: 400 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('resume' as const), key: keyArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('clearPause' as const), key: keyArb }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('clearQueue' as const),
      key: fc.option(keyArb, { nil: null }),
    }),
  },
] as const;
const stepArb: fc.Arbitrary<Step> = fc.oneof({ weight: 8, arbitrary: runArb }, ...actionArbs, {
  weight: 4,
  arbitrary: fc.record({
    kind: fc.constant('advance' as const),
    ms: fc.integer({ min: 0, max: 250 }),
  }),
});

const reactionArb: fc.Arbitrary<Reaction> = fc.record({
  at: fc.integer({ min: 0, max: 60 }),
  step: fc.oneof({ weight: 3, arbitrary: runArb }, ...actionArbs, {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('dispose' as const), abortRunning: fc.boolean() }),
  }),
});

const configArb = fc.record({
  limit: fc.integer({ min: 1, max: 4 }),
  intervalMs: fc.integer({ min: 10, max: 200 }),
  maxConcurrent: fc.constantFrom(1, 2, 3, Infinity),
  pauseOnRetryAfter: fc.boolean(),
  maxRetryAfterMs: fc.integer({ min: 0, max: 300 }),
  maxQueueSize: fc.constantFrom(0, 1, 3, Infinity, Infinity),
  overflow: fc.constantFrom('reject' as const, 'drop-oldest' as const),
});

interface Limited {
  limited: true;
  retryAfterMs: number;
}

const detector: Detector = {
  isRemoteRateLimit: (o) => o.ok && (o.value as Partial<Limited> | null)?.limited === true,
  retryAfter: (o) => (o.ok ? (o.value as Limited).retryAfterMs : undefined),
};

interface Submitted {
  id: number;
  key: Key;
  priority: number;
  submittedAt: number;
  /** Submitted by a listener, perhaps in the middle of another `run()`. */
  nested: boolean;
  ranAt: number | null;
  settled: number;
  outcome: { ok: boolean; value: unknown } | null;
  expectedValue: unknown;
  ownError: Error;
}

/** The most `times` in any window of `intervalMs`. `times` is ascending. */
function mostInWindow(times: readonly number[], intervalMs: number): number {
  return Math.max(0, ...times.map((t) => times.filter((s) => s >= t && s < t + intervalMs).length));
}

async function runProgram(
  config: KeyOptions,
  steps: readonly Step[],
  reactions: readonly Reaction[],
): Promise<void> {
  const clock = new ManualClock();
  const pacer = createPacer({ ...config, detector, evictIdleAfterMs: 50 }, clock);
  const handles = { a: pacer.key('a'), b: pacer.key('b'), c: pacer.key('c') };
  const maxConcurrent = config.maxConcurrent ?? Infinity;
  const maxQueueSize = config.maxQueueSize ?? Infinity;
  /** When each function really began. */
  const began = new Map<Key, number[]>(KEYS.map((k) => [k, []]));
  const ranOrder = new Map<string, number[]>();
  const calls: Submitted[] = [];
  let controllers = [new AbortController(), new AbortController()];
  let disposed: Promise<void> | undefined;

  // Listener errors are caught by the pacer, so collect violations and assert later.
  const violations: string[] = [];
  const pausedKeys = new Set<string>();
  /** Per key, calls reported as queued but not yet as done. */
  const open = new Map<string, number>();
  const count = (key: string, change: number) => open.set(key, (open.get(key) ?? 0) + change);
  pacer.on('paused', (e) => pausedKeys.add(e.key));
  pacer.on('resumed', (e) => pausedKeys.delete(e.key));
  pacer.on('error', (e) => violations.push(`error event: ${String(e.error)}`));
  pacer.on('queued', (e) => count(e.key, 1));
  pacer.on('idle', (e) => {
    if (open.get(e.key) !== 0) violations.push(`idle with open calls: ${e.key}`);
  });
  pacer.on('started', (e) => {
    if (e.inFlight > maxConcurrent) violations.push(`inFlight ${String(e.inFlight)}`);
    if (pausedKeys.has(e.key)) violations.push(`started while paused: ${e.key}`);
    if (disposed !== undefined) violations.push(`started after dispose: ${e.key}`);
  });
  pacer.on('done', (e) => {
    count(e.key, -1);
    const ran = e.result === 'fulfilled' || e.result === 'rejected';
    if (ran !== (e.runMs !== null)) violations.push(`${e.result} with runMs ${String(e.runMs)}`);
    if (e.waitMs < 0 || (e.runMs ?? 0) < 0) violations.push('negative duration');
  });

  const act = (step: Exclude<Step, { kind: 'advance' }>, nested: boolean): void => {
    switch (step.kind) {
      case 'run': {
        const id = calls.length;
        const ownError = new Error(`call ${String(id)}`);
        const value =
          step.ending === 'limited' ? { limited: true, retryAfterMs: step.retryAfterMs, id } : id;
        const call: Submitted = {
          id,
          key: step.key,
          priority: step.priority,
          submittedAt: clock.now(),
          nested,
          ranAt: null,
          settled: 0,
          outcome: null,
          expectedValue: value,
          ownError,
        };
        calls.push(call);
        const signal = step.signal === null ? undefined : controllers[step.signal]?.signal;
        const promise = handles[step.key].run(
          () => {
            if (call.ranAt !== null) violations.push(`call ${String(id)} ran twice`);
            call.ranAt = clock.now();
            began.get(step.key)?.push(call.ranAt);
            const group = `${step.key}/${String(step.priority)}`;
            if (!nested) ranOrder.set(group, [...(ranOrder.get(group) ?? []), id]);
            if (step.ending === 'throw') throw ownError;
            return new Promise((resolve, reject) => {
              clock.setTimer(
                () => {
                  if (step.ending === 'reject') reject(ownError);
                  else resolve(value);
                },
                step.duration,
                { ref: false },
              );
            });
          },
          signal === undefined ? { priority: step.priority } : { priority: step.priority, signal },
        );
        promise.then(
          (v: unknown) => {
            call.settled++;
            call.outcome = { ok: true, value: v };
          },
          (e: unknown) => {
            call.settled++;
            call.outcome = { ok: false, value: e };
          },
        );
        clock.block(step.blockMs);
        break;
      }
      case 'abort': {
        const controller = controllers[step.signal];
        controllers = controllers.map((c) => (c === controller ? new AbortController() : c));
        controller?.abort(new Error(`abort ${String(step.signal)}`));
        break;
      }
      case 'pause':
        handles[step.key].pause({ forMs: step.forMs });
        break;
      case 'resume':
        handles[step.key].resume();
        break;
      case 'clearPause':
        handles[step.key].clearPause();
        break;
      case 'clearQueue':
        (step.key === null ? pacer : handles[step.key]).clearQueue();
        break;
      case 'dispose': {
        // Set before the call: dispose() emits events, and a listener may dispose again.
        disposed ??= Promise.resolve();
        disposed = pacer.dispose({ abortRunning: step.abortRunning });
        break;
      }
    }
  };

  // Registered last, so every check above has seen an event before a reaction to it.
  let eventNumber = 0;
  const react = (): void => {
    const n = eventNumber++;
    for (const { at, step } of reactions) if (at === n) act(step, true);
  };
  for (const event of EVENTS) pacer.on(event, react);

  const checkAfterStep = () => {
    for (const key of KEYS) {
      const s = handles[key].stats();
      expect(s.inFlight).toBeLessThanOrEqual(maxConcurrent);
      // One call may wait at size 0: it could start, until a listener paused the key.
      expect(s.queued).toBeLessThanOrEqual(Math.max(1, maxQueueSize));
      // No idle gap: if calls wait while nothing else blocks them, the window must be full.
      if (s.queued > 0 && !s.paused && s.inFlight < maxConcurrent) {
        expect(s.startsInWindow).toBe(config.limit);
      }
    }
  };

  for (const step of steps) {
    if (step.kind === 'advance') await clock.advance(step.ms);
    else act(step, false);
    await clock.advance(0); // run what became due while the event loop was blocked
    checkAfterStep();
  }

  act({ kind: 'dispose', abortRunning: false }, false);
  // Let every running fn finish (durations are at most 300 ms).
  await clock.advance(1000);
  await disposed;
  await flush();
  expect(clock.pendingTimers()).toBe(0);
  expect(violations).toEqual([]);
  // Every accepted call is reported as done exactly once.
  expect([...open.values()].filter((n) => n !== 0)).toEqual([]);

  for (const call of calls) {
    // Every promise settled exactly once, with its own call's outcome.
    expect(call.settled).toBe(1);
    const { outcome } = call;
    if (outcome?.ok === true) {
      expect(call.ranAt).not.toBeNull();
      expect(outcome.value).toBe(call.expectedValue);
    } else if (call.ranAt !== null) {
      expect(outcome?.value).toBe(call.ownError);
    }
    // No call starts before it was submitted.
    if (call.ranAt !== null) expect(call.ranAt).toBeGreaterThanOrEqual(call.submittedAt);
  }

  // No window of intervalMs holds more than limit starts per key.
  for (const times of began.values()) {
    expect(mostInWindow(times, config.intervalMs)).toBeLessThanOrEqual(config.limit);
  }

  // Within one key and one priority, calls start in submission order.
  for (const ids of ranOrder.values()) {
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
  }
}

const seed = process.env['FC_SEED'] === undefined ? undefined : Number(process.env['FC_SEED']);
const parameters = { numRuns: 200, ...(seed === undefined ? {} : { seed }) };
const stepsArb = fc.array(stepArb, { maxLength: 60 });

describe('properties', () => {
  it('holds every invariant for random programs', async () => {
    await fc.assert(
      fc.asyncProperty(configArb, stepsArb, (config, steps) => runProgram(config, steps, [])),
      parameters,
    );
  }, 60_000);

  it('holds every invariant when listeners call back into the pacer', async () => {
    const reactionsArb = fc.array(reactionArb, { minLength: 1, maxLength: 8 });
    await fc.assert(fc.asyncProperty(configArb, stepsArb, reactionsArb, runProgram), parameters);
  }, 60_000);
});
