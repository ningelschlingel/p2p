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
    host.chat.send('   ');
    expect(host.chat.messages.get()).toEqual([]);
  });
});
