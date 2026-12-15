// The same as examples/fetch.ts with axios, which rejects on a 429.
import { Pacer } from '@iebraheem/pacekeeper';
import { axiosDetector } from '@iebraheem/pacekeeper/axios';
import axios from 'axios';
import type { ExampleResult } from './fetch.js';

export async function main(baseUrl: string): Promise<ExampleResult> {
  const pacer = new Pacer({
    limit: 5,
    intervalMs: 200,
    pauseOnRetryAfter: true,
    detector: axiosDetector(),
  });
  const t0 = performance.now();
  const starts: number[] = [];
  let limitedAt: number | null = null;
  pacer.on('started', () => starts.push(performance.now() - t0));
  pacer.on('remoteRateLimited', () => {
    limitedAt = performance.now() - t0;
  });

  const host = pacer.key(new URL(baseUrl).host);
  const statuses = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      host
        .run(({ signal }) =>
          axios.get<string>(`${baseUrl}/items/${String(i)}`, signal ? { signal } : {}),
        )
        .then(
          (response) => response.status,
          // The pacer passes the axios error through unchanged; it never retries.
          (error: unknown) => (axios.isAxiosError(error) ? (error.response?.status ?? 0) : 0),
        ),
    ),
  );

  await pacer.dispose();
  return { starts, limitedAt, statuses };
}
