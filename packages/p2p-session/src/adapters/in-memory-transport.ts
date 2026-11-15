import type { PeerAddress } from '../domain/identifiers.js';
import type { DataChannel, MediaCall, Transport, TransportStatus } from '../ports/transport.js';
import { Emitter } from '../shared/emitter.js';
import { WritableStore, type Store, type Unsubscribe } from '../shared/store.js';

export interface InMemoryTransportOptions {
  /** Small values make the session slice even modest messages, which tests may want. */
  readonly maxMessageBytes?: number;
}

const DEFAULT_MAX_MESSAGE_BYTES = 16_000;

/**
 * A signaling service and network in memory. Every transport created from one network can reach
 * the others. Messages are copied as JSON, as on a real wire. No media calls.
 */
export class InMemoryNetwork {
  private readonly registered = new Map<PeerAddress, InMemoryTransport>();

  createTransport(options: InMemoryTransportOptions = {}): Transport {
    return new InMemoryTransport(this, options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES);
  }

  register(address: PeerAddress, transport: InMemoryTransport): boolean {
    if (this.registered.has(address)) return false;
    this.registered.set(address, transport);
    return true;
  }

  unregister(address: PeerAddress, transport: InMemoryTransport): void {
    if (this.registered.get(address) === transport) this.registered.delete(address);
  }

  find(address: PeerAddress): InMemoryTransport | undefined {
    return this.registered.get(address);
  }
}

class InMemoryTransport implements Transport {
  readonly status: Store<TransportStatus>;
  private readonly statusState = new WritableStore<TransportStatus>('stopped');
  private readonly incomingChannels = new Emitter<DataChannel>();
  private readonly unavailablePeers = new Emitter<PeerAddress>();
  private readonly channels = new Set<InMemoryChannel>();
  private address: PeerAddress | null = null;

  constructor(
    private readonly network: InMemoryNetwork,
    readonly maxMessageBytes: number,
  ) {
    this.status = this.statusState.asReadonly();
  }

  get isReady(): boolean {
    return this.statusState.get() === 'ready';
  }

  start(address: PeerAddress): void {
    this.stop();
    if (!this.network.register(address, this)) {
      this.statusState.set('address-rejected');
      return;
    }
    this.address = address;
    this.statusState.set('connecting');
    queueMicrotask(() => {
      if (this.address === address) this.statusState.set('ready');
    });
  }

  stop(): void {
    if (this.address) this.network.unregister(this.address, this);
    this.address = null;
    for (const channel of [...this.channels]) channel.close();
    this.statusState.set('stopped');
  }

  connect(remote: PeerAddress): DataChannel {
    const local = this.address;
    if (!local) throw new Error('Transport not started');
    const outgoing = this.track(new InMemoryChannel(remote));
    queueMicrotask(() => {
      const target = this.network.find(remote);
      if (!target?.isReady || outgoing.isClosed) {
        this.unavailablePeers.emit(remote);
        outgoing.close();
        return;
      }
      const incoming = target.track(new InMemoryChannel(local));
      InMemoryChannel.pair(outgoing, incoming);
      target.incomingChannels.emit(incoming);
      queueMicrotask(() => {
        outgoing.markOpen();
        incoming.markOpen();
      });
    });
    return outgoing;
  }

  onIncomingChannel(listener: (channel: DataChannel) => void): Unsubscribe {
    return this.incomingChannels.on(listener);
  }

  onPeerUnavailable(listener: (address: PeerAddress) => void): Unsubscribe {
    return this.unavailablePeers.on(listener);
  }

  call(): MediaCall {
    throw new Error('The in-memory transport does not carry media');
  }

  onIncomingCall(): Unsubscribe {
    return () => undefined;
  }

  private track(channel: InMemoryChannel): InMemoryChannel {
    this.channels.add(channel);
    channel.onClose(() => this.channels.delete(channel));
    return channel;
  }
}

class InMemoryChannel implements DataChannel {
  private readonly opened = new Emitter<void>();
  private readonly messages = new Emitter<unknown>();
  private readonly closed = new Emitter<void>();
  private other: InMemoryChannel | null = null;
  private open = false;
  private ended = false;

  constructor(readonly remoteAddress: PeerAddress) {}

  static pair(a: InMemoryChannel, b: InMemoryChannel): void {
    a.other = b;
    b.other = a;
  }

  get isOpen(): boolean {
    return this.open;
  }

  get isClosed(): boolean {
    return this.ended;
  }

  send(message: unknown): void {
    if (!this.open || !this.other) throw new Error('Channel is not open');
    const other = this.other;
    const copy: unknown = JSON.parse(JSON.stringify(message));
    queueMicrotask(() => other.receive(copy));
  }

  onOpen(listener: () => void): Unsubscribe {
    return this.opened.on(listener);
  }

  onMessage(listener: (message: unknown) => void): Unsubscribe {
    return this.messages.on(listener);
  }

  onClose(listener: () => void): Unsubscribe {
    return this.closed.on(listener);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.open = false;
    const other = this.other;
    this.other = null;
    this.closed.emit();
    if (other) queueMicrotask(() => other.close());
  }

  markOpen(): void {
    if (this.ended || this.open) return;
    this.open = true;
    this.opened.emit();
  }

  private receive(message: unknown): void {
    if (this.open) this.messages.emit(message);
  }
}
