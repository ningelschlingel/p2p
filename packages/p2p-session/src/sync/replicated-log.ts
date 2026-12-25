import { WritableStore, type Store } from '../shared/store.js';
import { HybridLogicalClock } from './hybrid-logical-clock.js';
import { compareEntries, type LoggedEntry } from './sync-entry.js';

/**
 * The entries of one channel as one player knows them. Merging is a union by id in total order, so
 * players who have seen the same entries hold the same log, whatever order they saw them in. Only
 * the newest `maxEntries` are kept.
 */
export class ReplicatedLog<T> {
  readonly entries: Store<readonly LoggedEntry<T>[]>;

  private readonly value = new WritableStore<readonly LoggedEntry<T>[]>([]);
  private readonly ids = new Set<string>();
  private readonly clock = new HybridLogicalClock();
  /**
   * The newest entry that ever fell out of the kept window. Everything up to it is refused, so an
   * old entry coming back does not slip in again, without remembering every id ever seen.
   */
  private droppedUpTo: LoggedEntry<T> | null = null;

  constructor(private readonly maxEntries: number) {
    this.entries = this.value.asReadonly();
  }

  /** Whether the entry is in the kept window. */
  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** A position after everything this log has seen. */
  nextSeq(): number {
    return this.clock.next();
  }

  /** Returns the entries that were new and are kept. */
  merge(incoming: readonly LoggedEntry<T>[]): LoggedEntry<T>[] {
    const fresh: LoggedEntry<T>[] = [];
    for (const entry of incoming) {
      if (this.ids.has(entry.id) || this.isOlderThanWindow(entry)) continue;
      this.ids.add(entry.id);
      fresh.push(entry);
    }
    if (fresh.length === 0) return [];

    for (const entry of fresh) this.clock.observe(entry.seq);
    const merged = [...this.value.get(), ...fresh].sort(compareEntries);
    const dropped = merged.slice(0, Math.max(0, merged.length - this.maxEntries));
    for (const entry of dropped) this.ids.delete(entry.id);
    this.droppedUpTo = dropped.at(-1) ?? this.droppedUpTo;
    this.value.set(merged.slice(dropped.length));
    return fresh.filter((entry) => this.ids.has(entry.id));
  }

  remove(ids: ReadonlySet<string>): void {
    if (![...ids].some((id) => this.ids.has(id))) return;
    for (const id of ids) this.ids.delete(id);
    this.value.update((entries) => entries.filter((entry) => !ids.has(entry.id)));
  }

  clear(): void {
    this.value.set([]);
    this.ids.clear();
    this.clock.reset();
    this.droppedUpTo = null;
  }

  private isOlderThanWindow(entry: LoggedEntry<T>): boolean {
    return this.droppedUpTo !== null && compareEntries(entry, this.droppedUpTo) <= 0;
  }
}
