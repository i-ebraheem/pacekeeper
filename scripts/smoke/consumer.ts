// Typechecked by run.mjs against the packed package, as both CommonJS
// (consumer.ts) and ES module (consumer.mts) code, with strict settings,
// exactOptionalPropertyTypes, lib ES2022 + DOM, no @types/node and no
// skipLibCheck. Never executed.
import {
  isPacekeeperError,
  Pacer,
  type PacerOptions,
  type RunOptions,
} from '@iebraheem/pacekeeper';
import { axiosDetector } from '@iebraheem/pacekeeper/axios';
import { fetchDetector } from '@iebraheem/pacekeeper/fetch';

declare const signal: AbortSignal | undefined;
declare const maxConcurrent: number | undefined;

// Optional options accept undefined.
const options: PacerOptions = {
  limit: 10,
  intervalMs: 1000,
  maxConcurrent,
  detector: fetchDetector({ statuses: undefined }),
  pauseOnRetryAfter: true,
  fallbackPauseMs: 5000,
  pauseOnQuotaExhausted: true,
};
const runOptions: RunOptions = { signal, priority: undefined };

export async function consumer(): Promise<number> {
  // `await using` needs Symbol.asyncDispose from the package's declarations.
  await using pacer = new Pacer(options);
  const other = new Pacer({ limit: 1, intervalMs: 1, detector: axiosDetector() });
  await other.dispose({ abortRunning: true });
  try {
    const api = pacer.key('api.example.com');
    const length = api.wrap((text: string) => text.length, { priority: undefined });
    const n: number = await length('abc');
    const timed = await api.run(({ signal: s }) => (s ? 1 : 2), { ...runOptions, timeoutMs: 500 });
    return n + timed;
  } catch (error) {
    if (isPacekeeperError(error, 'ERR_QUEUE_FULL') || isPacekeeperError(error, 'ERR_TIMEOUT')) {
      return 0;
    }
    throw error;
  }
}
