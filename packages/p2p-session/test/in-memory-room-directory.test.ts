import { describe, expect, it } from 'vitest';
import { InMemoryRoomBackend } from '../src/adapters/in-memory-room-directory.js';
import { DirectoryError } from '../src/domain/directory-error.js';
import { newSeatId, toPeerAddress, type SeatId } from '../src/domain/identifiers.js';
import type { RoomDirectory } from '../src/ports/room-directory.js';

async function signedIn(backend: InMemoryRoomBackend, user: string): Promise<RoomDirectory> {
  const directory = backend.connect(user);
  await directory.signIn();
  return directory;
}

function claim(seatId: SeatId = newSeatId(), name = 'Ada') {
  return { seatId, name, address: toPeerAddress(`p2p-${seatId}-ADDR`) };
}

describe('in-memory room directory', () => {
  it('rejects a join when the room is full', async () => {
    const backend = new InMemoryRoomBackend();
    const host = await signedIn(backend, 'host');
    const room = await host.create({ maxPlayers: 2, host: claim() });
    await (await signedIn(backend, 'second')).takeSeat(room.code, claim(), 'join');

    const third = await signedIn(backend, 'third');
    await expect(third.takeSeat(room.code, claim(), 'join')).rejects.toEqual(new DirectoryError('full'));
  });

  it('never gives a reclaim a new seat', async () => {
    const backend = new InMemoryRoomBackend();
    const room = await (await signedIn(backend, 'host')).create({ maxPlayers: 4, host: claim() });
    const stranger = await signedIn(backend, 'stranger');
    await expect(stranger.takeSeat(room.code, claim(), 'reclaim')).rejects.toMatchObject({ code: 'seat-lost' });
  });

  it('lets only the host evict', async () => {
    const backend = new InMemoryRoomBackend();
    const hostSeat = claim();
    const room = await (await signedIn(backend, 'host')).create({ maxPlayers: 4, host: hostSeat });
    const guest = await signedIn(backend, 'guest');
    const guestSeat = claim();
    await guest.takeSeat(room.code, guestSeat, 'join');

    const attempt = guest.evict(room.code, guestSeat.seatId, [{ seatId: hostSeat.seatId, address: hostSeat.address }]);
    await expect(attempt).rejects.toMatchObject({ code: 'denied' });
  });

  it('lets exactly one of two racing candidates claim the host role', async () => {
    const backend = new InMemoryRoomBackend();
    const hostSeat = claim();
    const room = await (await signedIn(backend, 'host')).create({ maxPlayers: 4, host: hostSeat });
    const a = await signedIn(backend, 'a');
    const b = await signedIn(backend, 'b');
    const seatA = claim();
    const seatB = claim();
    await a.takeSeat(room.code, seatA, 'join');
    await b.takeSeat(room.code, seatB, 'join');

    const results = await Promise.all([
      a.claimHost(room.code, seatA.seatId, hostSeat.seatId),
      b.claimHost(room.code, seatB.seatId, hostSeat.seatId),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(backend.peek(room.code)?.hostEpoch).toBe(2);
  });

  it('hands the host role on when the host leaves, and closes the room after the last one', async () => {
    const backend = new InMemoryRoomBackend();
    const host = await signedIn(backend, 'host');
    const hostSeat = claim();
    const room = await host.create({ maxPlayers: 4, host: hostSeat });
    const guest = await signedIn(backend, 'guest');
    const guestSeat = claim();
    await guest.takeSeat(room.code, guestSeat, 'join');

    await host.leave(room.code, hostSeat.seatId, []);
    expect(backend.peek(room.code)?.hostId).toBe(guestSeat.seatId);

    await guest.leave(room.code, guestSeat.seatId, []);
    expect(backend.peek(room.code)).toBeNull();
  });
});
