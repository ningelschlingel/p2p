import { isDirectoryError, type DirectoryErrorCode } from '../domain/directory-error.js';
import { newSeatId, toPeerAddress, toRoomCode, type SeatId } from '../domain/identifiers.js';
import { seatOf, type Room } from '../domain/room.js';
import type { RoomDirectory, SeatClaim } from '../ports/room-directory.js';

export interface DirectoryContractHarness {
  /** A client of the backend under test, acting as `user`: a different user for every name. Not signed in yet. */
  connect(user: string): RoomDirectory | Promise<RoomDirectory>;
}

export interface DirectoryContractCase {
  readonly name: string;
  run(harness: DirectoryContractHarness): Promise<void>;
}

/**
 * What every RoomDirectory must do, as test cases for any test runner:
 *
 *   for (const { name, run } of roomDirectoryContract) it(name, () => run({ connect }));
 *
 * They cover the behaviour of an honest client. That a backend also refuses dishonest ones, who
 * write to it past the adapter, takes tests of its own.
 */
export const roomDirectoryContract: readonly DirectoryContractCase[] = [
  {
    name: 'creates a room with the creator as host',
    async run(harness) {
      const { room, host } = await roomWithHost(harness);
      equal(room.hostId, host.claim.seatId, 'host');
      equal(room.hostEpoch, 1, 'host epoch');
      equal(seatOf(room, host.claim.seatId)?.address, host.claim.address, 'address');
      equal((await host.directory.get(room.code))?.hostId, host.claim.seatId, 'host as read back');
    },
  },
  {
    name: 'requires signing in, and gives the same user id every time',
    async run(harness) {
      const directory = await harness.connect('someone');
      await rejects(directory.create({ maxPlayers: 4, host: newClaim() }), 'denied');
      equal(await directory.signIn(), await directory.signIn(), 'user id');
    },
  },
  {
    name: 'reports a room that does not exist',
    async run(harness) {
      const { directory } = await player(harness, 'guest');
      const code = toRoomCode('NOSUCHROOM');
      equal(await directory.get(code), null, 'room');
      await rejects(directory.takeSeat(code, newClaim(), 'join'), 'not-found');
      await rejects(directory.takeSeat(code, newClaim(), 'reclaim'), 'not-found');
    },
  },
  {
    name: 'seats players in join order, and refuses more than maxPlayers',
    async run(harness) {
      const { room, host } = await roomWithHost(harness, 2);
      const guest = await player(harness, 'guest');
      const joined = await guest.directory.takeSeat(room.code, guest.claim, 'join');
      equal(seatOf(joined, guest.claim.seatId)!.order > seatOf(joined, host.claim.seatId)!.order, true, 'join order');
      const third = await player(harness, 'third');
      await rejects(third.directory.takeSeat(room.code, third.claim, 'join'), 'full');
    },
  },
  {
    name: 'gives a seat back to its user only, and never a new one on reclaim',
    async run(harness) {
      const { room, host } = await roomWithHost(harness);
      const back: SeatClaim = { ...host.claim, name: 'Renamed', address: addressOf(host.claim.seatId, 'BBBBBB') };
      const reclaimed = await host.directory.takeSeat(room.code, back, 'reclaim');
      equal(seatOf(reclaimed, host.claim.seatId)?.address, back.address, 'new address');
      equal(seatOf(reclaimed, host.claim.seatId)?.name, 'Renamed', 'new name');
      equal(reclaimed.hostEpoch, 1, 'host epoch');

      const stranger = await player(harness, 'stranger');
      await rejects(stranger.directory.takeSeat(room.code, host.claim, 'reclaim'), 'seat-lost');
      await rejects(stranger.directory.takeSeat(room.code, stranger.claim, 'reclaim'), 'seat-lost');
    },
  },
  {
    name: 'hands the host role on when the host leaves, to a preferred successor',
    async run(harness) {
      const { room, host, guests } = await fullRoom(harness);
      await host.directory.leave(room.code, host.claim.seatId, [guests[1].claim.seatId]);
      const after = await guests[0].directory.get(room.code);
      equal(after?.hostId, guests[1].claim.seatId, 'host');
      equal(after?.hostEpoch, 2, 'host epoch');
      equal(after && seatOf(after, host.claim.seatId), undefined, 'the seat of the old host');
    },
  },
  {
    name: 'closes the room when the last player leaves',
    async run(harness) {
      const { room, host } = await roomWithHost(harness);
      await host.directory.leave(room.code, host.claim.seatId, []);
      equal(await host.directory.get(room.code), null, 'room');
      await host.directory.leave(room.code, host.claim.seatId, []); // leaving again does no harm
    },
  },
  {
    name: 'lets only the host evict, and only the page load it means',
    async run(harness) {
      const { room, host, guests } = await fullRoom(harness);
      const [guest, other] = guests;
      const { seatId, address } = other.claim;
      await rejects(guest.directory.evict(room.code, guest.claim.seatId, [{ seatId, address }]), 'denied');

      await host.directory.evict(room.code, host.claim.seatId, [{ seatId, address: addressOf(seatId, 'OLDONE') }]);
      equal(seatOf((await host.directory.get(room.code))!, seatId) !== undefined, true, 'seat kept after a reload');
      await host.directory.evict(room.code, host.claim.seatId, [{ seatId, address }]);
      equal(seatOf((await host.directory.get(room.code))!, seatId), undefined, 'evicted seat');
    },
  },
  {
    name: 'lets only the host touch',
    async run(harness) {
      const { room, host, guests } = await fullRoom(harness);
      await host.directory.touch(room.code, host.claim.seatId, [guests[0].claim.seatId]);
      await rejects(guests[0].directory.touch(room.code, guests[0].claim.seatId, []), 'denied');
    },
  },
  {
    name: 'lets exactly one of two racing candidates take over',
    async run(harness) {
      const { room, host, guests } = await fullRoom(harness);
      const won = await Promise.all(guests.map((g) => g.directory.claimHost(room.code, g.claim.seatId, host.claim.seatId)));
      equal(won.filter(Boolean).length, 1, 'winners');
      equal((await host.directory.get(room.code))?.hostEpoch, 2, 'host epoch');
    },
  },
  {
    name: 'lets the host, and nobody else, hand its role to another player',
    async run(harness) {
      const { room, host, guests } = await fullRoom(harness);
      const [guest, other] = guests;
      await rejects(guest.directory.transferHost(room.code, guest.claim.seatId, other.claim.seatId), 'denied');
      await rejects(host.directory.transferHost(room.code, host.claim.seatId, newSeatId()), 'denied');
      await host.directory.transferHost(room.code, host.claim.seatId, other.claim.seatId);
      const after = await guest.directory.get(room.code);
      equal(after?.hostId, other.claim.seatId, 'host');
      equal(after?.hostEpoch, 2, 'host epoch');
      equal(Object.keys(after?.seats ?? {}).length, 3, 'seats');
    },
  },
  {
    name: 'keeps the seat of a closing tab, without its address',
    async run(harness) {
      const { room, host, guests } = await fullRoom(harness);
      const { directory, claim } = guests[0];
      directory.announceDeparture(room.code, claim.seatId);
      await eventually(async () => seatOf((await host.directory.get(room.code))!, claim.seatId)?.address === null, 'address cleared');
      const back = await directory.takeSeat(room.code, claim, 'reclaim');
      equal(seatOf(back, claim.seatId)?.address, claim.address, 'address after coming back');
    },
  },
  {
    name: 'tells watchers about every change, and that the room is gone',
    async run(harness) {
      const { room, host } = await roomWithHost(harness);
      const seen: (Room | null)[] = [];
      const stop = host.directory.watch(room.code, (current) => seen.push(current), () => undefined);
      try {
        await eventually(() => seen.length > 0, 'the current room');
        const guest = await player(harness, 'guest');
        await guest.directory.takeSeat(room.code, guest.claim, 'join');
        await eventually(() => Object.keys(seen.at(-1)?.seats ?? {}).length === 2, 'the join');
        await guest.directory.leave(room.code, guest.claim.seatId, []);
        await host.directory.leave(room.code, host.claim.seatId, []);
        await eventually(() => seen.at(-1) === null, 'the end of the room');
      } finally {
        stop();
      }
    },
  },
];

