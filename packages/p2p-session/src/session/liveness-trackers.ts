import type { SeatId } from '../domain/identifiers.js';
import { isSeated, type Room } from '../domain/room.js';

/** Since when each seat has been unreachable, as seen by an observer who was present the whole time. */
export class UnreachabilityClock {
  private readonly since = new Map<SeatId, number>();

  /** `observerWasAway`: we were asleep or offline ourselves, so the others' silence proves nothing. */
  update(room: Room, me: SeatId, now: number, observerWasAway: boolean, isConnected: (seatId: SeatId) => boolean): void {
    for (const seat of Object.values(room.seats)) {
      if (seat.id === me || observerWasAway || isConnected(seat.id)) this.since.delete(seat.id);
      else if (!this.since.has(seat.id)) this.since.set(seat.id, now);
    }
    for (const seatId of [...this.since.keys()]) if (!isSeated(room, seatId)) this.since.delete(seatId);
  }

  durationFor(seatId: SeatId, now: number): number | null {
    const since = this.since.get(seatId);
    return since === undefined ? null : now - since;
  }
}

/**
 * The host refreshes its own `lastSeen` in the directory every roomTouchMs. Followers who cannot
 * reach the host fall back on that sign of life.
 */
export class HostSignOfLife {
  private signature = '';
  private changedAt = Date.now();

  observe(room: Room, now: number): void {
    const signature = `${room.hostId}:${room.seats[room.hostId]?.lastSeen ?? ''}`;
    if (signature === this.signature) return;
    this.signature = signature;
    this.changedAt = now;
  }

  /** Our own view may be stale (we were asleep or offline): start counting again. */
  restartCount(now: number): void {
    this.changedAt = now;
  }

  age(now: number): number {
    return now - this.changedAt;
  }
}

export function elapsedSince(since: number | null, now: number): number | null {
  return since === null ? null : now - since;
}
