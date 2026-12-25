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

  it('tells a player whose application opened the call late', async () => {
    const host = player('host');
    const code = await host.session.createRoom({ name: 'Host' });
    const guest = createSession({
      directory: backend.connect('guest'),
      transport: network.createTransport(),
      persistence: memorySessionPersistence(),
      environment: staticPageEnvironment(),
      logger: { warn: () => undefined },
    });
    sessions.push(guest);
    await guest.joinRoom(code, { name: 'Guest' });
    await host.av.join();
    await vi.advanceTimersByTimeAsync(2_000);

    const late = createAudioVideo(guest);
    await vi.advanceTimersByTimeAsync(100);
    expect(late.members.get()[host.session.me.get()!]?.inCall).toBe(true);
  });

  describe('with devices', () => {
    class FakeTrack extends EventTarget {
      readyState = 'live';
      enabled = true;
      constructor(readonly constraints: MediaTrackConstraints) {
        super();
      }
      stop() {
        this.readyState = 'ended';
      }
    }
    let answer: (constraints: MediaTrackConstraints) => Promise<void>;
    let tracks: FakeTrack[];

    beforeEach(() => {
      tracks = [];
      answer = async () => undefined;
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: async (request: { audio?: MediaTrackConstraints; video?: MediaTrackConstraints }) => {
            const constraints = (request.audio ?? request.video)!;
            await answer(constraints);
            const track = new FakeTrack(constraints);
            tracks.push(track);
            return { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [track] };
          },
        },
      });
    });

    afterEach(() => vi.unstubAllGlobals());

    const failure = (name: string) => Object.assign(new Error(name), { name });

    it('does not join after all when left while the prompt was open', async () => {
      const { session, av } = player('host');
      await session.createRoom({ name: 'Host' });
      let allow!: () => void;
      answer = () => new Promise((resolve) => (allow = resolve));
      const joining = av.join();
      av.leave();
      expect(av.joining.get()).toBe(false);
      allow();
      await joining;

      expect(av.joined.get()).toBe(false);
      expect(tracks.map((track) => track.readyState)).toEqual(['ended']);
    });

    it('turns a camera preview off with the room, and on dispose', async () => {
      const { session, av } = player('host');
      await av.setCameraEnabled(true); // a preview in the lobby survives entering the room
      await session.createRoom({ name: 'Host' });
      expect(av.camera.get()).toBe('live');
      await session.leave();
      expect(av.camera.get()).toBe('off');

      await av.setCameraEnabled(true);
      av.dispose();
      expect(tracks.map((track) => track.readyState)).toEqual(['ended', 'ended']);
    });

    it('tries again after access was denied', async () => {
      const { av } = player('host');
      answer = async () => Promise.reject(failure('NotAllowedError'));
      await av.setCameraEnabled(true);
      expect(av.camera.get()).toBe('blocked');
      answer = async () => undefined;
      await av.setCameraEnabled(true);
      expect(av.camera.get()).toBe('live');
    });

    it('switches devices, keeps the old one when that fails, and falls back when it is unplugged', async () => {
      const { av } = player('host');
      await av.setCameraEnabled(true);
      expect(await av.setCameraDevice('usb')).toBe(true);
      expect(tracks.map((track) => track.readyState)).toEqual(['ended', 'live']);

      answer = async ({ deviceId }) => (deviceId ? Promise.reject(failure('OverconstrainedError')) : undefined);
      expect(await av.setCameraDevice('gone')).toBe(false);
      expect(av.camera.get()).toBe('live');

      tracks[1]!.dispatchEvent(new Event('ended'));
      await vi.advanceTimersByTimeAsync(0);
      expect(av.camera.get()).toBe('live');
      expect(tracks[2]!.constraints.deviceId).toBeUndefined();
    });
  });
});
