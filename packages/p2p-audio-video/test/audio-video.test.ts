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

  it('ends the call when the player leaves the room', async () => {
    const host = player('host');
    await host.session.createRoom({ name: 'Host' });
    await host.av.join();

    await host.session.leave();

    expect(host.av.joined.get()).toBe(false);
  });
});
