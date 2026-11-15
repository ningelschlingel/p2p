import {
  createSession,
  InMemoryNetwork,
  InMemoryRoomBackend,
  memorySessionPersistence,
  staticPageEnvironment,
  type Session,
  type SyncOrdering,
} from '@ningelschlingel/p2p-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChat, type Chat } from '../src/index.js';

describe('chat', () => {
  let backend: InMemoryRoomBackend;
  let network: InMemoryNetwork;
  const sessions: Session[] = [];

  function player(user: string, ordering?: SyncOrdering): { session: Session; chat: Chat } {
    const session = createSession({
      directory: backend.connect(user),
      transport: network.createTransport(),
      persistence: memorySessionPersistence(),
      environment: staticPageEnvironment(),
      logger: { warn: () => undefined },
    });
    sessions.push(session);
    return { session, chat: createChat(session, ordering ? { ordering } : {}) };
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

  it('orders between the peers by default', () => {
    expect(player('a').chat.ordering).toBe('peers');
  });

  it.each<SyncOrdering>(['peers', 'host'])('shows every message to everyone, with sender names (%s ordering)', async (ordering) => {
    const host = player('host', ordering);
    const guest = player('guest', ordering);
    const code = await host.session.createRoom({ name: 'Host' });
    await guest.session.joinRoom(code, { name: 'Guest' });
    await vi.advanceTimersByTimeAsync(2_000);

    host.chat.send('hello');
    await vi.advanceTimersByTimeAsync(10);
    guest.chat.send('  hi there  ');
    await vi.advanceTimersByTimeAsync(100);

    const shown = (chat: Chat) => chat.messages.get().map(({ name, text }) => `${name}: ${text}`);
    expect(shown(host.chat)).toEqual(['Host: hello', 'Guest: hi there']);
    expect(shown(guest.chat)).toEqual(shown(host.chat));
    expect(guest.chat.messages.get().map((message) => message.mine)).toEqual([false, true]);
  });

  it('ignores empty messages', async () => {
    const host = player('host');
    await host.session.createRoom({ name: 'Host' });
    expect(host.chat.send('   ')).toBe(false);
    expect(host.chat.messages.get()).toEqual([]);
  });

  it('carries attachments, also without text', async () => {
    interface Photo {
      readonly photoId: string;
    }
    const isPhoto = (value: unknown): value is Photo => typeof (value as Photo | null)?.photoId === 'string';
    const withPhotos = (user: string) => {
      const { session } = player(user);
      return { session, chat: createChat(session, { isAttachment: isPhoto }) };
    };
    const host = withPhotos('host');
    const guest = withPhotos('guest');
    const code = await host.session.createRoom({ name: 'Host' });
    await guest.session.joinRoom(code, { name: 'Guest' });
    await vi.advanceTimersByTimeAsync(2_000);

    host.chat.send('', [{ photoId: 'P1' }]);
    await vi.advanceTimersByTimeAsync(100);

    expect(guest.chat.messages.get()).toMatchObject([{ text: '', attachments: [{ photoId: 'P1' }] }]);
  });

  it('refuses attachments unless the application allows them', async () => {
    const host = player('host');
    await host.session.createRoom({ name: 'Host' });
    expect(() => (host.chat as Chat<unknown>).send('look', [{ anything: true }])).toThrow(RangeError);
  });

  it('shows players in the room under the name the room knows them by', async () => {
    const host = player('host');
    const guest = player('guest');
    const code = await host.session.createRoom({ name: 'Host' });
    await guest.session.joinRoom(code, { name: 'Guest' });
    await vi.advanceTimersByTimeAsync(2_000);
    guest.chat.send('hi');
    await vi.advanceTimersByTimeAsync(100);

    await guest.session.rename('Renamed');
    await vi.advanceTimersByTimeAsync(100);
    expect(host.chat.messages.get()[0]?.name).toBe('Renamed');

    await guest.session.leave();
    await vi.advanceTimersByTimeAsync(100);
    expect(host.chat.messages.get()[0]?.name).toBe('Guest'); // gone from the room: the name sent along
  });
});
