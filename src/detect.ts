/** How a call ended: the value it fulfilled with, or the error it rejected with. */
export type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/** Decides whether a call's outcome means the remote service rate-limited us. */
export interface Detector {
  isRemoteRateLimit(outcome: Outcome): boolean;
  /**
   * How long the service asked us to wait: milliseconds as a number, or the
   * raw `Retry-After` header value (seconds or HTTP-date) as a string.
   * Anything else means "no delay given".
   */
  retryAfter?(outcome: Outcome): number | string | null | undefined;
  /**
   * Called for every settled call on a key with `pauseOnQuotaExhausted`.
   * When the response shows that no requests are left in the server's
   * quota, return the time until the quota resets, in milliseconds.
   * Anything else means "requests left, or unknown". `wallNow` is the
   * current wall-clock time in epoch milliseconds.
   */
  quotaExhaustedFor?(outcome: Outcome, wallNow: number): number | null | undefined;
}

const DAY_SHORT = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const DAY_LONG = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = `(${MONTHS.join('|')})`;
const TIME = '(\\d{2}):(\\d{2}):(\\d{2})';

// RFC 9110 §5.6.7. Case-sensitive, fixed patterns.
const IMF_FIXDATE = new RegExp(`^${DAY_SHORT}, (\\d{2}) ${MONTH} (\\d{4}) ${TIME} GMT$`);
const RFC850_DATE = new RegExp(`^${DAY_LONG}, (\\d{2})-${MONTH}-(\\d{2}) ${TIME} GMT$`);
const ASCTIME_DATE = new RegExp(`^${DAY_SHORT} ${MONTH} ( \\d|\\d{2}) ${TIME} (\\d{4})$`);
const DELAY_SECONDS = /^[0-9]+$/;

interface DateFields {
  year: number;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
}

/** Epoch ms for the fields, or null when a field is out of range or the day does not exist. */
function toEpoch(f: DateFields): number | null {
  const month = MONTHS.indexOf(f.month);
  const day = Number(f.day.trim());
  const hour = Number(f.hour);
  const minute = Number(f.minute);
  const second = Number(f.second);
  if (hour > 23 || minute > 59 || second > 60) return null;
  const date = new Date(0);
  date.setUTCFullYear(f.year, month, day);
  if (
    date.getUTCFullYear() !== f.year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.getTime() + ((hour * 60 + minute) * 60 + second) * 1000;
}

/** Year for an rfc850 two-digit year (RFC 9110 §5.6.7 "more than 50 years in the future" rule). */
function expandTwoDigitYear(yy: number, wallNow: number): number {
  const currentYear = new Date(wallNow).getUTCFullYear();
  let year = currentYear - (currentYear % 100) + yy;
  if (year - currentYear > 50) year -= 100;
  return year;
}

function parseHttpDate(value: string, wallNow: number): number | null {
  let m = IMF_FIXDATE.exec(value);
  if (m !== null) {
    const [, day = '', month = '', year = '', hour = '', minute = '', second = ''] = m;
    return toEpoch({ year: Number(year), month, day, hour, minute, second });
  }
  m = RFC850_DATE.exec(value);
  if (m !== null) {
    const [, day = '', month = '', yy = '', hour = '', minute = '', second = ''] = m;
    const year = expandTwoDigitYear(Number(yy), wallNow);
    return toEpoch({ year, month, day, hour, minute, second });
  }
  m = ASCTIME_DATE.exec(value);
  if (m !== null) {
    const [, month = '', day = '', hour = '', minute = '', second = '', year = ''] = m;
    return toEpoch({ year: Number(year), month, day, hour, minute, second });
  }
  return null;
}

/**
 * Parse a `Retry-After` header value (RFC 9110 §10.2.3) into a delay in
 * milliseconds. A date in the past gives 0. Returns null for anything invalid.
 */
export function parseRetryAfter(value: string, wallNow: number): number | null {
  const trimmed = value.replace(/^[ \t]+|[ \t]+$/g, '');
  if (DELAY_SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : null;
  }
  const at = parseHttpDate(trimmed, wallNow);
  return at === null ? null : Math.max(0, at - wallNow);
}

/** Turn a detector's `retryAfter` result into milliseconds, or null for "no delay given". */
export function resolveRetryAfterMs(raw: unknown, wallNow: number): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string') return parseRetryAfter(raw, wallNow);
  return null;
}

/**
 * Read a header from a `Headers`-like object (`get()`, e.g. fetch `Headers`
 * or axios `AxiosHeaders`) or a plain object (case-insensitive keys).
 */
