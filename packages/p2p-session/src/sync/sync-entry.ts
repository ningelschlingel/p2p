import type { SeatId } from '../domain/identifiers.js';

/**
 *   host   the current host sets the order, and may reject entries. The order is final once the
 *          host confirms an entry; until then it is pending. Stalls while the room has no reachable host.
 *   peers  no host: every entry is final for its author at once, and is passed on by every peer. The
 *          order is the authors' logical time. It never stalls; an entry delayed on the way may still
 *          land before newer ones.
 */
export type SyncOrdering = 'host' | 'peers';

/** An entry as kept by every player, in the same order everywhere. */
export interface LoggedEntry<T> {
  /** Chosen by the author, so that an entry sent twice is recognised as the same. */
  readonly id: string;
  /** Position in the total order. Also a good enough time of day (milliseconds) for display. */
  readonly seq: number;
  /**
   * The author. Entries passed on by other players carry this as claimed by them: as trustworthy
   * as the players in the room.
   */
  readonly from: SeatId;
  readonly value: T;
}

export interface SyncEntry<T> extends LoggedEntry<T> {
  /** Mine, and not yet confirmed by the host. Never true with peer ordering. */
  readonly pending: boolean;
}

/** Decides whether a value from another browser is acceptable, and narrows its type. */
export type SyncValueGuard<T> = (value: unknown, from: SeatId) => value is T;

export const MAX_ENTRY_ID_LENGTH = 32;
const MAX_SEAT_ID_LENGTH = 64;

/** Entries come from other browsers: keep only well-formed ones with acceptable values. */
export function wellFormedEntries<T>(value: unknown, isValid: SyncValueGuard<T>): LoggedEntry<T>[] {
  return Array.isArray(value) ? value.filter((entry): entry is LoggedEntry<T> => isWellFormedEntry(entry, isValid)) : [];
}

export function isWellFormedEntry<T>(value: unknown, isValid: SyncValueGuard<T>): value is LoggedEntry<T> {
  const entry = value as Partial<LoggedEntry<unknown>> | null;
  return (
    typeof entry === 'object' &&
    entry !== null &&
    isEntryId(entry.id) &&
    Number.isFinite(entry.seq) &&
    typeof entry.from === 'string' &&
    entry.from.length > 0 &&
    entry.from.length <= MAX_SEAT_ID_LENGTH &&
    isValid(entry.value, entry.from as SeatId)
  );
}

export function isEntryId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ENTRY_ID_LENGTH;
}

/** Total order: by seq, ties broken by id, so that every player sorts alike. */
export function compareEntries(a: LoggedEntry<unknown>, b: LoggedEntry<unknown>): number {
  return a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
