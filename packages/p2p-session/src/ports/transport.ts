import type { PeerAddress } from '../domain/identifiers.js';
import type { Store, Unsubscribe } from '../shared/store.js';

/**
 *   stopped           not registered
 *   connecting        registering with the signaling service
 *   ready             registered: can dial and be dialed
 *   reconnecting      lost the signaling service; open links keep working
 *   address-rejected  the signaling service refused the address. The session retries under a new one.
 */
export type TransportStatus = 'stopped' | 'connecting' | 'ready' | 'reconnecting' | 'address-rejected';

/**
 * Connects browsers. Knows nothing about rooms or seats: the session decides whom to reach. An
 * adapter must re-register on its own after the signaling service drops it.
 */
export interface Transport {
  /** The largest JSON message, in UTF-8 bytes, that one `send` can carry. Bigger ones are sliced by the session. */
  readonly maxMessageBytes: number;
  readonly status: Store<TransportStatus>;

  /** Registers under `address`. Replaces an earlier registration. */
  start(address: PeerAddress): void;
  stop(): void;

  /** Opens a reliable, ordered data channel. */
  connect(address: PeerAddress): DataChannel;
  onIncomingChannel(listener: (channel: DataChannel) => void): Unsubscribe;
  /** The signaling service reports that nobody is registered under this address. */
  onPeerUnavailable(listener: (address: PeerAddress) => void): Unsubscribe;

  call(address: PeerAddress, tracks: OutgoingTracks): MediaCall;
  onIncomingCall(listener: (call: MediaCall) => void): Unsubscribe;
}

export interface DataChannel {
  readonly remoteAddress: PeerAddress;
  readonly isOpen: boolean;
  /** `message` is plain JSON. */
  send(message: unknown): void;
  onOpen(listener: () => void): Unsubscribe;
  onMessage(listener: (message: unknown) => void): Unsubscribe;
  /** Closed by either side, or failed. */
  onClose(listener: () => void): Unsubscribe;
  close(): void;
}

export type MediaKind = 'audio' | 'video';

export interface OutgoingTracks {
  readonly audio: MediaStreamTrack | null;
  readonly video: MediaStreamTrack | null;
}

/**
 * One audio/video call with one peer. A call always negotiates one audio and one video sender,
 * also when a track is null, so that a track can be added later without a new negotiation.
 */
export interface MediaCall {
  readonly remoteAddress: PeerAddress;
  readonly connectionState: RTCPeerConnectionState;
  answer(tracks: OutgoingTracks): void;
  replaceTrack(kind: MediaKind, track: MediaStreamTrack | null): Promise<void>;
  onRemoteStream(listener: (stream: MediaStream) => void): Unsubscribe;
  onClose(listener: () => void): Unsubscribe;
  close(): void;
}
