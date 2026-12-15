// Pace 20 fetch requests per host: at most 5 starts in any 200 ms, and pause
// the host when the server answers 429 with Retry-After.
import { Pacer } from '@iebraheem/pacekeeper';
import { fetchDetector } from '@iebraheem/pacekeeper/fetch';

export interface ExampleResult {
  /** When the pacer started each call, in ms since the example began. */
  starts: number[];
  /** When the pacer saw the 429, or null. */
  limitedAt: number | null;
  statuses: number[];
}

export async function main(baseUrl: string): Promise<ExampleResult> {
  const pacer = new Pacer({
    limit: 5,
    intervalMs: 200,
    pauseOnRetryAfter: true,
    detector: fetchDetector(),
  });
  const t0 = performance.now();
  const starts: number[] = [];
  let limitedAt: number | null = null;
  pacer.on('started', () => starts.push(performance.now() - t0));
  pacer.on('remoteRateLimited', ({ key, retryAfterMs }) => {
    limitedAt = performance.now() - t0;
    console.log(`${key} asked us to wait ${String(retryAfterMs)} ms`);
  });

  const host = pacer.key(new URL(baseUrl).host);
  const statuses = await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      // fetch resolves on a 429, so return the Response itself: the detector
      // inspects the value fn resolves with.
      const response = await host.run(({ signal }) =>
        fetch(`${baseUrl}/items/${String(i)}`, { signal: signal ?? null }),
      );
      await response.arrayBuffer();
      return response.status;
    }),
  );

  await pacer.dispose();
  return { starts, limitedAt, statuses };
}
