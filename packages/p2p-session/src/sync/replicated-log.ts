import { WritableStore, type Store } from '../shared/store.js';
import { HybridLogicalClock } from './hybrid-logical-clock.js';
import { compareEntries, type LoggedEntry } from './sync-entry.js';

/**
 * The entries of one channel as one player knows them. Merging is a union by id in total order, so
 * players who have seen the same entries hold the same log, whatever order they saw them in.
 */
export class ReplicatedLog<T> {
  readonly entries: Store<readonly LoggedEntry<T>[]>;

  private readonly value = new WritableStore<readonly LoggedEntry<T>[]>([]);
  private readonly ids = new Set<string>();
  private readonly clock = new HybridLogicalClock();

  constructor(private readonly maxEntries: number) {
    this.entries = this.value.asReadonly();
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** A position after everything this log has seen. */
  nextSeq(): number {
    return this.clock.next();
  }

  /** Returns the entries that were new and are kept. Entries older than the kept window are dropped. */
  merge(incoming: readonly LoggedEntry<T>[]): LoggedEntry<T>[] {
    const fresh: LoggedEntry<T>[] = [];
    for (const entry of incoming) {
      if (this.ids.has(entry.id)) continue;
      this.ids.add(entry.id);
      fresh.push(entry);
    }
    if (fresh.length === 0) return [];

    for (const entry of fresh) this.clock.observe(entry.seq);
    const merged = [...this.value.get(), ...fresh].sort(compareEntries);
    const kept = merged.slice(-this.maxEntries);
    // Dropped ids stay known: an old entry coming back must not slip in again.
    this.value.set(kept);
    const keptIds = new Set(kept.map((entry) => entry.id));
    return fresh.filter((entry) => keptIds.has(entry.id));
  }

  clear(): void {
    this.value.set([]);
    this.ids.clear();
    this.clock.reset();
  }
}
