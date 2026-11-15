import { randomToken } from '../shared/random.js';

declare const brand: unique symbol;
type Branded<T, Name extends string> = T & { readonly [brand]: Name };

/** A seat in a room. Stays the same across reloads: it is how a returning player gets their seat back. */
export type SeatId = Branded<string, 'SeatId'>;
/** The identity the room directory knows the user by. Owns the seats it takes. */
export type UserId = Branded<string, 'UserId'>;
/** What players share to meet in a room. */
export type RoomCode = Branded<string, 'RoomCode'>;
/** Where the transport reaches one page load of a player. See peer-address.ts. */
export type PeerAddress = Branded<string, 'PeerAddress'>;

const SEAT_ID_LENGTH = 10;

export function newSeatId(): SeatId {
  return randomToken(SEAT_ID_LENGTH) as SeatId;
}

export function toSeatId(value: string): SeatId {
  return value as SeatId;
}

export function toUserId(value: string): UserId {
  return value as UserId;
}

/** Codes are typed in by people: case and surrounding spaces do not matter. */
export function toRoomCode(input: string): RoomCode {
  return input.trim().toUpperCase() as RoomCode;
}

export function toPeerAddress(value: string): PeerAddress {
  return value as PeerAddress;
}
