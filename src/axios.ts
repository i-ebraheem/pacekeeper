import {
  quotaResetMs,
  readHeader,
  statusOf,
  statusSet,
  type Detector,
  type DetectorOptions,
} from './detect.js';

export type { Detector, DetectorOptions };

function responseOf(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  return (error as { response?: unknown }).response;
}

function headersOf(response: unknown): unknown {
  if (typeof response !== 'object' || response === null) return undefined;
  return (response as { headers?: unknown }).headers;
}

/**
 * Detects rate limits in axios errors: a rejection whose `response.status` is
 * in `statuses` (default `[429]`). `Retry-After` is read from
 * `response.headers` (`AxiosHeaders` or a plain object). Imports nothing from
 * axios. A 429 that your `validateStatus` accepts arrives as a fulfilled value
 * and is not seen by this detector. With `pauseOnQuotaExhausted`, the
 * rate-limit headers of every response (fulfilled or in an error) are read
 * too (see the README).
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
      return readHeader(headersOf(responseOf(outcome.error)), 'retry-after');
    },
    quotaExhaustedFor(outcome, wallNow) {
      const response = outcome.ok ? outcome.value : responseOf(outcome.error);
      return quotaResetMs(headersOf(response), wallNow);
    },
  };
}
