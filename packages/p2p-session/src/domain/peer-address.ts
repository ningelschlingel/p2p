import { randomToken } from '../shared/random.js';
import { toPeerAddress, toSeatId, type PeerAddress, type SeatId } from './identifiers.js';

const INCARNATION_LENGTH = 6;
const SEPARATOR = '-';
const NAMESPACE_PATTERN = /^[A-Za-z0-9]+$/;

/**
 * Every page load registers under a fresh address, `<namespace>-<seatId>-<incarnation>`.
 *
 * A fresh one because a reloaded tab must not wait for the signaling server to forget the old
 * registration. The seat is part of it so that an incoming connection can be matched to a seat
 * without a round trip. Letters, digits and single dashes are accepted by all common signaling
 * servers (PeerJS included).
 */
export function newPeerAddress(namespace: string, seatId: SeatId): PeerAddress {
  return toPeerAddress([namespace, seatId, randomToken(INCARNATION_LENGTH)].join(SEPARATOR));
}

/** The seat behind an address of this namespace, or null for any other address. */
export function seatOfAddress(namespace: string, address: PeerAddress): SeatId | null {
  const parts = address.split(SEPARATOR);
  return parts.length === 3 && parts[0] === namespace && parts[1] ? toSeatId(parts[1]) : null;
}

export function isValidNamespace(namespace: string): boolean {
  return NAMESPACE_PATTERN.test(namespace);
}
