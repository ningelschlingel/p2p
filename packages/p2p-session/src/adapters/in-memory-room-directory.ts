import { DirectoryError } from '../domain/directory-error.js';
import { toRoomCode, toUserId, type RoomCode, type SeatId, type UserId } from '../domain/identifiers.js';
import { seatCount, seatsInJoinOrder, type Room, type Seat } from '../domain/room.js';
import type { NewRoom, RoomDirectory, SeatClaim, SeatIncarnation, SeatMode } from '../ports/room-directory.js';
import { randomToken } from '../shared/random.js';
import type { Unsubscribe } from '../shared/store.js';
import { HOUR, MINUTE } from '../shared/time.js';

export interface InMemoryDirectoryOptions {
  readonly codeLength?: number;
  readonly roomTtlMs?: number;
  /** A joiner may free a seat of a full room that was not seen for this long. */
  readonly staleSeatMs?: number;
}

const DEFAULTS: Required<InMemoryDirectoryOptions> = {
  codeLength: 5,
  roomTtlMs: 48 * HOUR,
  staleSeatMs: 5 * MINUTE,
};

const MAX_CODE_ATTEMPTS = 10;

/** The room plus what only the backend needs to know about it. */
export interface StoredRoom {
  readonly room: Room;
  readonly nextOrder: number;
}

type RoomListener = (room: Room | null) => void;

/**
 * A room directory in memory, enforcing every rule of the contract, as a backend would. All
 * clients of one backend share its rooms: use one client per simulated browser. For tests, demos
 * and as a reference for adapter authors. Nothing survives the page.
 */
export class InMemoryRoomBackend {
  readonly options: Required<InMemoryDirectoryOptions>;
  private readonly rooms = new Map<RoomCode, StoredRoom>();
  private readonly listeners = new Map<RoomCode, Set<RoomListener>>();

  constructor(options: InMemoryDirectoryOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** A client acting as `user`. The same user name gives the same user id, as a reload would. */
  connect(user: string = randomToken(8)): RoomDirectory {
    return new InMemoryRoomDirectory(this, toUserId(`user-${user}`));
  }

  /** The live room, for inspection in tests. */
  peek(code: RoomCode): Room | null {
    return this.live(code)?.room ?? null;
  }

  live(code: RoomCode): StoredRoom | undefined {
    const stored = this.rooms.get(code);
    if (stored && stored.room.expiresAt < Date.now()) {
      this.remove(code); // expired: as good as gone
      return undefined;
    }
    return stored;
  }

  isTaken(code: RoomCode): boolean {
    return this.live(code) !== undefined;
  }

  put(stored: StoredRoom): void {
    this.rooms.set(stored.room.code, stored);
    this.notify(stored.room.code, stored.room);
  }

  remove(code: RoomCode): void {
    if (!this.rooms.delete(code)) return;
    this.notify(code, null);
  }

  listen(code: RoomCode, listener: RoomListener): Unsubscribe {
    let listeners = this.listeners.get(code);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(code, listeners);
    }
    listeners.add(listener);
    const current = this.peek(code);
    queueMicrotask(() => {
      if (listeners.has(listener)) listener(current);
    });
    return () => listeners.delete(listener);
  }

  expiry(): number {
    return Date.now() + this.options.roomTtlMs;
  }

  // Like a real backend, listeners hear of a change after the write has returned.
  private notify(code: RoomCode, room: Room | null): void {
    for (const listener of [...(this.listeners.get(code) ?? [])]) queueMicrotask(() => listener(room));
  }
}

class InMemoryRoomDirectory implements RoomDirectory {
  private signedIn = false;

  constructor(
    private readonly backend: InMemoryRoomBackend,
    private readonly userId: UserId,
  ) {}

  async signIn(): Promise<UserId> {
    await settle();
    this.signedIn = true;
    return this.userId;
  }

  async create(request: NewRoom): Promise<Room> {
    await this.authorize();
    if (!Number.isInteger(request.maxPlayers) || request.maxPlayers < 1) throw new DirectoryError('denied', 'Invalid maxPlayers');
    const code = this.freeCode();
    const now = Date.now();
    const room: Room = {
      code,
      hostId: request.host.seatId,
      hostEpoch: 1,
      maxPlayers: request.maxPlayers,
      seats: { [request.host.seatId]: this.newSeat(request.host, 0, now) },
      expiresAt: this.backend.expiry(),
    };
    this.backend.put({ room, nextOrder: 1 });
    return room;
  }

  async get(code: RoomCode): Promise<Room | null> {
    await this.authorize();
    return this.backend.peek(code);
  }

  watch(code: RoomCode, onChange: (room: Room | null) => void): Unsubscribe {
    return this.backend.listen(code, onChange);
  }

