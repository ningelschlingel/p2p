import { toPeerAddress } from '@ningelschlingel/p2p-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (...args: unknown[]) => void;

const { peers, FakePeer } = vi.hoisted(() => {
  const peers: InstanceType<typeof FakePeer>[] = [];
  class FakePeer {
    destroyed = false;
    disconnected = false;
    reconnects = 0;
    private readonly handlers = new Map<string, Handler[]>();
    constructor(
      readonly id: string,
      readonly options: { config: RTCConfiguration },
    ) {
      peers.push(this);
    }
    on(event: string, handler: Handler) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    }
    fire(event: string, ...args: unknown[]) {
      for (const handler of this.handlers.get(event) ?? []) handler(...args);
    }
    reconnect() {
      this.reconnects++;
    }
    destroy() {
      this.destroyed = true;
      this.fire('close');
    }
  }
  return { peers, FakePeer };
});
vi.mock('peerjs', () => ({ Peer: FakePeer }));

const { createPeerJsTransport } = await import('../src/index.js');

const address = toPeerAddress('p2p-SEAT-AAAAAA');
const server = (name: string): RTCIceServer[] => [{ urls: `turn:${name}` }];

describe('PeerJS transport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    peers.length = 0;
  });
  afterEach(() => vi.useRealTimers());

  it('registers, and says so', () => {
    const transport = createPeerJsTransport({ iceServers: server('fixed'), iceTransportPolicy: 'relay' });
    transport.start(address);
    expect(transport.status.get()).toBe('connecting');
    expect(peers[0]!.options.config).toEqual({ iceServers: server('fixed'), iceTransportPolicy: 'relay' });
    peers[0]!.fire('open');
    expect(transport.status.get()).toBe('ready');
    transport.stop();
    expect(transport.status.get()).toBe('stopped');
  });

  it('reconnects a dropped registration, and replaces a destroyed one', async () => {
    const transport = createPeerJsTransport({ iceServers: [] });
    transport.start(address);
    peers[0]!.fire('open');
    peers[0]!.disconnected = true;
    peers[0]!.fire('disconnected');
    expect(transport.status.get()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(peers[0]!.reconnects).toBe(1);

    peers[0]!.destroy();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(peers).toHaveLength(2);
    expect(peers[1]!.id).toBe(address);
    transport.stop();
  });

  it('reports peers that are not there, and a refused address', () => {
    const transport = createPeerJsTransport({ iceServers: [] });
    const missing: string[] = [];
    transport.onPeerUnavailable((peer) => missing.push(peer));
    transport.start(address);
    peers[0]!.fire('error', { type: 'peer-unavailable', message: 'Could not connect to peer p2p-OTHER-BBBBBB' });
    expect(missing).toEqual(['p2p-OTHER-BBBBBB']);
    peers[0]!.fire('error', { type: 'unavailable-id', message: 'taken' });
    expect(transport.status.get()).toBe('address-rejected');
    transport.stop();
  });

  it('fetches ICE servers before registering, and renews them for later connections', async () => {
    let round = 0;
    const transport = createPeerJsTransport({ iceServers: async () => server(`round-${++round}`), iceServersRefreshMs: 60_000 });
    transport.start(address);
    expect(peers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(peers[0]!.options.config.iceServers).toEqual(server('round-1'));
    await vi.advanceTimersByTimeAsync(62_000);
    expect(peers).toHaveLength(1);
    expect(peers[0]!.options.config.iceServers).toEqual(server('round-2'));
    transport.stop();
  });

  it('keeps trying when the ICE servers cannot be fetched, and stops when stopped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let fail = true;
    const transport = createPeerJsTransport({ iceServers: async () => (fail ? Promise.reject(new Error('down')) : server('late')) });
    transport.start(address);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(peers).toHaveLength(0);
    expect(transport.status.get()).toBe('connecting');
    fail = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(peers).toHaveLength(1);

    transport.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peers).toHaveLength(1);
  });
});
