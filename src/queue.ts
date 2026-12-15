export interface Entry<T> {
  readonly value: T;
  readonly priority: number;
  /** @internal */ prev: Entry<T> | undefined;
  /** @internal */ next: Entry<T> | undefined;
  /** @internal */ queued: boolean;
}

interface Bucket<T> {
  head: Entry<T> | undefined;
  tail: Entry<T> | undefined;
}

/**
 * One FIFO linked list per priority value, plus the sorted list of priority
 * values that have entries. Higher priority first; equal priorities in
 * arrival order.
 */
export class PriorityQueue<T> {
  #buckets = new Map<number, Bucket<T>>();
  /** Priorities with entries, ascending. */
  #priorities: number[] = [];
  #size = 0;

  get size(): number {
    return this.#size;
  }

  push(value: T, priority: number): Entry<T> {
    const entry: Entry<T> = { value, priority, prev: undefined, next: undefined, queued: true };
    let bucket = this.#buckets.get(priority);
    if (bucket === undefined) {
      bucket = { head: undefined, tail: undefined };
      this.#buckets.set(priority, bucket);
      this.#priorities.splice(this.#insertIndex(priority), 0, priority);
    }
    if (bucket.tail === undefined) {
      bucket.head = entry;
    } else {
      bucket.tail.next = entry;
      entry.prev = bucket.tail;
    }
    bucket.tail = entry;
    this.#size++;
    return entry;
  }

  /** Oldest entry of the highest priority. */
  peek(): Entry<T> | undefined {
    const top = this.#priorities[this.#priorities.length - 1];
    return top === undefined ? undefined : this.#buckets.get(top)?.head;
  }

  /** Remove and return the oldest entry of the highest priority. */
  shift(): Entry<T> | undefined {
    const entry = this.peek();
    if (entry !== undefined) this.remove(entry);
    return entry;
  }

  /** Remove and return the oldest entry of the lowest priority. */
  dropOldestLowest(): Entry<T> | undefined {
    const low = this.#priorities[0];
    const entry = low === undefined ? undefined : this.#buckets.get(low)?.head;
    if (entry !== undefined) this.remove(entry);
    return entry;
  }

  lowestPriority(): number | undefined {
    return this.#priorities[0];
  }

  /** Remove `entry` in constant time. Returns false if it was not queued. */
  remove(entry: Entry<T>): boolean {
    if (!entry.queued) return false;
    const bucket = this.#buckets.get(entry.priority);
    if (bucket === undefined) return false;
    if (entry.prev === undefined) bucket.head = entry.next;
    else entry.prev.next = entry.next;
    if (entry.next === undefined) bucket.tail = entry.prev;
    else entry.next.prev = entry.prev;
    entry.prev = undefined;
    entry.next = undefined;
    entry.queued = false;
    this.#size--;
    if (bucket.head === undefined) {
      this.#buckets.delete(entry.priority);
      this.#priorities.splice(this.#insertIndex(entry.priority), 1);
    }
    return true;
  }

  /** Remove every entry and return them, highest priority first. */
  clear(): Entry<T>[] {
    const out: Entry<T>[] = [];
    for (let entry = this.shift(); entry !== undefined; entry = this.shift()) out.push(entry);
    return out;
  }

  /** Index of the first priority >= `priority` (binary search). */
  #insertIndex(priority: number): number {
    let lo = 0;
    let hi = this.#priorities.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.#priorities[mid] ?? Infinity) < priority) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
