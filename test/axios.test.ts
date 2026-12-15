import { describe, expect, it } from 'vitest';
import { axiosDetector } from '@iebraheem/pacekeeper/axios';

const ok = (value: unknown) => ({ ok: true as const, value });
const err = (error: unknown) => ({ ok: false as const, error });

class FakeAxiosHeaders {
  #map = new Map<string, string>();
  constructor(init: Record<string, string>) {
    for (const [k, v] of Object.entries(init)) this.#map.set(k.toLowerCase(), v);
  }
  get(name: string): string | undefined {
    return this.#map.get(name.toLowerCase());
  }
}

describe('axiosDetector', () => {
  const d = axiosDetector();

  it('reports an exhausted quota from responses and from errors', () => {
    const headers = new FakeAxiosHeaders({ 'RateLimit-Remaining': '0', 'RateLimit-Reset': '7' });
    expect(d.quotaExhaustedFor?.(ok({ status: 200, headers }), 0)).toBe(7000);
    expect(d.quotaExhaustedFor?.(err({ response: { status: 429, headers } }), 0)).toBe(7000);
    expect(d.quotaExhaustedFor?.(err(new Error('network')), 0)).toBeNull();
    expect(d.quotaExhaustedFor?.(ok({ status: 200, headers: {} }), 0)).toBeNull();
  });

  it('detects a 429 axios error and reads Retry-After from plain headers (ported)', () => {
    const e = {
      message: 'Request failed with status code 429',
      response: { status: 429, headers: { 'retry-after': '30' } },
    };
    expect(d.isRemoteRateLimit(err(e))).toBe(true);
    expect(d.retryAfter?.(err(e))).toBe('30');
  });

  it('reads AxiosHeaders through get()', () => {
    const e = { response: { status: 429, headers: new FakeAxiosHeaders({ 'Retry-After': '7' }) } };
    expect(d.retryAfter?.(err(e))).toBe('7');
  });

  it.each([
    ['a 503', { response: { status: 503, headers: { 'retry-after': '5' } } }],
    ['a plain Error', new Error('network down')],
    ['null', null],
    ['a string', 'failed'],
    ['an error without response', { status: 429 }],
  ])('ignores %s (ported)', (_label, e) => {
    expect(d.isRemoteRateLimit(err(e))).toBe(false);
  });

  it('ignores fulfilled values, even a 429 accepted by validateStatus', () => {
    expect(d.isRemoteRateLimit(ok({ status: 429, headers: {} }))).toBe(false);
    expect(d.retryAfter?.(ok({ status: 429 }))).toBeUndefined();
  });

  it('honours the statuses option', () => {
    const d503 = axiosDetector({ statuses: [503] });
    expect(d503.isRemoteRateLimit(err({ response: { status: 503 } }))).toBe(true);
    expect(d503.isRemoteRateLimit(err({ response: { status: 429 } }))).toBe(false);
    expect(() => axiosDetector({ statuses: 429 as never })).toThrow(TypeError);
    expect(() => axiosDetector({ status: [503] } as never)).toThrow(
      new TypeError('axiosDetector: unknown option "status"; known options: statuses'),
    );
    expect(() => axiosDetector(5 as never)).toThrow(
      'axiosDetector: expected options to be an object',
    );
  });

  it('returns undefined when there are no headers', () => {
    expect(d.retryAfter?.(err({ response: { status: 429 } }))).toBeUndefined();
    expect(d.retryAfter?.(err(null))).toBeUndefined();
  });
});
