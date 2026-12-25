import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSession,
  createSyncChannel,
  InMemoryNetwork,
  InMemoryRoomBackend,
  memorySessionPersistence,
  staticPageEnvironment,
  type RoomCode,
  type SeatId,
  type Session,
  type SyncAuthorization,
  type SyncChannel,
  type SyncOrdering,
  type SyncValueGuard,
} from '../src/index.js';

const isText: SyncValueGuard<string> = (value): value is string => typeof value === 'string';

describe('sync channel', () => {
  let backend: InMemoryRoomBackend;
  let network: InMemoryNetwork;
  const sessions: Session[] = [];

  async function player(
    user: string,
    ordering: SyncOrdering,
    code?: RoomCode,
    authorize?: SyncAuthorization<string>,
  ): Promise<{ session: Session; channel: SyncChannel<string>; code: RoomCode }> {
    const session = createSession({
      directory: backend.connect(user),
      transport: network.createTransport(),
      persistence: memorySessionPersistence(),
      environment: staticPageEnvironment(),
      logger: { warn: () => undefined },
    });
    sessions.push(session);
    const channel =
      ordering === 'host'
        ? createSyncChannel(session, { name: 'notes', ordering, isValid: isText, ...(authorize ? { authorize } : {}) })
        : createSyncChannel(session, { name: 'notes', ordering, isValid: isText });
    if (code) await session.joinRoom(code, { name: user });
    return { session, channel, code: code ?? (await session.createRoom({ name: user })) };
  }

  const values = (channel: SyncChannel<string>) => channel.entries.get().map((entry) => entry.value);

  beforeEach(() => {
    vi.useFakeTimers();
    backend = new InMemoryRoomBackend();
    network = new InMemoryNetwork();
  });

  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
    vi.useRealTimers();
  });

  describe.each<SyncOrdering>(['peers', 'host'])('with %s ordering', (ordering) => {
    it('gives every player the same entries in the same order', async () => {
      const a = await player('a', ordering);
      const b = await player('b', ordering, a.code);
      const c = await player('c', ordering, a.code);
      await vi.advanceTimersByTimeAsync(2_000);

      a.channel.append('one');
      await vi.advanceTimersByTimeAsync(10);
      b.channel.append('two');
      c.channel.append('three');
      await vi.advanceTimersByTimeAsync(100);

      expect(values(a.channel)).toHaveLength(3);
      expect(values(b.channel)).toEqual(values(a.channel));
      expect(values(c.channel)).toEqual(values(a.channel));
    });

    it('gives the history to a player who joins late', async () => {
      const a = await player('a', ordering);
      a.channel.append('before you came');
      await vi.advanceTimersByTimeAsync(100);

      const late = await player('late', ordering, a.code);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(values(late.channel)).toEqual(['before you came']);
    });
  });

  it('with peer ordering, keeps going while the host is gone', async () => {
    const host = await player('host', 'peers');
    const b = await player('b', 'peers', host.code);
    const c = await player('c', 'peers', host.code);
    await vi.advanceTimersByTimeAsync(2_000);

    host.session.dispose(); // vanished without a goodbye: no takeover for a while
    await vi.advanceTimersByTimeAsync(1_000);
    b.channel.append('still here');
    await vi.advanceTimersByTimeAsync(100);

    expect(c.session.isHost.get()).toBe(false);
    expect(values(c.channel)).toEqual(['still here']);
  });

  it('with host ordering, keeps an entry pending until the host confirms it', async () => {
    const host = await player('host', 'host');
    const guest = await player('guest', 'host', host.code);

    guest.channel.append('too early'); // no link to the host yet
    expect(guest.channel.entries.get()).toMatchObject([{ value: 'too early', pending: true }]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(guest.channel.entries.get()).toMatchObject([{ value: 'too early', pending: false }]);
  });

  it('with host ordering, lets the host reject entries, and tells the author', async () => {
    let hostSeat: SeatId | null = null;
    const onlyTheHost: SyncAuthorization<string> = (_value, from) => from === hostSeat;
    const host = await player('host', 'host', undefined, onlyTheHost);
    hostSeat = host.session.me.get();
    const guest = await player('guest', 'host', host.code, onlyTheHost);
    await vi.advanceTimersByTimeAsync(2_000);
    const rejected: string[] = [];
    guest.channel.onRejected((id) => rejected.push(id));

    const refusedId = guest.channel.append('not allowed');
    host.channel.append('allowed');
    await vi.advanceTimersByTimeAsync(100);

    expect(values(host.channel)).toEqual(['allowed']);
    expect(guest.channel.entries.get()).toMatchObject([{ value: 'allowed', pending: false }]);
    expect(rejected).toEqual([refusedId]);
  });

  it('with host ordering, applies the rules only on the host: a late joiner gets the whole log', async () => {
    const host = await player('host', 'host');
    host.channel.append('first move');
    host.channel.append('second move');
    await vi.advanceTimersByTimeAsync(100);

    // The late joiner's own rules would refuse everything, as rules judged against empty state do.
    const late = await player('late', 'host', host.code, () => false);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(values(late.channel)).toEqual(['first move', 'second move']);
  });

  it.each<SyncOrdering>(['peers', 'host'])('with %s ordering, gives the history to a channel opened late', async (ordering) => {
    const options = { name: 'late', isValid: isText };
    const open = (session: Session) =>
      ordering === 'host' ? createSyncChannel(session, { ...options, ordering }) : createSyncChannel(session, { ...options, ordering });
    const a = await player('a', ordering);
    const b = await player('b', ordering, a.code);
    await vi.advanceTimersByTimeAsync(2_000);

    // Once opened late by the guest, and once by the host.
    const early = open(a.session);
    early.append('from a');
    const late = open(b.session);
    await vi.advanceTimersByTimeAsync(100);
    expect(values(late)).toEqual(['from a']);

    early.dispose();
    const again = open(a.session);
    await vi.advanceTimersByTimeAsync(100);
    expect(values(again)).toEqual(['from a']);
  });

  it.each<SyncOrdering>(['peers', 'host'])('with %s ordering, delivers a history too big for one message', async (ordering) => {
    const a = await player('a', ordering);
    for (let index = 0; index < 6; index++) a.channel.append(String(index).repeat(900_000));
    const late = await player('late', ordering, a.code);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(values(late.channel).map((value) => value[0])).toEqual(['0', '1', '2', '3', '4', '5']);
    expect(() => a.channel.append('x'.repeat(1_000_001))).toThrow(RangeError);
  });

  it('with host ordering, confirms an entry whose author heard of the host change before the new host did', async () => {
    const host = await player('host', 'host');
    const next = await player('next', 'host', host.code);
    const author = await player('author', 'host', host.code);
    await vi.advanceTimersByTimeAsync(2_000);

    // The new host's directory is slow to tell it: until then it takes no commands.
    const membership = (next.session as unknown as { membership: { onRoomChanged(room: unknown): void } }).membership;
    const onRoomChanged = membership.onRoomChanged.bind(membership);
    membership.onRoomChanged = (room) => void setTimeout(() => onRoomChanged(room), 300);
    await host.session.leave();
    await vi.advanceTimersByTimeAsync(10);
    expect(author.session.hostId.get()).toBe(next.session.me.get());
    expect(next.session.isHost.get()).toBe(false);
    author.channel.append('in the gap');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(author.channel.entries.get()).toMatchObject([{ value: 'in the gap', pending: false }]);
    expect(values(next.channel)).toEqual(['in the gap']);
  });

  it('with host ordering, does not let a player go around the rules', async () => {
    const host = await player('host', 'host', undefined, () => false);
    const cheat = await player('cheat', 'host', host.code);
    await vi.advanceTimersByTimeAsync(2_000);

    cheat.session.sendCommand('notes:catch-up', { entries: [{ id: 'FORGED', seq: 1, from: host.session.me.get(), value: 'forged' }] });
    await vi.advanceTimersByTimeAsync(100);
    expect(values(host.channel)).toEqual([]);
  });

  it('with host ordering, gets the log back after the host reloaded', async () => {
    const saved = memorySessionPersistence();
    const open = () => {
      const session = createSession({
        directory: backend.connect('host'),
        transport: network.createTransport(),
        persistence: saved,
        environment: staticPageEnvironment(),
        logger: { warn: () => undefined },
      });
      sessions.push(session);
      return { session, channel: createSyncChannel(session, { name: 'notes', ordering: 'host', isValid: isText }) };
    };
    const before = open();
    const code = await before.session.createRoom({ name: 'host' });
    const guest = await player('guest', 'host', code);
    before.channel.append('kept');
    await vi.advanceTimersByTimeAsync(2_000);
    before.session.dispose();

    const after = open();
    await after.session.restore();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(after.session.isHost.get()).toBe(true);
    expect(values(after.channel)).toEqual(['kept']);
    expect(values(guest.channel)).toEqual(['kept']);
  });

  it('is not dragged into the far future by one entry', async () => {
    const a = await player('a', 'peers');
    const cheat = await player('cheat', 'peers', a.code);
    await vi.advanceTimersByTimeAsync(2_000);
    cheat.session.broadcast('notes:entry', { id: 'FAR', seq: Number.MAX_VALUE, from: 'X', value: 'poison' });
    await vi.advanceTimersByTimeAsync(100);
    a.channel.append('fine');

    expect(values(a.channel)).toEqual(['fine']);
    expect(a.channel.entries.get()[0]!.seq).toBeLessThanOrEqual(Date.now());
  });
});
