import { createPacer } from '../../src/pacer.js';
import type { PacerEvents, PacerOptions } from '../../src/types.js';
import { ManualClock } from './manual-clock.js';

export function makePacer(options: PacerOptions, clock = new ManualClock()) {
  const pacer = createPacer(options, clock);
  const events: { event: keyof PacerEvents; payload: PacerEvents[keyof PacerEvents] }[] = [];
  for (const event of [
    'queued',
    'started',
    'done',
    'remoteRateLimited',
    'paused',
    'resumed',
    'idle',
    'error',
  ] as const) {
    pacer.on(event, (payload) => events.push({ event, payload }));
  }
  return { pacer, clock, events };
}
