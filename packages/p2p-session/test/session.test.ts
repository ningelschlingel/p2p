import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSession,
  InMemoryNetwork,
  InMemoryRoomBackend,
  memorySessionPersistence,
  staticPageEnvironment,
  type Session,
  type SessionPersistence,
} from '../src/index.js';

const silent = { warn: () => undefined };

class World {
  readonly backend = new InMemoryRoomBackend();
  readonly network = new InMemoryNetwork();
  private readonly sessions: Session[] = [];

  player(user: string, persistence: SessionPersistence = memorySessionPersistence(), maxMessageBytes?: number): Session {
    const session = createSession({
      directory: this.backend.connect(user),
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
});
