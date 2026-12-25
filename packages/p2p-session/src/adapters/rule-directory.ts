import { DirectoryError } from '../domain/directory-error.js';
import { toRoomCode, type RoomCode, type SeatId, type UserId } from '../domain/identifiers.js';
import { seatCount, seatOf, seatsInJoinOrder, type Room, type Seat } from '../domain/room.js';
import type { NewRoom, RoomDirectory, SeatClaim, SeatIncarnation, SeatMode } from '../ports/room-directory.js';
import type { RoomChange, RoomStore, StoredRoom } from '../ports/room-store.js';
import { randomToken } from '../shared/random.js';
import type { Unsubscribe } from '../shared/store.js';
import { HOUR, MINUTE } from '../shared/time.js';

export interface RuleDirectoryOptions {
  readonly codeLength?: number;
  readonly roomTtlMs?: number;
  /** A joiner may free a seat of a full room that was not seen for this long. */
  readonly staleSeatMs?: number;
}

export const DEFAULT_RULE_OPTIONS: Required<RuleDirectoryOptions> = Object.freeze({
  codeLength: 5,
  roomTtlMs: 48 * HOUR,
  staleSeatMs: 5 * MINUTE,
});

const MAX_CODE_ATTEMPTS = 10;

/** The RoomDirectory contract on top of any RoomStore, so that every store behaves the same. */
export class RuleDirectory implements RoomDirectory {
  private readonly options: Required<RuleDirectoryOptions>;
  private userId: UserId | null = null;

  constructor(
    private readonly store: RoomStore,
    options: RuleDirectoryOptions = {},
  ) {
    this.options = { ...DEFAULT_RULE_OPTIONS, ...options };
  }

  async signIn(): Promise<UserId> {
    this.userId = await this.store.signIn();
    return this.userId;
  }

