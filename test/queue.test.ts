import { describe, expect, it } from 'vitest';
import { PriorityQueue } from '../src/queue.js';

function drain<T>(q: PriorityQueue<T>): T[] {
  return q.clear().map((e) => e.value);
}

describe('PriorityQueue', () => {
  it('shifts higher priority first and FIFO within a priority', () => {
    const q = new PriorityQueue<string>();
    q.push('a0', 0);
    q.push('b5', 5);
    q.push('c0', 0);
    q.push('d-3', -3);
    q.push('e5', 5);
    expect(q.size).toBe(5);
    expect(q.peek()?.value).toBe('b5');
    expect(drain(q)).toEqual(['b5', 'e5', 'a0', 'c0', 'd-3']);
    expect(q.size).toBe(0);
    expect(q.shift()).toBeUndefined();
    expect(q.peek()).toBeUndefined();
  });

  it('removes from the middle, head and tail', () => {
    const q = new PriorityQueue<string>();
    const a = q.push('a', 0);
    const b = q.push('b', 0);
    const c = q.push('c', 0);
    const d = q.push('d', 0);
    expect(q.remove(b)).toBe(true);
    expect(q.remove(b)).toBe(false);
    expect(q.remove(a)).toBe(true);
    expect(q.remove(d)).toBe(true);
    expect(drain(q)).toEqual(['c']);
    expect(q.remove(c)).toBe(false);
  });

  it('drops a priority from the sorted list when its last entry goes', () => {
    const q = new PriorityQueue<string>();
    const x = q.push('x', 1);
    q.push('y', 2);
    q.push('z', 3);
    expect(q.lowestPriority()).toBe(1);
    q.remove(x);
    expect(q.lowestPriority()).toBe(2);
    expect(drain(q)).toEqual(['z', 'y']);
    expect(q.lowestPriority()).toBeUndefined();
  });

  it('dropOldestLowest takes the oldest of the lowest priority', () => {
    const q = new PriorityQueue<string>();
    q.push('h1', 9);
    q.push('l1', -1);
    q.push('l2', -1);
    expect(q.dropOldestLowest()?.value).toBe('l1');
    expect(q.dropOldestLowest()?.value).toBe('l2');
    expect(q.dropOldestLowest()?.value).toBe('h1');
    expect(q.dropOldestLowest()).toBeUndefined();
  });

  it('keeps priorities sorted when inserted out of order', () => {
    const q = new PriorityQueue<number>();
    for (const p of [5, 1, 9, 3, 7, 1, 9]) q.push(p, p);
    expect(drain(q)).toEqual([9, 9, 7, 5, 3, 1, 1]);
  });
});
