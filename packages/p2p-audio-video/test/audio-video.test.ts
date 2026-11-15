import {
  createSession,
  InMemoryNetwork,
  InMemoryRoomBackend,
  memorySessionPersistence,
  staticPageEnvironment,
  type Session,
} from '@ningelschlingel/p2p-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAudioVideo, type AudioVideo } from '../src/index.js';

// No media devices outside a browser: players join to listen, which is enough to test the announcements.
describe('audio-video', () => {
  let backend: InMemoryRoomBackend;
  let network: InMemoryNetwork;
  const sessions: Session[] = [];

  function player(user: string): { session: Session; av: AudioVideo } {
    const session = createSession({
      directory: backend.connect(user),
      transport: network.createTransport(),
      persistence: memorySessionPersistence(),
      environment: staticPageEnvironment(),
      logger: { warn: () => undefined },
    });
    sessions.push(session);
    return { session, av: createAudioVideo(session, { rejoinAfterReload: false }) };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    backend = new InMemoryRoomBackend();
    network = new InMemoryNetwork();
  });

  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
    vi.useRealTimers();
  });

  it('tells every player who is in the call', async () => {
    const host = player('host');
    const guest = player('guest');
    const code = await host.session.createRoom({ name: 'Host' });
    await guest.session.joinRoom(code, { name: 'Guest' });
    await vi.advanceTimersByTimeAsync(2_000);

    await host.av.join();
    await vi.advanceTimersByTimeAsync(100);

    const hostSeat = host.session.me.get()!;
    expect(host.av.joined.get()).toBe(true);
    expect(host.av.microphone.get()).toBe('unavailable');
    expect(guest.av.members.get()[hostSeat]).toMatchObject({ inCall: true, mic: false, muted: true });

    host.av.leave();
    await vi.advanceTimersByTimeAsync(100);
    expect(guest.av.members.get()[hostSeat]?.inCall).toBe(false);
  });

  describe('after a reload', () => {
    const REMEMBERED_CALL = 'p2p:audio-video:joined';
    let stored: Map<string, string>;

    beforeEach(() => {
      stored = new Map();
      vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
      });
    });

    afterEach(() => vi.unstubAllGlobals());

    function reloadable(user: string, persistence = memorySessionPersistence()) {
      const session = createSession({
        directory: backend.connect(user),
        transport: network.createTransport(),
        persistence,
        environment: staticPageEnvironment(),
        logger: { warn: () => undefined },
      });
      sessions.push(session);
      return { session, persistence };
    }

    it('does not rejoin the call unless the application asks for it', async () => {
      const before = reloadable('host');
      await before.session.createRoom({ name: 'Host' });
      await createAudioVideo(before.session, { rejoinAfterReload: true }).join();
      before.session.dispose(); // the page reloads

      const after = reloadable('host', before.persistence);
      const av = createAudioVideo(after.session);
      await after.session.restore();
      await vi.advanceTimersByTimeAsync(100);

      expect(after.session.phase.get()).toBe('active');
      expect(av.joined.get()).toBe(false);
    });

    it('rejoins the call in the same room when asked to', async () => {
      const before = reloadable('host');
      await before.session.createRoom({ name: 'Host' });
      await createAudioVideo(before.session, { rejoinAfterReload: true }).join();
      before.session.dispose();

      const after = reloadable('host', before.persistence);
      const av = createAudioVideo(after.session, { rejoinAfterReload: true });
      await after.session.restore();
      await vi.advanceTimersByTimeAsync(100);

      expect(av.joined.get()).toBe(true);
    });

    it('never carries the memory of a call into another room', async () => {
      stored.set(REMEMBERED_CALL, 'OTHER');
      const { session } = reloadable('host');
      const av = createAudioVideo(session, { rejoinAfterReload: true });

      await session.createRoom({ name: 'Host' });
      await vi.advanceTimersByTimeAsync(100);

      expect(av.joined.get()).toBe(false);
      expect(stored.has(REMEMBERED_CALL)).toBe(false);
    });

    it('forgets the call when the seat could not be got back', async () => {
      const gone = reloadable('host');
      const roomCode = await gone.session.createRoom({ name: 'Host' });
      const seatId = gone.session.me.get()!;
      await gone.session.leave(); // the room closes while the tab still remembers its seat and its call
      gone.persistence.save({ seatId, name: 'Host', roomCode, savedAt: Date.now() });
      stored.set(REMEMBERED_CALL, roomCode);

      const after = reloadable('host', gone.persistence);
      createAudioVideo(after.session, { rejoinAfterReload: true });
      await after.session.restore();

      expect(after.session.phase.get()).toBe('idle');
      expect(stored.has(REMEMBERED_CALL)).toBe(false);
    });
  });

  it('ends the call when the player leaves the room', async () => {
    const host = player('host');
    await host.session.createRoom({ name: 'Host' });
    await host.av.join();

    await host.session.leave();

    expect(host.av.joined.get()).toBe(false);
  });
});
