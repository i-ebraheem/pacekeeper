import { readHeader, statusOf, statusSet, type Detector, type DetectorOptions } from './detect.js';

export type { Detector, DetectorOptions };

function responseOf(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  return (error as { response?: unknown }).response;
}

/**
 * Detects rate limits in axios errors: a rejection whose `response.status` is
 * in `statuses` (default `[429]`). `Retry-After` is read from
 * `response.headers` (`AxiosHeaders` or a plain object). Imports nothing from
 * axios. A 429 that your `validateStatus` accepts arrives as a fulfilled value
 * and is not seen by this detector.
 */
export function axiosDetector(options?: DetectorOptions): Detector {
  const statuses = statusSet(options, 'axiosDetector');
  return {
    isRemoteRateLimit(outcome) {
      if (outcome.ok) return false;
      const status = statusOf(responseOf(outcome.error));
      return status !== undefined && statuses.has(status);
    },
    retryAfter(outcome) {
      if (outcome.ok) return undefined;
      const headers = (responseOf(outcome.error) as { headers?: unknown } | null | undefined)
        ?.headers;
      return readHeader(headers, 'retry-after');
    },
  };
}
