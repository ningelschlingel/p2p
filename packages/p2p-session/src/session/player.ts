import type { SeatId } from '../domain/identifiers.js';
import { isLinked, type PeerPresence } from '../domain/presence.js';
import { seatsInJoinOrder, type Room } from '../domain/room.js';

export interface Player {
  readonly id: SeatId;
  readonly name: string;
  readonly order: number;
  readonly isMe: boolean;
  readonly isHost: boolean;
  /** Linked right now (or me), whether or not their tab is in the foreground. */
  readonly connected: boolean;
  /** Always 'active' for me. */
  readonly presence: PeerPresence;
}

/**
 * Everyone who holds a seat, in join order. Seats and names come from the room directory (the one
 * shared truth); presence comes from our own links. Players who are away stay listed until their
 * seat is freed.
 */
export function playersOf(
  room: Room | null,
  me: SeatId | null,
  myName: string,
  presences: Readonly<Record<SeatId, PeerPresence>>,
): Player[] {
  if (!room) return [];
  return seatsInJoinOrder(room).map((seat) => {
    const isMe = seat.id === me;
    const presence: PeerPresence = isMe ? 'active' : (presences[seat.id] ?? 'lost');
    return {
      id: seat.id,
      name: isMe ? myName : seat.name,
      order: seat.order,
      isMe,
      isHost: seat.id === room.hostId,
      connected: isLinked(presence),
      presence,
    };
  });
}
