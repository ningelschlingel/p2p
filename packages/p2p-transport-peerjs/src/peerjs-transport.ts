import {
  Emitter,
  toPeerAddress,
  WritableStore,
  type DataChannel,
  type MediaCall,
  type OutgoingTracks,
  type PeerAddress,
  type Store,
  type Transport,
  type TransportStatus,
  type Unsubscribe,
} from '@ningelschlingel/p2p-session';
import { Peer, type PeerOptions } from 'peerjs';
import { PeerJsDataChannel, PeerJsMediaCall } from './peerjs-channels.js';
import { negotiableStream } from './placeholder-tracks.js';

export interface PeerJsTransportOptions {
  /**
   * STUN and TURN servers. There is no default: STUN alone does not connect players behind strict
   * NATs or firewalls, so production use needs a TURN server.
   */
  readonly iceServers: readonly RTCIceServer[];
  /** Your own PeerJS server. Default: the public PeerJS cloud server. */
  readonly server?: Pick<PeerOptions, 'host' | 'port' | 'path' | 'key' | 'secure'>;
  /** PeerJS log level, 0 (none) to 3 (all). */
  readonly logLevel?: 0 | 1 | 2 | 3;
}

/**
 * PeerJS refuses a JSON message of 16 300 bytes or more, and fails the whole connection over it.
 * Staying below that leaves room for the framing.
 */
const MAX_MESSAGE_BYTES = 16_000;
const REGISTRATION_CHECK_MS = 2_000;
/** PeerJS reports an unknown peer as "Could not connect to peer <id>". */
const UNAVAILABLE_PEER_PATTERN = / (\S+)$/;

export function createPeerJsTransport(options: PeerJsTransportOptions): Transport {
  return new PeerJsTransport(options);
}

class PeerJsTransport implements Transport {
  readonly maxMessageBytes = MAX_MESSAGE_BYTES;
  readonly status: Store<TransportStatus>;

  private readonly statusValue = new WritableStore<TransportStatus>('stopped');
  private readonly incomingChannels = new Emitter<DataChannel>();
  private readonly unavailablePeers = new Emitter<PeerAddress>();
  private readonly incomingCalls = new Emitter<MediaCall>();
  private peer: Peer | null = null;
  private address: PeerAddress | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: PeerJsTransportOptions) {
    this.status = this.statusValue.asReadonly();
  }

  start(address: PeerAddress): void {
    this.stop();
    this.address = address;
    this.register('connecting');
    this.timer = setInterval(() => this.keepRegistered(), REGISTRATION_CHECK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const peer = this.peer;
    this.peer = null; // handlers check identity, so nothing reacts to the destroy below
    this.address = null;
    peer?.destroy();
    this.statusValue.set('stopped');
  }

  connect(address: PeerAddress): DataChannel {
    const connection = this.peer?.connect(address, { reliable: true, serialization: 'json' });
    if (!connection) throw new Error('Not registered with the signaling server');
    return new PeerJsDataChannel(connection);
  }

  onIncomingChannel(listener: (channel: DataChannel) => void): Unsubscribe {
    return this.incomingChannels.on(listener);
  }

  onPeerUnavailable(listener: (address: PeerAddress) => void): Unsubscribe {
    return this.unavailablePeers.on(listener);
  }

  call(address: PeerAddress, tracks: OutgoingTracks): MediaCall {
    const peer = this.peer;
    if (!peer) throw new Error('Not registered with the signaling server');
    const negotiated = negotiableStream(tracks);
    const connection = peer.call(address, negotiated.stream);
    if (!connection) {
      negotiated.release();
      throw new Error('Call not started');
    }
    return new PeerJsMediaCall(connection, negotiated);
  }

  onIncomingCall(listener: (call: MediaCall) => void): Unsubscribe {
    return this.incomingCalls.on(listener);
  }

  private register(status: 'connecting' | 'reconnecting'): void {
    if (!this.address) return;
    const peer = new Peer(this.address, {
      ...this.options.server,
      debug: this.options.logLevel ?? 1,
      config: { iceServers: [...this.options.iceServers] },
    });
    this.peer = peer;
    this.statusValue.set(status);

    peer.on('open', () => this.peer === peer && this.statusValue.set('ready'));
    peer.on('connection', (connection) => {
      if (this.peer === peer) this.incomingChannels.emit(new PeerJsDataChannel(connection));
      else connection.close();
    });
    peer.on('call', (connection) => {
      if (this.peer === peer) this.incomingCalls.emit(new PeerJsMediaCall(connection));
      else connection.close();
    });
    peer.on('disconnected', () => this.peer === peer && this.statusValue.set('reconnecting'));
    peer.on('close', () => this.peer === peer && this.statusValue.set('reconnecting'));
    peer.on('error', (error) => this.onError(peer, error.type, error.message));
  }

  // Open links survive a signaling outage: only the registration needs renewing.
  private keepRegistered(): void {
    const peer = this.peer;
    if (!peer || this.statusValue.get() === 'address-rejected') return;
    if (peer.destroyed) {
      this.register('reconnecting'); // the same address: the old registration died with the old Peer
    } else if (peer.disconnected) {
      try {
        peer.reconnect();
      } catch {
        // tried again on the next check
      }
    }
  }

  private onError(peer: Peer, type: string, message: string): void {
    if (this.peer !== peer) return;
    if (type === 'peer-unavailable') {
      const target = UNAVAILABLE_PEER_PATTERN.exec(message)?.[1];
      if (target) this.unavailablePeers.emit(toPeerAddress(target));
    } else if (type === 'unavailable-id') {
      // The session registers again under a new address.
      this.peer = null;
      peer.destroy();
      this.statusValue.set('address-rejected');
    }
    // Every other error is a network or server problem, which keepRegistered() recovers from.
  }
}