export function readHeader(headers: unknown, name: string): string | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined;
  const getter = (headers as { get?: unknown }).get;
  let value: unknown;
  if (typeof getter === 'function') {
    value = (getter as (this: unknown, key: string) => unknown).call(headers, name);
  } else {
    const lower = name.toLowerCase();
    for (const [key, v] of Object.entries(headers)) {
      if (key.toLowerCase() === lower) {
        value = v;
        break;
      }
    }
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(String).join(', ');
  return undefined;
}

const INTEGER = /^[0-9]+$/;
const SECONDS = /^[0-9]+(?:\.[0-9]+)?$/;
/** Reset values at or above this are epoch seconds, not a delay (2001-09-09). */
const EPOCH_SECONDS_FROM = 1e9;

function header(headers: unknown, name: string): string | undefined {
  return readHeader(headers, name)?.trim();
}

/**
 * Time until the quota resets, from a `RateLimit` structured header
 * (`"default";r=0;t=30`, IETF draft): the longest `t` among policies with
 * `r=0`.
 */
function fromRateLimitField(value: string): number | null {
  let longest: number | null = null;
  for (const item of value.split(',')) {
    let remaining: string | undefined;
    let reset: string | undefined;
    for (const param of item.split(';').slice(1)) {
      const [name = '', raw = ''] = param.split('=', 2).map((part) => part.trim());
      if (name === 'r') remaining = raw;
      else if (name === 't') reset = raw;
    }
    if (remaining === '0' && reset !== undefined && INTEGER.test(reset)) {
      longest = Math.max(longest ?? 0, Number(reset) * 1000);
    }
  }
  return longest;
}

/**
 * Read rate-limit headers and return the milliseconds until the quota resets
 * when no requests are left, or null. Understands, in this order:
 * - `RateLimit: "policy";r=0;t=30` (current IETF draft),
 * - `RateLimit-Remaining` with `RateLimit-Reset` (delay in seconds),
 * - `X-RateLimit-Remaining` with `X-RateLimit-Reset-After` (delay in
 *   seconds) or `X-RateLimit-Reset` (epoch seconds when at least 1e9,
 *   otherwise a delay in seconds).
 */
export function quotaResetMs(headers: unknown, wallNow: number): number | null {
  const field = header(headers, 'ratelimit');
  let ms: number | null = null;
  if (field !== undefined) {
    ms = fromRateLimitField(field);
  } else if (header(headers, 'ratelimit-remaining') !== undefined) {
    const reset = header(headers, 'ratelimit-reset') ?? '';
    if (header(headers, 'ratelimit-remaining') === '0' && SECONDS.test(reset)) {
      ms = Number(reset) * 1000;
    }
  } else if (header(headers, 'x-ratelimit-remaining') === '0') {
    const after = header(headers, 'x-ratelimit-reset-after') ?? '';
    const reset = header(headers, 'x-ratelimit-reset') ?? '';
    if (SECONDS.test(after)) {
      ms = Number(after) * 1000;
    } else if (SECONDS.test(reset)) {
      const n = Number(reset);
      ms = n >= EPOCH_SECONDS_FROM ? n * 1000 - wallNow : n * 1000;
    }
  }
  return ms !== null && Number.isFinite(ms) && ms > 0 ? ms : null;
}

export interface DetectorOptions {
  /** HTTP statuses that mean "rate limited". Default `[429]`. */
  statuses?: readonly number[] | undefined;
}

/** Validate detector options and return the status set. */
export function statusSet(options: DetectorOptions | undefined, name: string): Set<number> {
  const raw: unknown = options; // JS callers may pass anything
  if (raw !== undefined) {
    if (typeof raw !== 'object' || raw === null) {
      throw new TypeError(`${name}: expected options to be an object`);
    }
    const unknown = Object.keys(raw).find((key) => key !== 'statuses');
    if (unknown !== undefined) {
      throw new TypeError(
        `${name}: unknown option ${JSON.stringify(unknown)}; known options: statuses`,
      );
    }
  }
  const statuses: unknown = options?.statuses ?? [429];
  if (!Array.isArray(statuses) || !statuses.every((s) => Number.isInteger(s))) {
    throw new TypeError(`${name}: expected statuses to be an array of integers`);
  }
  return new Set(statuses as number[]);
}

/** An object with a numeric `status`, read structurally. */
export function statusOf(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const status = (value as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}
