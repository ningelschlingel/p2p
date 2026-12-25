import type { LoggedEntry } from './sync-entry.js';

/** One value may be this big, as JSON text. Well below what the mesh carries in one message. */
export const MAX_VALUE_CHARS = 1_000_000;
/** A batch is closed once it is this big, so that it stays sendable with one more value of any size. */
const BATCH_CHARS = 1_000_000;

/** A log on the wire. Batch `n` of `of`; a log too big for one message goes as several. */
export interface HistoryBatch<T> {
  readonly entries: readonly LoggedEntry<T>[];
  readonly n: number;
  readonly of: number;
}

/** At least one batch, also for an empty log: "I have nothing" is worth knowing too. */
export function historyBatches<T>(entries: readonly LoggedEntry<T>[]): HistoryBatch<T>[] {
  const groups: LoggedEntry<T>[][] = [[]];
  let size = 0;
  for (const entry of entries) {
    if (size > BATCH_CHARS) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1)!.push(entry);
    size += JSON.stringify(entry).length;
  }
  return groups.map((group, n) => ({ entries: group, n, of: groups.length }));
}

/** Puts the batches of one sender back together. They arrive in order; a new log starts over. */
export class HistoryCollector<T> {
  private entries: LoggedEntry<T>[] = [];
  private next = 0;

  /** The whole log, once its last batch is in. `entries`: the well-formed ones of this batch. */
  accept(batch: unknown, entries: readonly LoggedEntry<T>[]): readonly LoggedEntry<T>[] | null {
    const { n = 0, of = 1 } = (batch ?? {}) as { n?: unknown; of?: unknown };
    if (n === 0) this.reset();
    if (n !== this.next || typeof of !== 'number') return null;
    this.next++;
    this.entries.push(...entries);
    if (this.next < of) return null;
    const complete = this.entries;
    this.reset();
    return complete;
  }

  reset(): void {
    this.entries = [];
    this.next = 0;
  }
}
