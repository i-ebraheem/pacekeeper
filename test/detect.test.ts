import { describe, expect, it } from 'vitest';
import { parseRetryAfter, readHeader, resolveRetryAfterMs } from '../src/detect.js';

// 2026-01-01T00:00:00Z, a Thursday.
const NOW = Date.UTC(2026, 0, 1);

describe('parseRetryAfter: delay-seconds', () => {
  it('converts seconds to milliseconds (ported: "30" -> 30 000)', () => {
    expect(parseRetryAfter('30', NOW)).toBe(30_000);
    expect(parseRetryAfter('0', NOW)).toBe(0);
  });

  it('trims spaces and tabs', () => {
    expect(parseRetryAfter(' 30 ', NOW)).toBe(30_000);
    expect(parseRetryAfter('\t5\t', NOW)).toBe(5_000);
  });

  it.each(['-5', '1.5', '0x10', '1e3', '', ' ', '+3', '9'.repeat(400), 'soon', '30s'])(
    'ignores %j',
    (value) => {
      expect(parseRetryAfter(value, NOW)).toBeNull();
    },
  );

  it('ignores a value above the safe integer range', () => {
    expect(parseRetryAfter('9007199254740993', NOW)).toBeNull();
    expect(parseRetryAfter('9007199254740991', NOW)).toBe(9007199254740991 * 1000);
  });
});

describe('parseRetryAfter: HTTP-date', () => {
  it('IMF-fixdate in the future (ported)', () => {
    const at = new Date(NOW + 45_000).toUTCString();
    expect(at).toBe('Thu, 01 Jan 2026 00:00:45 GMT');
    expect(parseRetryAfter(at, NOW)).toBe(45_000);
  });

  it('IMF-fixdate in the past gives 0 (the reference returned null)', () => {
    const at = new Date(NOW - 60_000).toUTCString();
    expect(parseRetryAfter(at, NOW)).toBe(0);
  });

  it('rfc850-date', () => {
    expect(parseRetryAfter('Thursday, 01-Jan-26 00:01:00 GMT', NOW)).toBe(60_000);
  });

  it('rfc850 two-digit year more than 50 years ahead means the past century', () => {
    // 2077 is 51 years ahead of 2026, so "77" is 1977 (in the past -> 0).
    expect(parseRetryAfter('Saturday, 01-Jan-77 00:00:00 GMT', NOW)).toBe(0);
    // 2076 is exactly 50 years ahead, so "76" stays 2076.
    expect(parseRetryAfter('Wednesday, 01-Jan-76 00:00:00 GMT', NOW)).toBe(
      Date.UTC(2076, 0, 1) - NOW,
    );
  });

  it('asctime-date, with one- and two-digit days', () => {
    expect(parseRetryAfter('Thu Jan  1 00:00:10 2026', NOW)).toBe(10_000);
    expect(parseRetryAfter('Sat Jan 10 00:00:00 2026', NOW)).toBe(9 * 86_400_000);
  });

  it('day names are checked for spelling, not against the date', () => {
    expect(parseRetryAfter('Mon, 01 Jan 2026 00:00:05 GMT', NOW)).toBe(5_000);
    expect(parseRetryAfter('Xyz, 01 Jan 2026 00:00:05 GMT', NOW)).toBeNull();
  });

  it('accepts second 60', () => {
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:60 GMT', NOW)).toBe(60_000);
  });

  it.each([
    'thu, 01 Jan 2026 00:00:05 GMT', // lowercase day
    'Thu, 01 jan 2026 00:00:05 GMT', // lowercase month
    'Mon, 31 Nov 2026 00:00:00 GMT', // 31 November
    'Thu, 29 Feb 2026 00:00:00 GMT', // not a leap year
    'Thu, 01 Jan 2026 24:00:00 GMT', // hour 24
    'Thu, 01 Jan 2026 00:60:00 GMT', // minute 60
    'Thu, 01 Jan 2026 00:00:61 GMT', // second 61
    'Thu, 1 Jan 2026 00:00:05 GMT', // one-digit day in IMF-fixdate
    'Thu, 01 Jan 2026 00:00:05 UTC', // wrong zone
    'Thu,  01 Jan 2026 00:00:05 GMT', // extra space
    '2026-01-01T00:00:05Z', // ISO 8601
    'Thursday, 01-Jan-2026 00:00:05 GMT', // rfc850 with four-digit year
    'Thu Jan 1 00:00:10 2026', // asctime day without padding
  ])('ignores %j', (value) => {
    expect(parseRetryAfter(value, NOW)).toBeNull();
  });

  it('accepts 29 February in a leap year', () => {
    expect(parseRetryAfter('Tue, 29 Feb 2028 00:00:00 GMT', NOW)).toBe(Date.UTC(2028, 1, 29) - NOW);
  });
});

describe('resolveRetryAfterMs', () => {
  it('uses finite non-negative numbers as milliseconds', () => {
    expect(resolveRetryAfterMs(1500, NOW)).toBe(1500);
    expect(resolveRetryAfterMs(0, NOW)).toBe(0);
  });

  it.each([Number.NaN, -1, Infinity, -Infinity])('ignores the number %d', (n) => {
    expect(resolveRetryAfterMs(n, NOW)).toBeNull();
  });

  it('parses strings', () => {
    expect(resolveRetryAfterMs('2', NOW)).toBe(2000);
    expect(resolveRetryAfterMs('soon', NOW)).toBeNull();
  });

  it.each([null, undefined, {}, true])('treats %j as no delay', (raw) => {
    expect(resolveRetryAfterMs(raw, NOW)).toBeNull();
  });
});

describe('readHeader', () => {
  it('reads through get() (fetch Headers)', () => {
    expect(readHeader(new Headers({ 'Retry-After': '30' }), 'retry-after')).toBe('30');
    expect(readHeader(new Headers(), 'retry-after')).toBeUndefined();
  });

  it('reads plain objects case-insensitively', () => {
    expect(readHeader({ 'Retry-After': '7' }, 'retry-after')).toBe('7');
    expect(readHeader({ 'retry-after': 8 }, 'retry-after')).toBe('8');
    expect(readHeader({ 'retry-after': ['1', '2'] }, 'retry-after')).toBe('1, 2');
    expect(readHeader({ 'retry-after': true }, 'retry-after')).toBeUndefined();
    expect(readHeader({}, 'retry-after')).toBeUndefined();
  });

  it('calls get() with the headers object as this', () => {
    const headers = {
      store: { 'retry-after': '3' } as Record<string, string>,
      get(this: { store: Record<string, string> }, name: string) {
        return this.store[name];
      },
    };
    expect(readHeader(headers, 'retry-after')).toBe('3');
  });

  it.each([null, undefined, 'x', 5])('returns undefined for %j', (headers) => {
    expect(readHeader(headers, 'retry-after')).toBeUndefined();
  });
});
