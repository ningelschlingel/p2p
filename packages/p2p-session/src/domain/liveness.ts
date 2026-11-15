import type { SeatId } from './identifiers.js';
import { seatsInJoinOrder, type Room } from './room.js';

/** What one observer knows about a player who is not linked to it. Durations in ms, null = not known. */
export interface AbsenceEvidence {
  /** The player pressed "Leave". */
  readonly quit: boolean;
  /** Since the player's tab said goodbye, or the signaling server stopped knowing it. */
  readonly goneFor: number | null;
  /** Since we lost the link, counted only while we were awake and online ourselves. */
  readonly unreachableFor: number | null;
  /** Someone we are linked to still has a link to the player. */
  readonly seenByOthers: boolean;
}

export interface SeatReleaseTimings {
  readonly leftGraceMs: number;
  readonly seatGraceMs: number;
}

/** Host's decision: may this player's seat be given up? */
export function maySeatBeReleased(evidence: AbsenceEvidence, timings: SeatReleaseTimings): boolean {
  if (evidence.quit) return true;
  // The signaling server's word alone is not enough while someone else still reaches the player:
  // then they are alive and get the full grace to find their way back to us.
  const left = evidence.goneFor !== null && evidence.goneFor >= timings.leftGraceMs && !evidence.seenByOthers;
  const silent = evidence.unreachableFor !== null && evidence.unreachableFor >= timings.seatGraceMs;
  return left || silent;
}

export interface HostAbsenceEvidence extends AbsenceEvidence {
  /** Someone else could confirm what we see: we are linked to another player, or the room is just two. */
  readonly hasWitnesses: boolean;
  /** Since the host last refreshed its sign of life in the room directory. */
  readonly signOfLifeAge: number;
}

export interface HostAbsenceTimings {
  readonly hostGoneMs: number;
  readonly hostLostMs: number;
  readonly hostLeaseMs: number;
}

/**
 * Follower's decision: is the host gone for the room, not merely unreachable from here? Only then
 * may someone take over, because a room cannot do anything without its host.
 */
export function isHostAbsent(evidence: HostAbsenceEvidence, timings: HostAbsenceTimings): boolean {
  if (evidence.quit) return true;
  if (evidence.seenByOthers) return false;
  const gone = evidence.goneFor !== null && evidence.goneFor >= timings.hostGoneMs;
  const lost = evidence.unreachableFor !== null && evidence.unreachableFor >= timings.hostLostMs && evidence.hasWitnesses;
  const lapsed = evidence.signOfLifeAge >= timings.hostLeaseMs;
  return gone || lost || lapsed;
}

/**
 * Our place in the line of succession: join order among the players we can still reach (and us),
 * without the absent host. -1: we are not a candidate.
 */
export function successionRank(room: Room, me: SeatId, isReachable: (seatId: SeatId) => boolean): number {
  return seatsInJoinOrder(room)
    .filter((seat) => seat.id !== room.hostId && (seat.id === me || isReachable(seat.id)))
    .findIndex((seat) => seat.id === me);
}
