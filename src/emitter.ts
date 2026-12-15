export type Listener<T> = (payload: T) => void;

/**
 * Small typed event emitter that works in every runtime.
 *
 * A listener that throws never stops the other listeners or the caller of
 * `emit`. Its error goes to `onListenerError`. An error thrown while that
 * report is being delivered (for example by an `error` listener) is dropped,
 * so reporting can never loop.
 */
export class Emitter<Events extends object> {
  #listeners = new Map<keyof Events, Set<Listener<never>>>();
  #onListenerError: (error: unknown, event: keyof Events, payload: unknown) => void;
  #reporting = false;

  constructor(onListenerError: (error: unknown, event: keyof Events, payload: unknown) => void) {
    this.#onListenerError = onListenerError;
  }

  on<E extends keyof Events>(event: E, listener: Listener<Events[E]>): () => void {
    let set = this.#listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      this.off(event, listener);
    };
  }

  off<E extends keyof Events>(event: E, listener: Listener<Events[E]>): void {
    const set = this.#listeners.get(event);
    if (set === undefined) return;
    set.delete(listener);
    if (set.size === 0) this.#listeners.delete(event);
  }

  has(event: keyof Events): boolean {
    return this.#listeners.has(event);
  }

  emit<E extends keyof Events>(event: E, payload: Events[E]): void {
    const set = this.#listeners.get(event);
    if (set === undefined) return;
    for (const listener of [...set] as Listener<Events[E]>[]) {
      try {
        listener(payload);
      } catch (error) {
        this.#report(error, event, payload);
      }
    }
  }

  #report(error: unknown, event: keyof Events, payload: unknown): void {
    if (this.#reporting) return;
    this.#reporting = true;
    try {
      this.#onListenerError(error, event, payload);
    } catch {
      // Dropped: reporting must never throw into the pacer.
    } finally {
      this.#reporting = false;
    }
  }
}
