import { deliver, type Listener, type Unsubscribe } from './store.js';

/** Events without state: unlike a store, a late subscriber hears nothing of the past. */
export class Emitter<T> {
  private readonly listeners = new Set<Listener<T>>();

  on(listener: Listener<T>): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(value: T): void {
    for (const listener of [...this.listeners]) deliver(listener, value);
  }

  clear(): void {
    this.listeners.clear();
  }
}
