import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Detector } from '../src/detect.js';
import { createPacer } from '../src/pacer.js';
import type { KeyOptions, PacerEvents } from '../src/types.js';
import { flush } from './helpers/deferred.js';
import { ManualClock } from './helpers/manual-clock.js';

const KEYS = ['a', 'b', 'c'] as const;
type Key = (typeof KEYS)[number];

type Step =
  | {
      kind: 'run';
      key: Key;
      duration: number;
      priority: number;
      ending: 'fulfil' | 'reject' | 'throw' | 'limited';
      retryAfterMs: number;
      signal: number | null;
    }
  | { kind: 'abort'; signal: number }
  | { kind: 'pause'; key: Key; forMs: number }
  | { kind: 'resume'; key: Key }
  | { kind: 'clearPause'; key: Key }
  | { kind: 'advance'; ms: number };

const keyArb = fc.constantFrom(...KEYS);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('run' as const),
      key: keyArb,
      duration: fc.integer({ min: 0, max: 300 }),
      priority: fc.integer({ min: -1, max: 1 }),
      ending: fc.constantFrom('fulfil', 'reject', 'throw', 'limited'),
      retryAfterMs: fc.integer({ min: 0, max: 400 }),
      signal: fc.option(fc.integer({ min: 0, max: 1 }), { nil: null }),
    }),
  },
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
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('advance' as const),
      ms: fc.integer({ min: 0, max: 250 }),
    }),
  },
);

const configArb = fc.record({
  limit: fc.integer({ min: 1, max: 4 }),
  intervalMs: fc.integer({ min: 10, max: 200 }),
  maxConcurrent: fc.constantFrom(1, 2, 3, Infinity),
  pauseOnRetryAfter: fc.boolean(),
  maxRetryAfterMs: fc.integer({ min: 0, max: 300 }),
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
  ranAt: number | null;
  settled: number;
  outcome: { ok: boolean; value: unknown } | null;
  expectedValue: unknown;
  ownError: Error;
}

async function runProgram(config: KeyOptions, steps: Step[]): Promise<void> {
  const clock = new ManualClock();
  const pacer = createPacer({ ...config, detector, evictIdleAfterMs: 50 }, clock);
  const maxConcurrent = config.maxConcurrent ?? Infinity;
  const starts = new Map<Key, number[]>(KEYS.map((k) => [k, []]));
  const ranOrder = new Map<string, number[]>();
  const calls: Submitted[] = [];
  let controllers = [new AbortController(), new AbortController()];

  const pausedKeys = new Set<string>();
  pacer.on('paused', (e) => pausedKeys.add(e.key));
  pacer.on('resumed', (e) => pausedKeys.delete(e.key));
  // Listener errors are caught by the pacer, so collect violations and assert later.
  const violations: string[] = [];
  pacer.on('error', (e) => violations.push(`error event: ${String(e.error)}`));
  pacer.on('started', (e: PacerEvents['started']) => {
    starts.get(e.key as Key)?.push(clock.now());
    if (e.inFlight > maxConcurrent) violations.push(`inFlight ${String(e.inFlight)}`);
    // Nothing starts while its key is paused.
    if (pausedKeys.has(e.key)) violations.push(`started while paused: ${e.key}`);
  });

  const checkAfterStep = () => {
    for (const key of KEYS) {
      const s = pacer.key(key).stats();
      expect(s.inFlight).toBeLessThanOrEqual(maxConcurrent);
      // No idle gap: if calls wait while nothing else blocks them, the window must be full.
      if (s.queued > 0 && !s.paused && s.inFlight < maxConcurrent) {
        expect(s.startsInWindow).toBe(config.limit);
      }
    }
  };

  for (const step of steps) {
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
          ranAt: null,
          settled: 0,
          outcome: null,
          expectedValue: value,
          ownError,
        };
        calls.push(call);
        const signal = step.signal === null ? undefined : controllers[step.signal]?.signal;
        const promise = pacer.key(step.key).run(
          () => {
            call.ranAt = clock.now();
            const group = `${step.key}/${String(step.priority)}`;
            ranOrder.set(group, [...(ranOrder.get(group) ?? []), id]);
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
        break;
      }
      case 'abort':
        controllers[step.signal]?.abort(new Error(`abort ${String(step.signal)}`));
        controllers = controllers.map((c) => (c.signal.aborted ? new AbortController() : c));
        break;
      case 'pause':
        pacer.key(step.key).pause({ forMs: step.forMs });
        break;
      case 'resume':
        pacer.key(step.key).resume();
        break;
      case 'clearPause':
        pacer.key(step.key).clearPause();
        break;
      case 'advance':
        await clock.advance(step.ms);
        break;
    }
    await flush();
    checkAfterStep();
  }

  const disposed = pacer.dispose();
  // Let every running fn finish (durations are at most 300 ms).
  await clock.advance(1000);
  await disposed;
  await flush();
  expect(clock.pendingTimers()).toBe(0);
  expect(violations).toEqual([]);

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
  for (const times of starts.values()) {
    for (const t of times) {
      const inWindow = times.filter((s) => s >= t && s < t + config.intervalMs).length;
      expect(inWindow).toBeLessThanOrEqual(config.limit);
    }
  }

  // Within one key and one priority, calls start in submission order.
  for (const ids of ranOrder.values()) {
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
  }
}

const seed = process.env['FC_SEED'] === undefined ? undefined : Number(process.env['FC_SEED']);

describe('properties', () => {
  it('holds every invariant for random programs', async () => {
    await fc.assert(
      fc.asyncProperty(configArb, fc.array(stepArb, { maxLength: 60 }), async (config, steps) => {
        await runProgram(config, steps);
      }),
      { numRuns: 200, ...(seed === undefined ? {} : { seed }) },
    );
  }, 60_000);
});
