import { Lane } from '../../src/lane.js';
import { resolveKeyOptions } from '../../src/options.js';
import type { KeyOptions, PacerEvents } from '../../src/types.js';
import { ManualClock } from './manual-clock.js';

export type LoggedEvent = {
  [E in keyof PacerEvents]: { event: E; at: number } & PacerEvents[E];
}[keyof PacerEvents];

export interface LaneHarness {
  lane: Lane;
  clock: ManualClock;
  events: LoggedEvent[];
  names: () => string[];
  evicted: () => boolean;
}

export function makeLane(
  options: Partial<KeyOptions> & Pick<KeyOptions, 'limit' | 'intervalMs'>,
  extra: {
    key?: string;
    evictIdleAfterMs?: number;
    evictable?: boolean;
    clock?: ManualClock;
    /** Runs inside the lane's `emit`, like a listener. It may call back into the lane. */
    onEvent?: (event: LoggedEvent, lane: Lane) => void;
  } = {},
): LaneHarness {
  const clock = extra.clock ?? new ManualClock();
  const events: LoggedEvent[] = [];
  let evicted = false;
  const lane: Lane = new Lane({
    key: extra.key ?? 'k',
    options: resolveKeyOptions(options, undefined, extra.key ?? 'k'),
    clock,
    emit: (event, payload) => {
      const logged = { event, at: clock.now(), ...payload } as LoggedEvent;
      events.push(logged);
      extra.onEvent?.(logged, lane);
    },
    onEvictable: () => {
      evicted = true;
    },
    evictIdleAfterMs: extra.evictIdleAfterMs ?? Infinity,
    evictable: extra.evictable ?? true,
  });
  return {
    lane,
    clock,
    events,
    names: () => events.map((e) => e.event),
    evicted: () => evicted,
  };
}

/** Start times (clock.now()) at which `fn` actually ran, per call label. */
export function recorder(clock: ManualClock) {
  const starts: { label: string; at: number }[] = [];
  const task =
    <T>(label: string, value?: T) =>
    () => {
      starts.push({ label, at: clock.now() });
      return value as T;
    };
  return { starts, task };
}
