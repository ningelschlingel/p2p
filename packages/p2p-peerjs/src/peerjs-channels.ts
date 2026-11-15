import {
  toPeerAddress,
  type DataChannel,
  type MediaCall,
  type MediaKind,
  type OutgoingTracks,
  type PeerAddress,
  type Unsubscribe,
} from '@ningelschlingel/p2p-session';
import type { DataConnection, MediaConnection } from 'peerjs';
import { negotiableStream, type NegotiableStream } from './placeholder-tracks.js';

export class PeerJsDataChannel implements DataChannel {
  readonly remoteAddress: PeerAddress;

  constructor(private readonly connection: DataConnection) {
    this.remoteAddress = toPeerAddress(connection.peer);
  }

  get isOpen(): boolean {
    return this.connection.open;
  }

  send(message: unknown): void {
    const sending = this.connection.send(message);
    // Some serializations send asynchronously; a failure there leaves the channel unusable.
    if (sending instanceof Promise) sending.catch(() => this.close());
  }

  onOpen(listener: () => void): Unsubscribe {
    this.connection.on('open', listener);
    return () => this.connection.off('open', listener);
  }

  onMessage(listener: (message: unknown) => void): Unsubscribe {
    this.connection.on('data', listener);
    return () => this.connection.off('data', listener);
  }

  onClose(listener: () => void): Unsubscribe {
    this.connection.on('close', listener);
    this.connection.on('error', listener);
    return () => {
      this.connection.off('close', listener);
      this.connection.off('error', listener);
    };
  }

  close(): void {
    try {
      this.connection.close();
    } catch {
      // already closed
    }
  }
}

export class PeerJsMediaCall implements MediaCall {
  readonly remoteAddress: PeerAddress;

  constructor(
    private readonly connection: MediaConnection,
    /** Set for calls we started: the stream they were started with. */
    negotiated?: NegotiableStream,
  ) {
    this.remoteAddress = toPeerAddress(connection.peer);
    if (negotiated) void this.clearStandIns(negotiated);
  }

  get connectionState(): RTCPeerConnectionState {
    return this.connection.peerConnection?.connectionState ?? 'new';
  }

  answer(tracks: OutgoingTracks): void {
    const negotiated = negotiableStream(tracks);
    this.connection.answer(negotiated.stream);
    void this.clearStandIns(negotiated);
  }

  async replaceTrack(kind: MediaKind, track: MediaStreamTrack | null): Promise<void> {
    const sender = this.senderOf(kind);
    if (!sender) throw new Error(`The call has no ${kind} sender`);
    await sender.replaceTrack(track);
  }

  onRemoteStream(listener: (stream: MediaStream) => void): Unsubscribe {
    this.connection.on('stream', listener);
    return () => this.connection.off('stream', listener);
  }

  onClose(listener: () => void): Unsubscribe {
    this.connection.on('close', listener);
    this.connection.on('error', listener);
    return () => {
      this.connection.off('close', listener);
      this.connection.off('error', listener);
    };
  }

  close(): void {
    try {
      this.connection.close();
    } catch {
      // already closed
    }
  }

  // A sender that has no track says nothing about its kind; the receiver of its transceiver does.
  private senderOf(kind: MediaKind): RTCRtpSender | undefined {
    return this.connection.peerConnection?.getTransceivers().find((transceiver) => transceiver.receiver.track.kind === kind)?.sender;
  }

  private async clearStandIns(negotiated: NegotiableStream): Promise<void> {
    try {
      await Promise.all(negotiated.standIns.map((kind) => this.replaceTrack(kind, null)));
    } catch {
      // the call ended already
    } finally {
      negotiated.release();
    }
  }
}