  async takeSeat(code: RoomCode, claim: SeatClaim, mode: SeatMode): Promise<Room> {
    await this.authorize();
    const stored = this.backend.live(code);
    if (!stored) throw new DirectoryError('not-found');
    const { room } = stored;
    const now = Date.now();
    const existing = room.seats[claim.seatId];

    if (existing) {
      if (existing.userId !== this.userId) throw new DirectoryError(mode === 'reclaim' ? 'seat-lost' : 'denied');
      const seat: Seat = { ...existing, name: claim.name, address: claim.address, lastSeen: now };
      return this.save({ ...stored, room: { ...room, seats: { ...room.seats, [seat.id]: seat }, expiresAt: this.backend.expiry() } });
    }
    if (mode === 'reclaim') throw new DirectoryError('seat-lost');

    const seats = { ...room.seats };
    if (seatCount(room) >= room.maxPlayers) {
      for (const seat of Object.values(seats)) {
        if (now - seat.lastSeen > this.backend.options.staleSeatMs) delete seats[seat.id];
      }
    }
    if (Object.keys(seats).length >= room.maxPlayers) throw new DirectoryError('full');
    seats[claim.seatId] = this.newSeat(claim, stored.nextOrder, now);

    // The host's seat was freed as stale: the joiner is demonstrably alive, so they take over.
    const hostFreed = seats[room.hostId] === undefined;
    return this.save({
      nextOrder: stored.nextOrder + 1,
      room: {
        ...room,
        seats,
        hostId: hostFreed ? claim.seatId : room.hostId,
        hostEpoch: hostFreed ? room.hostEpoch + 1 : room.hostEpoch,
        expiresAt: this.backend.expiry(),
      },
    });
  }

  async leave(code: RoomCode, seatId: SeatId, preferredSuccessors: readonly SeatId[]): Promise<void> {
    await this.authorize();
    const stored = this.backend.live(code);
    const seat = stored?.room.seats[seatId];
    if (!stored || !seat) return;
    if (seat.userId !== this.userId) throw new DirectoryError('denied');
    this.removeSeats(stored, [seatId], preferredSuccessors);
  }

  async evict(code: RoomCode, actor: SeatId, seats: readonly SeatIncarnation[]): Promise<void> {
    await this.authorize();
    const stored = this.backend.live(code);
    if (!stored) return;
    this.assertHost(stored.room, actor);
    const evicted = seats
      .filter(({ seatId, address }) => seatId !== actor && stored.room.seats[seatId]?.address === address)
      .map(({ seatId }) => seatId);
    if (evicted.length > 0) this.removeSeats(stored, evicted, []);
  }

  async touch(code: RoomCode, actor: SeatId, seen: readonly SeatId[]): Promise<void> {
    await this.authorize();
    const stored = this.backend.live(code);
    if (!stored) return;
    this.assertHost(stored.room, actor);
    const now = Date.now();
    const seats = { ...stored.room.seats };
    for (const seatId of [actor, ...seen]) {
      const seat = seats[seatId];
      if (seat) seats[seatId] = { ...seat, lastSeen: now };
    }
    this.save({ ...stored, room: { ...stored.room, seats, expiresAt: this.backend.expiry() } });
  }

  async claimHost(code: RoomCode, actor: SeatId, expectedHost: SeatId): Promise<boolean> {
    await this.authorize();
    const stored = this.backend.live(code);
    if (!stored) return false;
    this.assertOwnSeat(stored.room, actor);
    if (stored.room.hostId !== expectedHost) return false;
    this.save({
      ...stored,
      room: { ...stored.room, hostId: actor, hostEpoch: stored.room.hostEpoch + 1, expiresAt: this.backend.expiry() },
    });
    return true;
  }

  announceDeparture(code: RoomCode, seatId: SeatId): void {
    const stored = this.backend.live(code);
    const seat = stored?.room.seats[seatId];
    if (!stored || seat?.userId !== this.userId) return;
    this.save({ ...stored, room: { ...stored.room, seats: { ...stored.room.seats, [seatId]: { ...seat, address: null } } } });
  }

  // --- rules --------------------------------------------------------------

  private async authorize(): Promise<void> {
    await settle();
    if (!this.signedIn) throw new DirectoryError('denied', 'Not signed in');
  }

  private assertOwnSeat(room: Room, seatId: SeatId): void {
    if (room.seats[seatId]?.userId !== this.userId) throw new DirectoryError('denied', 'Not your seat');
  }

  private assertHost(room: Room, actor: SeatId): void {
    this.assertOwnSeat(room, actor);
    if (room.hostId !== actor) throw new DirectoryError('denied', 'Only the host may do this');
  }

  // --- helpers ------------------------------------------------------------

  private removeSeats(stored: StoredRoom, removed: readonly SeatId[], preferredSuccessors: readonly SeatId[]): void {
    const { room } = stored;
    const seats = { ...room.seats };
    for (const seatId of removed) delete seats[seatId];
    if (Object.keys(seats).length === 0) {
      this.backend.remove(room.code); // the last one out closes the room
      return;
    }
    const remaining: Room = { ...room, seats };
    if (seats[room.hostId]) {
      this.save({ ...stored, room: remaining });
      return;
    }
    const preferred = new Set(preferredSuccessors);
    const inOrder = seatsInJoinOrder(remaining);
    const successor = inOrder.find((seat) => preferred.has(seat.id)) ?? inOrder[0]!;
    this.save({ ...stored, room: { ...remaining, hostId: successor.id, hostEpoch: room.hostEpoch + 1 } });
  }

  private newSeat(claim: SeatClaim, order: number, now: number): Seat {
    return { id: claim.seatId, userId: this.userId, name: claim.name, address: claim.address, order, joinedAt: now, lastSeen: now };
  }

  private freeCode(): RoomCode {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      const code = toRoomCode(randomToken(this.backend.options.codeLength));
      if (!this.backend.isTaken(code)) return code;
    }
    throw new DirectoryError('denied', 'Could not find a free room code');
  }

  private save(stored: StoredRoom): Room {
    this.backend.put(stored);
    return stored.room;
  }
}

/** Every operation of a real backend is asynchronous: so is this one, to show the same orderings. */
function settle(): Promise<void> {
  return Promise.resolve();
}
