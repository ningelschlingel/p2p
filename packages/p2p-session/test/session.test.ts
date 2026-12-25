import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSession,
  isAttemptSuperseded,
  InMemoryNetwork,
  InMemoryRoomBackend,
  memorySessionPersistence,
  staticPageEnvironment,
  type RoomDirectory,
  type Session,
  type SessionPersistence,
} from '../src/index.js';

const silent = { warn: () => undefined };

class World {
  readonly backend = new InMemoryRoomBackend();
  readonly network = new InMemoryNetwork();
  private readonly sessions: Session[] = [];

  player(user: string, persistence: SessionPersistence = memorySessionPersistence(), maxMessageBytes?: number, directory: RoomDirectory = this.backend.connect(user)): Session {
    const session = createSession({
      directory,
      transport: this.network.createTransport(maxMessageBytes ? { maxMessageBytes } : {}),
      persistence,
      environment: staticPageEnvironment(),
      logger: silent,
    });
    this.sessions.push(session);
    return session;
  }

  disposeAll(): void {
    for (const session of this.sessions) session.dispose();
  }
}

async function elapse(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('session', () => {
  let world: World;

  beforeEach(() => {
    vi.useFakeTimers();
    world = new World();
  });

  afterEach(() => {
    world.disposeAll();
    vi.useRealTimers();
  });

  async function roomOfTwo() {
    const host = world.player('host');
    const guest = world.player('guest');
    const code = await host.createRoom({ name: 'Host' });
    await guest.joinRoom(code, { name: 'Guest' });
    await elapse(2_000);
    return { host, guest, code };
  }

  it('connects a host and a guest', async () => {
    const { host, guest } = await roomOfTwo();

    expect(host.isHost.get()).toBe(true);
    expect(guest.isHost.get()).toBe(false);
    expect(guest.players.get().map((player) => [player.name, player.connected])).toEqual([
      ['Host', true],
      ['Guest', true],
    ]);
  });

  it('carries commands to the host and updates to everyone', async () => {
    const { host, guest } = await roomOfTwo();
    const commands: unknown[] = [];
    const updates: unknown[] = [];
    host.onCommand((command) => {
      commands.push(command.payload);
      host.publishUpdate('score', { total: 1 });
    });
    guest.onUpdate((update) => updates.push(update.payload));

    guest.sendCommand('point', { by: 'guest' });
    await elapse(100);

    expect(commands).toEqual([{ by: 'guest' }]);
    expect(updates).toEqual([{ total: 1 }]);
  });

  it('delivers messages too big for one transport frame', async () => {
    const host = world.player('host', memorySessionPersistence(), 1_000);
    const guest = world.player('guest', memorySessionPersistence(), 1_000);
    const code = await host.createRoom({ name: 'Host' });
    await guest.joinRoom(code, { name: 'Guest' });
    await elapse(2_000);
    const received: unknown[] = [];
    guest.onMessage((message) => received.push(message.payload));

    const payload = { text: 'z'.repeat(20_000) };
    host.broadcast('big', payload);
    await elapse(100);

    expect(received).toEqual([payload]);
  });

  it('hands the host role to the guest when the host leaves', async () => {
    const { host, guest } = await roomOfTwo();
    await host.leave();
    await elapse(100);

    expect(guest.isHost.get()).toBe(true);
    expect(guest.players.get()).toHaveLength(1);
  });

  it('replaces a host that vanished without a goodbye', async () => {
    const { host, guest } = await roomOfTwo();
    host.dispose(); // the tab is gone: no leave, no goodbye

    await elapse(30_000);

    expect(guest.isHost.get()).toBe(true);
  });

  it('gets the seat back after a reload', async () => {
    const saved = memorySessionPersistence();
    const host = world.player('host', saved);
    const guest = world.player('guest');
    const code = await host.createRoom({ name: 'Host' });
    await guest.joinRoom(code, { name: 'Guest' });
    await elapse(2_000);
    const seat = host.me.get();

    host.dispose();
    const reloaded = world.player('host', saved);
    await reloaded.restore();
    await elapse(2_000);

    expect(reloaded.phase.get()).toBe('active');
    expect(reloaded.me.get()).toBe(seat);
    expect(reloaded.isHost.get()).toBe(true);
    expect(guest.players.get().every((player) => player.connected)).toBe(true);
  });

  it('keeps trying to get the seat back when the directory fails without an explanation', async () => {
    const saved = memorySessionPersistence();
    const host = world.player('host', saved);
    await host.createRoom({ name: 'Host' });
    const seat = host.me.get();
    host.dispose();

    const directory = world.backend.connect('host');
    const takeSeat = directory.takeSeat.bind(directory);
    let failures = 2;
    directory.takeSeat = async (...args) => {
      if (failures-- > 0) throw new Error('backend hiccup'); // not a DirectoryError
      return takeSeat(...args);
    };
    const reloaded = createSession({
      directory,
      transport: world.network.createTransport(),
      persistence: saved,
      environment: staticPageEnvironment(),
      logger: silent,
    });
    const restoring = reloaded.restore();
    await elapse(10_000);
    await restoring;

    expect(reloaded.phase.get()).toBe('active');
    expect(reloaded.me.get()).toBe(seat);
    reloaded.dispose();
  });

  it('cuts names to the configured length', async () => {
    const host = world.player('host');
    await host.createRoom({ name: `  ${'x'.repeat(100)}  ` });
    expect(host.name.get()).toBe('x'.repeat(40));
  });

  it('says when a command could not be sent', async () => {
    const host = world.player('host');
    const guest = world.player('guest');
    const code = await host.createRoom({ name: 'Host' });
    await guest.joinRoom(code, { name: 'Guest' });

    expect(guest.sendCommand('early')).toBe(false); // no link to the host yet
    await elapse(2_000);
    expect(guest.sendCommand('in time')).toBe(true);
  });

  it('reports a missing room', async () => {
    const guest = world.player('guest');
    await expect(guest.joinRoom('NOPE1', { name: 'Guest' })).rejects.toMatchObject({ code: 'not-found' });
    expect(guest.problem.get()).toBe('not-found');
    expect(guest.phase.get()).toBe('idle');
  });

  it('refuses message types reserved for the session', async () => {
    const { host } = await roomOfTwo();
    expect(() => host.broadcast('_ping')).toThrow(RangeError);
  });

  describe('when the application changes its mind', () => {
    const superseded = (error: unknown) => (isAttemptSuperseded(error) ? 'superseded' : error);

    /** A player whose directory answers this operation late. */
    function slowPlayer(user: string, slow: 'takeSeat' | 'leave' | 'create', ms: number, persistence = memorySessionPersistence()): Session {
      const directory = world.backend.connect(user);
      const operation = directory[slow].bind(directory) as (...args: unknown[]) => Promise<unknown>;
      const late = async (...args: unknown[]) => {
        if (slow === 'leave') await new Promise((resolve) => setTimeout(resolve, ms));
        const result = await operation(...args);
        if (slow !== 'leave') await new Promise((resolve) => setTimeout(resolve, ms));
        return result;
      };
      Object.assign(directory, { [slow]: late });
      return world.player(user, persistence, undefined, directory);
    }

    it('keeps only the newest of two rooms created at once', async () => {
      const player = slowPlayer('player', 'create', 100);
      const first = player.createRoom({ name: 'P' }).catch(superseded);
      const second = player.createRoom({ name: 'P' });
      await elapse(500);

      expect(await first).toBe('superseded');
      expect(player.roomCode.get()).toBe(await second);
      expect(player.isHost.get()).toBe(true);
      expect(player.players.get()).toHaveLength(1);
    });

    it('gives the seat back when leaving while joining', async () => {
      const host = world.player('host');
      const code = await host.createRoom({ name: 'Host' });
      const guest = slowPlayer('guest', 'takeSeat', 100);
      const joining = guest.joinRoom(code, { name: 'Guest' }).catch(superseded);
      await elapse(50);
      await guest.leave();
      await elapse(500);

      expect(await joining).toBe('superseded');
      expect(guest.phase.get()).toBe('idle');
      expect(guest.problem.get()).toBeNull();
      expect(Object.keys(world.backend.peek(code)!.seats)).toHaveLength(1);
    });

    it('joins the next room although the goodbye to the last one takes long', async () => {
      const first = await world.player('h1').createRoom({ name: 'H1' });
      const second = await world.player('h2').createRoom({ name: 'H2' });
      const guest = slowPlayer('guest', 'leave', 1_000);
      await guest.joinRoom(first, { name: 'Guest' });

      void guest.leave();
      const joining = guest.joinRoom(second, { name: 'Guest' });
      await elapse(5_000);
      await joining;

      expect(guest.phase.get()).toBe('active');
      expect(guest.roomCode.get()).toBe(second);
      expect(guest.connectedPeers.get()).toHaveLength(1);
      expect(Object.keys(world.backend.peek(first)!.seats)).toHaveLength(1);
    });

    it('stays in the room when the code of the next one is wrong', async () => {
      const { host, guest, code } = await roomOfTwo();
      await expect(guest.joinRoom('WRONG', { name: 'Guest' })).rejects.toMatchObject({ code: 'not-found' });

      expect(guest.phase.get()).toBe('active');
      expect(guest.roomCode.get()).toBe(code);
      expect(host.players.get().every((player) => player.connected)).toBe(true);
    });

    it('moves from one room to another', async () => {
      const { guest, code } = await roomOfTwo();
      const other = await world.player('other').createRoom({ name: 'Other' });
      await guest.joinRoom(other, { name: 'Moved' });
      await elapse(2_000);

      expect(guest.roomCode.get()).toBe(other);
      expect(guest.name.get()).toBe('Moved');
      expect(guest.connectedPeers.get()).toHaveLength(1);
      expect(Object.keys(world.backend.peek(code)!.seats)).toHaveLength(1);
    });

    it('does not come to life after dispose', async () => {
      const player = slowPlayer('player', 'create', 100);
      const creating = player.createRoom({ name: 'P' }).catch(superseded);
      await elapse(50);
      player.dispose();
      await elapse(500);

      expect(await creating).toBe('superseded');
      expect(player.phase.get()).not.toBe('active');
      await expect(player.createRoom({ name: 'P' })).rejects.toThrow('disposed');
    });

    it('lets a join interrupt a recovery, and gives the old seat up', async () => {
      const saved = memorySessionPersistence();
      const { code } = await roomOfTwo();
      const before = world.player('returning', saved);
      await before.joinRoom(code, { name: 'R' });
      before.dispose();
      const next = await world.player('next').createRoom({ name: 'N' });

      const after = slowPlayer('returning', 'takeSeat', 200, saved);
      const restoring = after.restore();
      await elapse(100);
      const joining = after.joinRoom(next, { name: 'R' });
      await elapse(2_000);
      await Promise.all([restoring, joining]);

      expect(after.roomCode.get()).toBe(next);
      expect(saved.load()?.roomCode).toBe(next);
      expect(Object.keys(world.backend.peek(code)!.seats)).toHaveLength(2);
    });
  });

  it('lets the host kick a player, who learns why', async () => {
    const { host, guest } = await roomOfTwo();
    await expect(guest.kick(host.me.get()!)).rejects.toMatchObject({ code: 'denied' });
    await host.kick(guest.me.get()!);
    await elapse(100);

    expect(host.players.get()).toHaveLength(1);
    expect(guest.phase.get()).toBe('idle');
    expect(guest.problem.get()).toBe('kicked');
    expect(guest.rejoinableRoom.get()).toBeNull();
  });

  it('lets the host hand its role to another player', async () => {
    const { host, guest } = await roomOfTwo();
    await host.transferHost(guest.me.get()!);
    await elapse(100);

    expect(guest.isHost.get()).toBe(true);
    expect(host.isHost.get()).toBe(false);
    expect(host.phase.get()).toBe('active');
  });

  it('tells whether it is registered for signaling', async () => {
    const host = world.player('host');
    expect(host.signaling.get()).toBe('stopped');
    await host.createRoom({ name: 'Host' });
    await elapse(100);
    expect(host.signaling.get()).toBe('ready');
  });
});
