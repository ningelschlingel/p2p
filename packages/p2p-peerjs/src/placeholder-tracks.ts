import type { MediaKind, OutgoingTracks } from '@ningelschlingel/p2p-session';

const BLANK_VIDEO_SIZE = 2;

export interface NegotiableStream {
  /** Carries an audio and a video track, real or stand-in. */
  readonly stream: MediaStream;
  /** The kinds that were stood in for: their senders must be cleared once the call exists. */
  readonly standIns: readonly MediaKind[];
  release(): void;
}

/**
 * PeerJS negotiates exactly the tracks of the stream it is given. For a call to have an audio and
 * a video sender from the start, a missing track is stood in for by a silent or blank one, which is
 * replaced with nothing right after: the sender stays and sends nothing, ready for a real track.
 */
export function negotiableStream(tracks: OutgoingTracks): NegotiableStream {
  const releases: (() => void)[] = [];
  const standIns: MediaKind[] = [];
  const pick = (kind: MediaKind, real: MediaStreamTrack | null): MediaStreamTrack => {
    if (real) return real;
    const standIn = kind === 'audio' ? silentAudioTrack() : blankVideoTrack();
    releases.push(standIn.release);
    standIns.push(kind);
    return standIn.track;
  };
  const stream = new MediaStream([pick('audio', tracks.audio), pick('video', tracks.video)]);
  return { stream, standIns, release: () => releases.forEach((release) => release()) };
}

interface StandIn {
  readonly track: MediaStreamTrack;
  release(): void;
}

function silentAudioTrack(): StandIn {
  const context = new AudioContext();
  const track = context.createMediaStreamDestination().stream.getAudioTracks()[0]!;
  return {
    track,
    release: () => {
      track.stop();
      void context.close().catch(() => undefined);
    },
  };
}

function blankVideoTrack(): StandIn {
  const canvas = document.createElement('canvas');
  canvas.width = BLANK_VIDEO_SIZE;
  canvas.height = BLANK_VIDEO_SIZE;
  const track = canvas.captureStream(0).getVideoTracks()[0]!;
  return { track, release: () => track.stop() };
}
