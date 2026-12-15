import { describe, expect, it, vi } from 'vitest';
import { Emitter } from '../src/emitter.js';

interface Events {
  ping: { n: number };
  error: { error: unknown };
}

function make() {
  const reports: { error: unknown; event: keyof Events }[] = [];
  const emitter: Emitter<Events> = new Emitter<Events>((error, event) => {
    reports.push({ error, event });
    emitter.emit('error', { error });
  });
  return { emitter, reports };
}

describe('Emitter', () => {
  it('delivers payloads in subscription order', () => {
    const { emitter } = make();
    const calls: string[] = [];
    emitter.on('ping', ({ n }) => calls.push(`a${String(n)}`));
    emitter.on('ping', ({ n }) => calls.push(`b${String(n)}`));
    emitter.emit('ping', { n: 1 });
    expect(calls).toEqual(['a1', 'b1']);
  });

  it('unsubscribes with the returned function and with off()', () => {
    const { emitter } = make();
    const a = vi.fn();
    const b = vi.fn();
    const stop = emitter.on('ping', a);
    emitter.on('ping', b);
    stop();
    emitter.off('ping', b);
    emitter.emit('ping', { n: 1 });
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
    expect(emitter.has('ping')).toBe(false);
    emitter.off('ping', b);
  });

  it('a listener removed during emit still runs for that emit only', () => {
    const { emitter } = make();
    const b = vi.fn();
    emitter.on('ping', () => {
      emitter.off('ping', b);
    });
    emitter.on('ping', b);
    emitter.emit('ping', { n: 1 });
    emitter.emit('ping', { n: 2 });
    expect(b).toHaveBeenCalledOnce();
  });

  it('a throwing listener does not stop the others and is reported', () => {
    const { emitter, reports } = make();
    const boom = new Error('boom');
    const after = vi.fn();
    const onError = vi.fn();
    emitter.on('ping', () => {
      throw boom;
    });
    emitter.on('ping', after);
    emitter.on('error', onError);
    expect(() => {
      emitter.emit('ping', { n: 1 });
    }).not.toThrow();
    expect(after).toHaveBeenCalledOnce();
    expect(reports).toEqual([{ error: boom, event: 'ping' }]);
    expect(onError).toHaveBeenCalledWith({ error: boom });
  });

  it('a throwing error listener does not loop', () => {
    const { emitter, reports } = make();
    emitter.on('error', () => {
      throw new Error('again');
    });
    emitter.on('ping', () => {
      throw new Error('first');
    });
    expect(() => {
      emitter.emit('ping', { n: 1 });
    }).not.toThrow();
    expect(reports).toHaveLength(1);
  });

  it('a throwing onListenerError is swallowed', () => {
    const emitter = new Emitter<Events>(() => {
      throw new Error('reporter');
    });
    emitter.on('ping', () => {
      throw new Error('x');
    });
    expect(() => {
      emitter.emit('ping', { n: 1 });
    }).not.toThrow();
  });
});
