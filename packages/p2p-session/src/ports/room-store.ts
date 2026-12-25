import type { RoomCode, SeatId, UserId } from '../domain/identifiers.js';
import type { Room } from '../domain/room.js';
import type { Unsubscribe } from '../shared/store.js';
import type { DirectoryError } from '../domain/directory-error.js';

/** The room plus what only the directory needs to know about it. */
export interface StoredRoom {
  readonly room: Room;
  /** Join order of the next seat. */
  readonly nextOrder: number;
}

/**
 * What a change to one room amounts to. `actor` is the seat on whose behalf it is made: a backend
 * with rules of its own checks the change against it.
 */
export type RoomChange<T> =
  | { readonly kind: 'put'; readonly stored: StoredRoom; readonly actor: SeatId; readonly result: T }
  | { readonly kind: 'delete'; readonly result: T }
  | { readonly kind: 'none'; readonly result: T };

/**
 * Where a RuleDirectory keeps its rooms: the easiest way to connect a database. Only atomicity
 * lives here, the rules are in RuleDirectory. They run in the browser, though: a backend that
 * browsers write to directly must enforce them again itself (see RoomDirectory).
 *
 * Every operation either succeeds or throws a DirectoryError.
 */
export interface RoomStore {
  /** Resolves to the same user id after a reload. */
  signIn(): Promise<UserId>;
  /**
   * Atomic read-modify-write of one room. `current` is null when the room does not exist or has
   * expired. `change` may run several times, and what it throws is passed on.
   */
  transact<T>(code: RoomCode, change: (current: StoredRoom | null) => RoomChange<T>): Promise<T>;
  /** Null when the room does not exist or has expired. */
  read(code: RoomCode): Promise<StoredRoom | null>;
  /** Reports the room now and on every change, and null once it no longer exists. */
  watch(code: RoomCode, onChange: (stored: StoredRoom | null) => void, onError: (error: DirectoryError) => void): Unsubscribe;
  /** Clears the seat's address while the page goes away: must not wait for anything. Best effort. */
  announceDeparture(code: RoomCode, seatId: SeatId): void;
}
