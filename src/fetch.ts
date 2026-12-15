import {
  quotaResetMs,
  readHeader,
  statusOf,
  statusSet,
  type Detector,
  type DetectorOptions,
} from './detect.js';

export type { Detector, DetectorOptions };

/**
 * Detects rate limits in `fetch` responses. `fetch` resolves on a 429, so
 * this looks at fulfilled values: a `Response`-like object whose `status` is
 * in `statuses` (default `[429]`). `Retry-After` is read from its headers.
 * With `pauseOnQuotaExhausted`, the rate-limit headers of every response are
 * read too (see the README).
 */
export function fetchDetector(options?: DetectorOptions): Detector {
  const statuses = statusSet(options, 'fetchDetector');
  return {
    isRemoteRateLimit(outcome) {
      if (!outcome.ok) return false;
      const status = statusOf(outcome.value);
      return status !== undefined && statuses.has(status);
    },
    retryAfter(outcome) {
      if (!outcome.ok) return undefined;
      const headers = (outcome.value as { headers?: unknown } | null)?.headers;
      return readHeader(headers, 'retry-after');
    },
    quotaExhaustedFor(outcome, wallNow) {
      if (!outcome.ok) return null;
      return quotaResetMs((outcome.value as { headers?: unknown } | null)?.headers, wallNow);
    },
  };
}
