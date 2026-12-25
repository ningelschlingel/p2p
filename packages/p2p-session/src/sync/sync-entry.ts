import type { SeatId } from '../domain/identifiers.js';
import { HOUR } from '../shared/time.js';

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
   * The author. History handed on by other players carries this as claimed by them: as
   * trustworthy as the players in the room.
   */
  readonly from: SeatId;
  readonly value: T;
}

export interface SyncEntry<T> extends LoggedEntry<T> {
  /** Mine, and not yet confirmed by the host. Never true with peer ordering. */
  readonly pending: boolean;
}

/**
 * Checks the shape of a value from another browser, and narrows its type. Runs on every player and
 * on every replay of history, so it must depend on the value alone: a check that depends on state
 * (whose turn it is) would make players drop different entries. Rules belong in `authorize`.
 */
export type SyncValueGuard<T> = (value: unknown) => value is T;

/**
 * The host's rules: may `from` add this value now? Runs only on the host, and only once, when an
 * entry is submitted. What the host confirmed is not judged again by anyone.
 */
export type SyncAuthorization<T> = (value: T, from: SeatId) => boolean;

export const MAX_ENTRY_ID_LENGTH = 32;
/**
 * Logical time never runs behind what was seen before, so one entry from the far future would drag
 * everyone's clock there for good. Generous, because a device's own clock may honestly be wrong.
 */
const MAX_SEQ_AHEAD_MS = 24 * HOUR;
const MAX_SEAT_ID_LENGTH = 64;

/** Entries come from other browsers: keep only well-formed ones with well-formed values. */
export function wellFormedEntries<T>(value: unknown, isValid: SyncValueGuard<T>): LoggedEntry<T>[] {
  return Array.isArray(value) ? value.filter((entry): entry is LoggedEntry<T> => isWellFormedEntry(entry, isValid)) : [];
}

export function isWellFormedEntry<T>(value: unknown, isValid: SyncValueGuard<T>): value is LoggedEntry<T> {
  const entry = value as Partial<LoggedEntry<unknown>> | null;
  return (
    typeof entry === 'object' &&
    entry !== null &&
    isEntryId(entry.id) &&
    isPlausibleSeq(entry.seq) &&
    typeof entry.from === 'string' &&
    entry.from.length > 0 &&
    entry.from.length <= MAX_SEAT_ID_LENGTH &&
    isValid(entry.value)
  );
}

export function isEntryId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ENTRY_ID_LENGTH;
}

/** Total order: by seq, ties broken by id, so that every player sorts alike. */
export function compareEntries(a: LoggedEntry<unknown>, b: LoggedEntry<unknown>): number {
  return a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function isPlausibleSeq(seq: unknown): boolean {
  return Number.isSafeInteger(seq) && (seq as number) >= 0 && (seq as number) <= Date.now() + MAX_SEQ_AHEAD_MS;
}
