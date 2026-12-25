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
import { IceServers } from './ice-servers.js';
import { PeerJsDataChannel, PeerJsMediaCall } from './peerjs-channels.js';
import { negotiableStream } from './placeholder-tracks.js';

export interface PeerJsTransportOptions {
  /**
   * STUN and TURN servers. There is no default: STUN alone does not connect players behind strict
   * NATs or firewalls, so production use needs a TURN server.
   *
   * TURN credentials end up in the browser, so they should be short-lived: give a function that
   * fetches them from your backend. It is called before registering, and again every
   * `iceServersRefreshMs`; connections made from then on use the new ones.
   */
  readonly iceServers: readonly RTCIceServer[] | (() => Promise<readonly RTCIceServer[]>);
  /** Keep it well below the lifetime of the credentials. Default: 30 minutes. Only for a function. */
  readonly iceServersRefreshMs?: number;
  /** 'relay' sends everything through TURN: to test it, or to keep players' addresses from each other. */
  readonly iceTransportPolicy?: RTCIceTransportPolicy;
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
const DEFAULT_ICE_REFRESH_MS = 30 * 60_000;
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
  private readonly ice: IceServers;

  constructor(private readonly options: PeerJsTransportOptions) {
    this.ice = new IceServers(options.iceServers, options.iceServersRefreshMs ?? DEFAULT_ICE_REFRESH_MS);
    this.status = this.statusValue.asReadonly();
  }

  start(address: PeerAddress): void {
    this.stop();
    this.address = address;
    this.timer = setInterval(() => this.keepRegistered(), REGISTRATION_CHECK_MS);
    if (this.ice.current) {
      this.register('connecting');
      return;
    }
    this.statusValue.set('connecting');
    void this.ice.refresh().then(() => {
      if (this.address === address && !this.peer) this.register('connecting');
    });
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
    if (!this.address || !this.ice.current) return; // without ICE servers yet: keepRegistered() tries again
    const peer = new Peer(this.address, {
      ...this.options.server,
      debug: this.options.logLevel ?? 1,
      config: {
        iceServers: [...this.ice.current],
        ...(this.options.iceTransportPolicy ? { iceTransportPolicy: this.options.iceTransportPolicy } : {}),
      },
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
    if (this.statusValue.get() === 'address-rejected') return;
    if (this.ice.isDue(Date.now())) void this.ice.refresh().then(() => this.applyIceServers());
    const peer = this.peer;
    if (!peer) {
      this.register('connecting'); // the ICE servers took more than one try
    } else if (peer.destroyed) {
      this.register('reconnecting'); // the same address: the old registration died with the old Peer
    } else if (peer.disconnected) {
      try {
        peer.reconnect();
      } catch {
        // tried again on the next check
      }
    }
  }

  /** PeerJS reads its configuration anew for every connection, so the open ones are not disturbed. */
  private applyIceServers(): void {
    const config = this.peer?.options.config as RTCConfiguration | undefined;
    if (config && this.ice.current) config.iceServers = [...this.ice.current];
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