// --- fixtures -------------------------------------------------------------

interface ContractPlayer {
  readonly directory: RoomDirectory;
  readonly claim: SeatClaim;
}

function addressOf(seatId: SeatId, incarnation: string) {
  return toPeerAddress(`p2p-${seatId}-${incarnation}`);
}

function newClaim(name = 'Ada'): SeatClaim {
  const seatId = newSeatId();
  return { seatId, name, address: addressOf(seatId, 'AAAAAA') };
}

async function player(harness: DirectoryContractHarness, user: string): Promise<ContractPlayer> {
  const directory = await harness.connect(user);
  await directory.signIn();
  return { directory, claim: newClaim(user) };
}

async function roomWithHost(harness: DirectoryContractHarness, maxPlayers = 4) {
  const host = await player(harness, 'host');
  return { host, room: await host.directory.create({ maxPlayers, host: host.claim }) };
}

async function fullRoom(harness: DirectoryContractHarness) {
  const { room, host } = await roomWithHost(harness);
  const first = await player(harness, 'first');
  const second = await player(harness, 'second');
  await first.directory.takeSeat(room.code, first.claim, 'join');
  await second.directory.takeSeat(room.code, second.claim, 'join');
  return { room, host, guests: [first, second] as const };
}

// --- assertions, so that any test runner will do --------------------------

function equal(actual: unknown, expected: unknown, what: string): void {
  if (!Object.is(actual, expected)) throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
}

async function rejects(operation: Promise<unknown>, code: DirectoryErrorCode): Promise<void> {
  let outcome: unknown = 'no error';
  try {
    await operation;
  } catch (error) {
    if (isDirectoryError(error) && error.code === code) return;
    outcome = error;
  }
  throw new Error(`expected DirectoryError "${code}", got ${String(outcome)}`);
}

async function eventually(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
