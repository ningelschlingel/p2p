import {
  createSession,
  InMemoryNetwork,
  InMemoryRoomBackend,
  memorySessionPersistence,
  staticPageEnvironment,
  type RoomCode,
  type Session,
} from '@ningelschlingel/p2p-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileTransfer, type FileState, type FileTransfer } from '../src/index.js';

// Real timers: hashing and reading blobs are real asynchronous work, which fake timers cannot advance.
describe('file transfer', () => {
  let backend: InMemoryRoomBackend;
  let network: InMemoryNetwork;
  const players: { session: Session; transfer: FileTransfer }[] = [];

  async function player(user: string, code?: RoomCode): Promise<{ session: Session; transfer: FileTransfer; code: RoomCode }> {
    const session = createSession({
      directory: backend.connect(user),
      transport: network.createTransport(),
      persistence: memorySessionPersistence(),
      environment: staticPageEnvironment(),
      logger: { warn: () => undefined },
    });
    const transfer = createFileTransfer(session);
    players.push({ session, transfer });
    if (code) await session.joinRoom(code, { name: user });
    const room = code ?? (await session.createRoom({ name: user }));
    return { session, transfer, code: room };
  }

  function randomBytes(length: number): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(length);
    for (let start = 0; start < length; start += 65_536) crypto.getRandomValues(bytes.subarray(start, start + 65_536));
    return bytes;
  }

  async function readyFile(transfer: FileTransfer, id: string): Promise<Blob> {
    let state: FileState | undefined;
    await vi.waitFor(() => {
      state = transfer.files.get()[id];
      expect(state?.status).toBe('ready');
    });
    return (state as Extract<FileState, { status: 'ready' }>).file;
  }

  beforeEach(() => {
    backend = new InMemoryRoomBackend();
    network = new InMemoryNetwork();
  });

  afterEach(() => {
    for (const { session, transfer } of players.splice(0)) {
      transfer.dispose();
      session.dispose();
    }
  });

  it('transfers a file of many chunks, byte for byte', async () => {
    const owner = await player('owner');
    const receiver = await player('receiver', owner.code);
    await vi.waitFor(() => expect(receiver.session.connectedPeers.get()).toHaveLength(1));

    const content = randomBytes(300_000);
    const ref = await owner.transfer.share(new Blob([content], { type: 'application/octet-stream' }), 'data.bin');
    receiver.transfer.fetch(ref);

    const file = await readyFile(receiver.transfer, ref.id);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(content);
    expect(file.type).toBe('application/octet-stream');
  });

  it('fetches from another holder when the owner has left', async () => {
    const owner = await player('owner');
    const first = await player('first', owner.code);
    const ref = await owner.transfer.share(new Blob([randomBytes(50_000)]), 'photo.jpg');
    await vi.waitFor(() => expect(first.session.connectedPeers.get()).toHaveLength(1));
    first.transfer.fetch(ref);
    await readyFile(first.transfer, ref.id);

    await owner.session.leave();
    const late = await player('late', owner.code);
    await vi.waitFor(() => expect(late.session.connectedPeers.get()).toHaveLength(1));
    late.transfer.fetch(ref);

    await readyFile(late.transfer, ref.id);
  });

  it('reports a file that nobody reachable has', async () => {
    const owner = await player('owner');
    const receiver = await player('receiver', owner.code);
    await vi.waitFor(() => expect(receiver.session.connectedPeers.get()).toHaveLength(1));
    const ref = await owner.transfer.share(new Blob(['secret']), 'note.txt');
    owner.transfer.release(ref.id);

    receiver.transfer.fetch(ref);

    await vi.waitFor(() => expect(receiver.transfer.files.get()[ref.id]?.status).toBe('missing'));
  });

  it('transfers an empty file', async () => {
    const owner = await player('owner');
    const ref = await owner.transfer.share(new Blob([]), 'empty.txt');
    const receiver = await player('receiver', owner.code);
    receiver.transfer.fetch(ref);

    expect((await readyFile(receiver.transfer, ref.id)).size).toBe(0);
  });

  it('ignores chunks from players who were not asked', async () => {
    const owner = await player('owner');
    const receiver = await player('receiver', owner.code);
    const stranger = await player('stranger', owner.code);
    await vi.waitFor(() => expect(receiver.session.connectedPeers.get()).toHaveLength(2));
    const content = randomBytes(100_000);
    const ref = await owner.transfer.share(new Blob([content]), 'data.bin');

    receiver.transfer.fetch(ref);
    const forged = btoa(String.fromCharCode(...new Uint8Array(100_000 - 3 * 32_768)));
    stranger.session.sendTo(receiver.session.me.get()!, 'transfer:chunk', { id: ref.id, i: 3, d: forged });

    const file = await readyFile(receiver.transfer, ref.id);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(content);
  });

  it('finds an honest source after one that sends something else', async () => {
    const owner = await player('owner');
    const liar = await player('liar', owner.code);
    const ref = await owner.transfer.share(new Blob([randomBytes(20_000)]), 'data.bin');
    const honest = await player('honest', owner.code);
    await vi.waitFor(() => expect(honest.session.connectedPeers.get()).toHaveLength(2));
    honest.transfer.fetch(ref);
    await readyFile(honest.transfer, ref.id);
    // The liar claims the same id for a file of the same size, and pretends to be the owner.
    const held = (liar.transfer as unknown as { held: Map<string, unknown> }).held;
    held.set(ref.id, { ref, blob: new Blob([randomBytes(20_000)]), own: true, usedAt: 0 });

    const receiver = await player('receiver', owner.code);
    await vi.waitFor(() => expect(receiver.session.connectedPeers.get()).toHaveLength(3));
    receiver.transfer.fetch({ ...ref, owner: liar.session.me.get()! });
    await readyFile(receiver.transfer, ref.id);
  });

  it('refuses to share a file prepared for a room that was left meanwhile', async () => {
    const owner = await player('owner');
    const sharing = owner.transfer.share(new Blob([randomBytes(200_000)]));
    await Promise.all([expect(sharing).rejects.toThrow('Left the room'), owner.session.leave()]);
  });
});
