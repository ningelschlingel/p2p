import { toUserId, type RoomCode, type SeatId, type UserId } from '../domain/identifiers.js';
import { seatOf, type Room } from '../domain/room.js';
import type { RoomDirectory } from '../ports/room-directory.js';
import type { RoomChange, RoomStore, StoredRoom } from '../ports/room-store.js';
import { randomToken } from '../shared/random.js';
import type { Unsubscribe } from '../shared/store.js';
import { RuleDirectory, type RuleDirectoryOptions } from './rule-directory.js';

export type InMemoryDirectoryOptions = RuleDirectoryOptions;

type RoomListener = (room: Room | null) => void;

/**
 * Rooms in memory, shared by all clients of one backend: use one client per simulated browser. For
 * tests and demos. Nothing survives the page.
 */
export class InMemoryRoomBackend {
  private readonly rooms = new Map<RoomCode, StoredRoom>();
  private readonly listeners = new Map<RoomCode, Set<RoomListener>>();

  constructor(private readonly options: InMemoryDirectoryOptions = {}) {}

  /** A client acting as `user`. The same user name gives the same user id, as a reload would. */
  connect(user: string = randomToken(8)): RoomDirectory {
    return new RuleDirectory(new InMemoryRoomStore(this, toUserId(`user-${user}`)), this.options);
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

  // Like a real backend, listeners hear of a change after the write has returned.
  private notify(code: RoomCode, room: Room | null): void {
    for (const listener of [...(this.listeners.get(code) ?? [])]) queueMicrotask(() => listener(room));
  }
}

class InMemoryRoomStore implements RoomStore {
  constructor(
    private readonly backend: InMemoryRoomBackend,
    private readonly userId: UserId,
  ) {}

  async signIn(): Promise<UserId> {
    await settle();
    return this.userId;
  }

  async transact<T>(code: RoomCode, change: (current: StoredRoom | null) => RoomChange<T>): Promise<T> {
    await settle();
    const outcome = change(this.backend.live(code) ?? null);
    if (outcome.kind === 'put') this.backend.put(outcome.stored);
    else if (outcome.kind === 'delete') this.backend.remove(code);
    return outcome.result;
  }

  async read(code: RoomCode): Promise<StoredRoom | null> {
    await settle();
    return this.backend.live(code) ?? null;
  }

  watch(code: RoomCode, onChange: (stored: StoredRoom | null) => void): Unsubscribe {
    return this.backend.listen(code, (room) => onChange(room && { room, nextOrder: this.backend.live(code)?.nextOrder ?? 0 }));
  }

  announceDeparture(code: RoomCode, seatId: SeatId): void {
    const stored = this.backend.live(code);
    const seat = stored && seatOf(stored.room, seatId);
    if (!stored || seat?.userId !== this.userId) return;
    this.backend.put({ ...stored, room: { ...stored.room, seats: { ...stored.room.seats, [seatId]: { ...seat, address: null } } } });
  }
}

/** Every operation of a real backend is asynchronous: so is this one, to show the same orderings. */
function settle(): Promise<void> {
  return Promise.resolve();
}
