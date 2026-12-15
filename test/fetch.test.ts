import { describe, expect, it } from 'vitest';
import { fetchDetector } from '@iebraheem/pacekeeper/fetch';
import { Pacer } from '@iebraheem/pacekeeper';

const ok = (value: unknown) => ({ ok: true as const, value });
const err = (error: unknown) => ({ ok: false as const, error });

describe('fetchDetector', () => {
  const d = fetchDetector();

  it('detects a 429 Response and reads Retry-After', () => {
    const res = new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
    expect(d.isRemoteRateLimit(ok(res))).toBe(true);
    expect(d.retryAfter?.(ok(res))).toBe('30');
  });

  it('reports an exhausted quota from any response, never from errors', () => {
    const res = new Response('x', {
      status: 200,
      headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '30' },
    });
    expect(d.quotaExhaustedFor?.(ok(res), 0)).toBe(30_000);
    expect(d.quotaExhaustedFor?.(ok(new Response('x')), 0)).toBeNull();
    expect(d.quotaExhaustedFor?.(err(new Error('network')), 0)).toBeNull();
    expect(d.quotaExhaustedFor?.(ok('not a response'), 0)).toBeNull();
  });

  it('ignores 200, other statuses and errors', () => {
    expect(d.isRemoteRateLimit(ok(new Response('x', { status: 200 })))).toBe(false);
    expect(d.isRemoteRateLimit(ok(new Response(null, { status: 503 })))).toBe(false);
    expect(d.isRemoteRateLimit(err({ status: 429 }))).toBe(false);
    expect(d.retryAfter?.(err({ status: 429 }))).toBeUndefined();
  });

  it('honours the statuses option', () => {
    const d503 = fetchDetector({ statuses: [429, 503] });
    expect(d503.isRemoteRateLimit(ok(new Response(null, { status: 503 })))).toBe(true);
    expect(() => fetchDetector({ statuses: ['429'] as never })).toThrow(TypeError);
    expect(() => fetchDetector({ status: [503] } as never)).toThrow(
      new TypeError('fetchDetector: unknown option "status"; known options: statuses'),
    );
    expect(() => fetchDetector(5 as never)).toThrow(
      'fetchDetector: expected options to be an object',
    );
  });

  it('reads plain-object headers and tolerates odd shapes', () => {
    expect(d.retryAfter?.(ok({ status: 429, headers: { 'retry-after': '5' } }))).toBe('5');
    expect(d.isRemoteRateLimit(ok({ status: '429' }))).toBe(false);
    expect(d.isRemoteRateLimit(ok(null))).toBe(false);
    expect(d.isRemoteRateLimit(ok('429'))).toBe(false);
    expect(d.retryAfter?.(ok(null))).toBeUndefined();
    expect(d.retryAfter?.(ok({ status: 429 }))).toBeUndefined();
  });

  it('a duplicated header joined by Headers.get is ignored by the parser', async () => {
    const headers = new Headers();
    headers.append('retry-after', '30');
    headers.append('retry-after', '30');
    const pacer = new Pacer({ limit: 5, intervalMs: 1000, detector: d, pauseOnRetryAfter: true });
    const res = new Response(null, { status: 429, headers });
    await pacer.run(() => res);
    expect(pacer.stats()[0]?.paused).toBe(false);
    await pacer.dispose();
  });
});
