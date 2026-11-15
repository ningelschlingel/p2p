import type { PeerAddress, RoomCode, SeatId, UserId } from './identifiers.js';

export interface Seat {
  readonly id: SeatId;
  /** Whoever took the seat. Only this user may change it. */
  readonly userId: UserId;
  readonly name: string;
  /**
   * The page load that currently holds the seat. Changes on every reload: this is how the others
   * find a returning player. Null: the tab said goodbye, and nobody has come back for the seat yet.
   */
  readonly address: PeerAddress | null;
  /** Join order. The lowest order among the players still present becomes host when the host leaves. */
  readonly order: number;
  readonly joinedAt: number;
  /** Last time the host saw this seat connected, in the directory's clock. */
  readonly lastSeen: number;
}

/** The shared truth about a room, as kept by the room directory. */
export interface Room {
  readonly code: RoomCode;
  readonly hostId: SeatId;
  /** Increases by one on every host change. Updates of a replaced host are recognised by it. */
  readonly hostEpoch: number;
  readonly maxPlayers: number;
  readonly seats: Readonly<Record<SeatId, Seat>>;
  readonly expiresAt: number;
}

export function seatsInJoinOrder(room: Room): Seat[] {
  return Object.values(room.seats).sort((a, b) => a.order - b.order);
}

export function seatOf(room: Room, seatId: SeatId): Seat | undefined {
  return room.seats[seatId];
}

export function isSeated(room: Room, seatId: SeatId): boolean {
  return seatOf(room, seatId) !== undefined;
}

export function seatCount(room: Room): number {
  return Object.keys(room.seats).length;
}

/** Who should be reachable where: every seat and the address of its current page load. */
export function rosterOf(room: Room): ReadonlyMap<SeatId, PeerAddress | null> {
  return new Map(Object.values(room.seats).map((seat) => [seat.id, seat.address]));
}
