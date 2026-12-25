import type { PeerAddress, RoomCode, SeatId, UserId } from '../domain/identifiers.js';
import type { Room } from '../domain/room.js';
import type { DirectoryError } from '../domain/directory-error.js';
import type { Unsubscribe } from '../shared/store.js';

export interface SeatClaim {
  readonly seatId: SeatId;
  readonly name: string;
  readonly address: PeerAddress;
}

export interface NewRoom {
  readonly maxPlayers: number;
  /** The creator, who becomes host. */
  readonly host: SeatClaim;
}

/**
 *   join     take a new seat, or update the caller's existing one
 *   reclaim  only update the caller's existing seat. Throws `seat-lost` if there is none: a
 *            recovery after a reload must never silently take a new seat.
 */
export type SeatMode = 'join' | 'reclaim';

/** A seat as held by one page load. Evicting it does nothing if the player has reloaded since. */
export interface SeatIncarnation {
  readonly seatId: SeatId;
  readonly address: PeerAddress | null;
}

/**
 * The server-side half of a session: keeps rooms, seats, the host and expiry, and rejects illegal
 * changes. It only helps players find each other; no game traffic goes through it.
 *
 * The backend must enforce these rules itself, because clients are not trusted:
 *   - a user changes only seats that carry its own user id
 *   - only the host may evict, touch and transfer the host role
 *   - a room never has more seats than maxPlayers, and maxPlayers never changes
 *   - a joiner may free a seat only if it was not seen for a long time (the backend decides how long)
 *   - every host change increases hostEpoch by exactly 1
 *   - anyone seated may claim the host role at any time: the backend cannot tell whether the host is
 *     gone. The host refreshes its `lastSeen` too rarely to go by, and a rule built on it would hold
 *     up the takeover after a crash. Players can disrupt a room this way, but not enter one.
 *   - nobody can list rooms: only who knows a code can read that room
 *
 * Every operation either succeeds or throws a DirectoryError.
 */
export interface RoomDirectory {
  /** Resolves to the same user id after a reload. */
  signIn(): Promise<UserId>;

  /** Picks a free code. */
  create(room: NewRoom): Promise<Room>;

  get(code: RoomCode): Promise<Room | null>;

  /** Reports the room on every change, and null once it no longer exists. */
  watch(code: RoomCode, onChange: (room: Room | null) => void, onError: (error: DirectoryError) => void): Unsubscribe;

  /**
   * Join, rejoin after a reload (new address), or rename. When the room is full, seats not seen for
   * a long time are freed first. If that frees the host's seat, the caller becomes host.
   */
  takeSeat(code: RoomCode, claim: SeatClaim, mode: SeatMode): Promise<Room>;

  /**
   * Gives up the seat. If it was the host's, the first of `preferredSuccessors` in join order (else
   * simply the lowest join order) becomes host in the same change. The last one out deletes the room.
   */
  leave(code: RoomCode, seatId: SeatId, preferredSuccessors: readonly SeatId[]): Promise<void>;

  /** Host only. Frees seats of players found gone, unless they came back in the meantime. */
  evict(code: RoomCode, actor: SeatId, seats: readonly SeatIncarnation[]): Promise<void>;

  /** Host only. Marks the given seats (and the host's) as seen now, and extends the room's expiry. */
  touch(code: RoomCode, actor: SeatId, seen: readonly SeatId[]): Promise<void>;

  /**
   * Compare-and-set takeover: succeeds only while `expectedHost` is still the host. When several
   * players race, exactly one gets true.
   */
  claimHost(code: RoomCode, actor: SeatId, expectedHost: SeatId): Promise<boolean>;

  /** Host only. Makes `to` the host. Throws `denied` when `to` holds no seat. */
  transferHost(code: RoomCode, actor: SeatId, to: SeatId): Promise<void>;

  /**
   * "My tab is closing": clears the seat's address, keeping the seat for a reload to pick up. Called
   * while the page goes away, so it must not wait for anything (use a keepalive request). Best effort.
   */
  announceDeparture(code: RoomCode, seatId: SeatId): void;
}