  async create({ maxPlayers, host }: NewRoom): Promise<Room> {
    const user = this.user();
    if (!Number.isInteger(maxPlayers) || maxPlayers < 1) throw new DirectoryError('denied', 'Invalid maxPlayers');
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      const code = toRoomCode(randomToken(this.options.codeLength));
      const created = await this.store.transact<Room | null>(code, (current) => {
        if (current) return none(null); // the code is taken
        const room: Room = {
          code,
          hostId: host.seatId,
          hostEpoch: 1,
          maxPlayers,
          seats: { [host.seatId]: newSeat(host, user, 0) },
          expiresAt: this.expiry(),
        };
        return put({ room, nextOrder: 1 }, host.seatId, room);
      });
      if (created) return created;
    }
    throw new DirectoryError('denied', 'Could not find a free room code');
  }

  async get(code: RoomCode): Promise<Room | null> {
    this.user();
    return (await this.store.read(code))?.room ?? null;
  }

  watch(code: RoomCode, onChange: (room: Room | null) => void, onError: (error: DirectoryError) => void): Unsubscribe {
    return this.store.watch(code, (stored) => onChange(stored?.room ?? null), onError);
  }

  async takeSeat(code: RoomCode, claim: SeatClaim, mode: SeatMode): Promise<Room> {
    const user = this.user();
    return this.store.transact(code, (stored) => {
      if (!stored) throw new DirectoryError('not-found');
      const existing = seatOf(stored.room, claim.seatId);
      if (existing) {
        if (existing.userId !== user) throw new DirectoryError(mode === 'reclaim' ? 'seat-lost' : 'denied');
        const seat: Seat = { ...existing, name: claim.name, address: claim.address, lastSeen: Date.now() };
        return this.putRoom(stored, { seats: { ...stored.room.seats, [seat.id]: seat }, expiresAt: this.expiry() }, claim.seatId);
      }
      if (mode === 'reclaim') throw new DirectoryError('seat-lost');
      return this.addSeat(stored, newSeat(claim, user, stored.nextOrder));
    });
  }

  async leave(code: RoomCode, seatId: SeatId, preferredSuccessors: readonly SeatId[]): Promise<void> {
    const user = this.user();
    await this.store.transact(code, (stored) => {
      if (!stored || !seatOf(stored.room, seatId)) return none(undefined);
      assertOwnSeat(stored.room, seatId, user);
      return this.removeSeats(stored, [seatId], preferredSuccessors, seatId);
    });
  }

  async evict(code: RoomCode, actor: SeatId, seats: readonly SeatIncarnation[]): Promise<void> {
    const user = this.user();
    await this.store.transact(code, (stored) => {
      if (!stored) return none(undefined);
      assertHost(stored.room, actor, user);
      const evicted = seats
        .filter(({ seatId, address }) => seatId !== actor && seatOf(stored.room, seatId)?.address === address)
        .map(({ seatId }) => seatId);
      return evicted.length > 0 ? this.removeSeats(stored, evicted, [], actor) : none(undefined);
    });
  }

  async touch(code: RoomCode, actor: SeatId, seen: readonly SeatId[]): Promise<void> {
    const user = this.user();
    await this.store.transact(code, (stored) => {
      if (!stored) return none(undefined);
      assertHost(stored.room, actor, user);
      const lastSeen = Date.now();
      const seats = { ...stored.room.seats };
      for (const seatId of [actor, ...seen]) {
        const seat = seats[seatId];
        if (seat) seats[seatId] = { ...seat, lastSeen };
      }
      return put({ ...stored, room: { ...stored.room, seats, expiresAt: this.expiry() } }, actor, undefined);
    });
  }

  async claimHost(code: RoomCode, actor: SeatId, expectedHost: SeatId): Promise<boolean> {
    const user = this.user();
    return this.store.transact<boolean>(code, (stored) => {
      if (!stored) return none(false);
      assertOwnSeat(stored.room, actor, user);
      if (stored.room.hostId !== expectedHost) return none(false);
      return put({ ...stored, room: withHost(stored.room, actor) }, actor, true);
    });
  }

  async transferHost(code: RoomCode, actor: SeatId, to: SeatId): Promise<void> {
    const user = this.user();
    await this.store.transact(code, (stored) => {
      if (!stored) throw new DirectoryError('not-found');
      assertHost(stored.room, actor, user);
      if (!seatOf(stored.room, to)) throw new DirectoryError('denied', 'The new host holds no seat');
      return to === actor ? none(undefined) : put({ ...stored, room: withHost(stored.room, to) }, actor, undefined);
    });
  }

  announceDeparture(code: RoomCode, seatId: SeatId): void {
    this.store.announceDeparture(code, seatId);
  }

  // --- helpers ------------------------------------------------------------

  private addSeat(stored: StoredRoom, seat: Seat): RoomChange<Room> {
    const { room } = stored;
    const seats = { ...room.seats };
    if (seatCount(room) >= room.maxPlayers) {
      // One is enough: whoever has been gone longest, if that is long enough.
      const stalest = Object.values(seats).reduce((a, b) => (b.lastSeen < a.lastSeen ? b : a));
      if (Date.now() - stalest.lastSeen <= this.options.staleSeatMs) throw new DirectoryError('full');
      delete seats[stalest.id];
    }
    seats[seat.id] = seat;
    const next: Room = { ...room, seats, expiresAt: this.expiry() };
    // The host's seat was freed as stale: the joiner is demonstrably alive, so they take over.
    const withLiveHost = seats[room.hostId] ? next : withHost(next, seat.id);
    return put({ nextOrder: stored.nextOrder + 1, room: withLiveHost }, seat.id, withLiveHost);
  }

  private removeSeats(
    stored: StoredRoom,
    removed: readonly SeatId[],
    preferredSuccessors: readonly SeatId[],
    actor: SeatId,
  ): RoomChange<void> {
    const seats = { ...stored.room.seats };
    for (const seatId of removed) delete seats[seatId];
    if (Object.keys(seats).length === 0) return { kind: 'delete', result: undefined }; // the last one out closes the room
    const remaining: Room = { ...stored.room, seats };
    if (seats[remaining.hostId]) return put({ ...stored, room: remaining }, actor, undefined);
    const inOrder = seatsInJoinOrder(remaining);
    const successor = inOrder.find((seat) => preferredSuccessors.includes(seat.id)) ?? inOrder[0]!;
    return put({ ...stored, room: withHost(remaining, successor.id) }, actor, undefined);
  }

  private putRoom(stored: StoredRoom, change: Partial<Room>, actor: SeatId): RoomChange<Room> {
    const room: Room = { ...stored.room, ...change };
    return put({ ...stored, room }, actor, room);
  }

  private user(): UserId {
    if (!this.userId) throw new DirectoryError('denied', 'Not signed in');
    return this.userId;
  }

  private expiry(): number {
    return Date.now() + this.options.roomTtlMs;
  }
}

function put<T>(stored: StoredRoom, actor: SeatId, result: T): RoomChange<T> {
  return { kind: 'put', stored, actor, result };
}

function none<T>(result: T): RoomChange<T> {
  return { kind: 'none', result };
}

function newSeat(claim: SeatClaim, userId: UserId, order: number): Seat {
  const now = Date.now();
  return { id: claim.seatId, userId, name: claim.name, address: claim.address, order, joinedAt: now, lastSeen: now };
}

function withHost(room: Room, hostId: SeatId): Room {
  return { ...room, hostId, hostEpoch: room.hostEpoch + 1 };
}

function assertOwnSeat(room: Room, seatId: SeatId, user: UserId): void {
  if (seatOf(room, seatId)?.userId !== user) throw new DirectoryError('denied', 'Not your seat');
}

function assertHost(room: Room, actor: SeatId, user: UserId): void {
  assertOwnSeat(room, actor, user);
  if (room.hostId !== actor) throw new DirectoryError('denied', 'Only the host may do this');
}
