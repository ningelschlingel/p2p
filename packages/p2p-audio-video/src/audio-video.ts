import {
  derived,
  sameItems,
  subscribeToChanges,
  WritableStore,
  type PeerMessage,
  type Player,
  type SeatId,
  type Session,
  type SessionPhase,
  type Store,
  type Unsubscribe,
} from '@ningelschlingel/p2p-session';
import { CallMesh } from './call-mesh.js';
import { CaptureDevice, type DeviceState } from './capture-device.js';
import { VoiceActivity } from './voice-activity.js';

export interface AudioVideoOptions {
  /**
   * Join the call again after a reload, when the tab was in it and got its seat back in the same
   * room. Default: false, because it starts the microphone without a click wherever the browser
   * remembers the permission.
   */
  readonly rejoinAfterReload?: boolean;
  /** How to capture the microphone. Default: echo cancellation, noise suppression and automatic gain. */
  readonly microphone?: MediaTrackConstraints;
  /** How to capture the camera. Default: 640x480 at 24 frames per second. */
  readonly camera?: MediaTrackConstraints;
}

export interface CallMember {
  readonly inCall: boolean;
  /** In the call with a working microphone, muted or not: can talk when they want to. */
  readonly mic: boolean;
  readonly muted: boolean;
  readonly speaking: boolean;
  readonly camera: boolean;
  /** Their media reaches us. Always true for me while in the call. */
  readonly connected: boolean;
  /** I chose not to hear them. */
  readonly locallyMuted: boolean;
  /** What they send, for a <video> or <audio> element. Null for me, and until it arrives. */
  readonly stream: MediaStream | null;
}

/** What every player announces about itself, peer to peer. */
interface Announcement {
  readonly inCall: boolean;
  readonly mic: boolean;
  readonly muted: boolean;
  readonly speaking: boolean;
  readonly camera: boolean;
}

const ANNOUNCEMENT_TYPE = 'av:state';
/** "Tell me your state": from a player whose application opened the call only after the links came up. */
const ASK_TYPE = 'av:ask';
const NOT_IN_CALL: Announcement = { inCall: false, mic: false, muted: false, speaking: false, camera: false };

const MICROPHONE_CONSTRAINTS: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const CAMERA_CONSTRAINTS: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } };

export function createAudioVideo(session: Session, options: AudioVideoOptions = {}): AudioVideo {
  return new AudioVideo(session, options);
}

/**
 * Voice and video calls among the players of a room, over the session's full mesh. No host is
 * involved: who is in the call, muted, speaking or on camera is announced to every peer directly,
 * and each pair of players in the call keeps one call.
 *
 * The module gives state and streams; the application renders them. Join from a click: browsers
 * start media only on a user gesture.
 */
export class AudioVideo {
  readonly joined: Store<boolean>;
  readonly joining: Store<boolean>;
  /** My mute switch. */
  readonly muted: Store<boolean>;
  readonly microphone: Store<DeviceState>;
  readonly camera: Store<DeviceState>;
  /** My own camera, for a preview. */
  readonly cameraTrack: Store<MediaStreamTrack | null>;
  /** Voice on my microphone while muted: the application can remind me. */
  readonly talkingWhileMuted: Store<boolean>;
  /** Call state of every player in the room, me included. */
  readonly members: Store<Readonly<Record<SeatId, CallMember>>>;

  private readonly joinedValue = new WritableStore(false);
  private readonly joiningValue = new WritableStore(false);
  private readonly mutedValue = new WritableStore(false);
  private readonly announcements = new WritableStore<Readonly<Record<SeatId, Announcement>>>({});
  private readonly locallyMutedValue = new WritableStore<ReadonlySet<SeatId>>(new Set());
  private readonly ownAnnouncement: Store<Announcement>;
  private readonly mic: CaptureDevice;
  private readonly cam: CaptureDevice;
  private readonly voice: VoiceActivity;
  private readonly calls: CallMesh;
  private readonly rejoinAfterReload: boolean;
  private readonly rejoinKey: string;
  private previousPhase: SessionPhase | null = null;
  /** Increased by every join and leave: a join that finishes late is then dropped. */
  private joinAttempt = 0;
  private disposed = false;
  private readonly subscriptions: Unsubscribe[];

  constructor(
    private readonly session: Session,
    options: AudioVideoOptions = {},
  ) {
    this.rejoinAfterReload = options.rejoinAfterReload ?? false;
    this.rejoinKey = `${session.config.namespace}:audio-video:joined`;
    this.mic = new CaptureDevice('audio', options.microphone ?? MICROPHONE_CONSTRAINTS, session.environment);
    this.cam = new CaptureDevice('video', options.camera ?? CAMERA_CONSTRAINTS, session.environment);
    this.voice = new VoiceActivity(session.environment);
    this.calls = new CallMesh(session, (message, error) => session.logger.warn(`[p2p-audio-video] ${message}`, error));

    this.joined = this.joinedValue.asReadonly();
    this.joining = this.joiningValue.asReadonly();
    this.muted = this.mutedValue.asReadonly();
    this.microphone = this.mic.state;
    this.camera = this.cam.state;
    this.cameraTrack = this.cam.track;
    this.talkingWhileMuted = derived(
      [this.joinedValue, this.mutedValue, this.voice.speaking],
      (joined, muted, speaking) => joined && muted && speaking,
    );
    this.ownAnnouncement = derived(
      [this.joinedValue, this.mutedValue, this.mic.state, this.voice.speaking, this.cam.state],
      announcementOf,
      sameAnnouncement,
    );
    this.members = derived(
      [session.players, this.announcements, this.calls.remoteStreams, session.connectedPeers, this.locallyMutedValue, this.ownAnnouncement],
      membersOf,
    );
    const targets = derived(
      [this.joinedValue, this.members, session.me],
      (joined, members, me) => (joined ? othersInCall(members, me) : []),
      sameItems,
    );

    this.subscriptions = [
      session.onMessage((message) => this.onMessage(message)),
      // A new or repaired link, also to a peer that just reloaded, learns our state at once.
      session.onPeerConnected((seatId) => session.sendTo(seatId, ANNOUNCEMENT_TYPE, this.ownAnnouncement.get())),
      subscribeToChanges(this.ownAnnouncement, (announcement) => session.broadcast(ANNOUNCEMENT_TYPE, announcement)),
      targets.subscribe((seatIds) => this.calls.setTargets(seatIds)),
      this.mic.track.subscribe((track) => this.onMicrophoneTrack(track)),
      this.mutedValue.subscribe(() => this.applyMute()),
      this.cam.track.subscribe((track) => this.calls.setTrack('video', track)),
      this.calls.remoteStreams.subscribe(() => this.applyLocalMutes()),
      this.locallyMutedValue.subscribe(() => this.applyLocalMutes()),
      session.phase.subscribe((phase) => this.onSessionPhase(phase)),
    ];
    session.broadcast(ASK_TYPE);
  }

  /** Call from a click. Without a usable microphone the player joins to listen. */
  async join(): Promise<void> {
    if (this.disposed || this.joinedValue.get() || this.joiningValue.get() || this.session.phase.get() !== 'active') return;
    const attempt = ++this.joinAttempt;
    this.joiningValue.set(true);
    try {
      await this.mic.start();
      if (attempt !== this.joinAttempt) return; // left while the prompt was open
      this.calls.start({ audio: this.mic.track.get(), video: this.cam.track.get() });
      this.joinedValue.set(true);
      this.rememberCall();
    } finally {
      if (attempt === this.joinAttempt) this.joiningValue.set(false);
    }
  }

  /** Leaves the call, or calls off joining it. Turns the camera off too, also when it was only a preview. */
  leave(): void {
    if (this.joinedValue.get() || this.joiningValue.get()) {
      this.joinAttempt++;
      this.calls.stop();
      this.mic.stop();
      this.joiningValue.set(false);
      this.joinedValue.set(false);
      this.forgetCall();
    }
    this.cam.stop();
  }

  setMuted(muted: boolean): void {
    this.mutedValue.set(muted);
  }

  toggleMute(): void {
    this.mutedValue.update((muted) => !muted);
  }

  /**
   * While in the call without a working microphone: tries to get it again, for example after the
   * user allowed access. Call from a click.
   */
  async retryMicrophone(): Promise<void> {
    if (this.joinedValue.get()) await this.mic.start();
  }

  /**
   * Which device to use, by its id from `navigator.mediaDevices.enumerateDevices()`. Switches over
   * at once when live. Returns false when the device could not be used: the previous one stays on.
   */
  setMicrophoneDevice(deviceId: string): Promise<boolean> {
    return this.mic.reconfigure({ deviceId: { exact: deviceId } });
  }

  setCameraDevice(deviceId: string): Promise<boolean> {
    return this.cam.reconfigure({ deviceId: { exact: deviceId } });
  }

  /** Call from a click. Works before joining too, for a preview. After a failure, it tries again. */
  async setCameraEnabled(enabled: boolean): Promise<void> {
    if (enabled && !this.disposed) await this.cam.start();
    else this.cam.stop();
  }

  /** Local only: stop or start hearing one player. */
  setPlayerMuted(seatId: SeatId, muted: boolean): void {
    this.locallyMutedValue.update((current) => {
      const next = new Set(current);
      if (muted) next.add(seatId);
      else next.delete(seatId);
      return next;
    });
  }

  dispose(): void {
    this.disposed = true;
    this.leave();
    this.calls.dispose();
    this.voice.stop();
    for (const unsubscribe of this.subscriptions) unsubscribe();
  }

  private onMessage(message: PeerMessage): void {
    if (message.type === ASK_TYPE) this.session.sendTo(message.from, ANNOUNCEMENT_TYPE, this.ownAnnouncement.get());
    if (message.type !== ANNOUNCEMENT_TYPE) return;
    const announcement = toAnnouncement(message.payload);
    this.announcements.update((all) => ({ ...all, [message.from]: announcement }));
  }

  private onMicrophoneTrack(track: MediaStreamTrack | null): void {
    this.applyMute();
    this.voice.follow(track);
    this.calls.setTrack('audio', track);
  }

  // A disabled track sends silence at once, without a new negotiation.
  private applyMute(): void {
    const track = this.mic.track.get();
    if (track) track.enabled = !this.mutedValue.get();
  }

  // Received tracks are ours to disable: silences one player here, and nowhere else.
  private applyLocalMutes(): void {
    const locallyMuted = this.locallyMutedValue.get();
    for (const [seatId, stream] of Object.entries(this.calls.remoteStreams.get()) as [SeatId, MediaStream][]) {
      for (const track of stream.getAudioTracks()) track.enabled = !locallyMuted.has(seatId);
    }
  }

  private onSessionPhase(phase: SessionPhase): void {
    const previous = this.previousPhase;
    this.previousPhase = phase;
    if (phase === 'active') {
      // Only the room the call was in: the memory of a call must never start the microphone elsewhere.
      const callRoom = this.takeRememberedCall();
      if (callRoom !== null && callRoom === this.session.roomCode.get()) void this.join();
      return;
    }
    // Not on the way into the first room: a camera preview in the lobby goes on.
    if (previous === 'active' || this.joiningValue.get()) this.leave();
    // The reload did not get the seat back: whatever room comes next, joining its call takes a click.
    if (phase === 'idle' && previous === 'recovering') this.forgetCall();
  }

  private rememberCall(): void {
    const room = this.session.roomCode.get();
    if (!this.rejoinAfterReload || !room) return;
    try {
      sessionStorage.setItem(this.rejoinKey, room);
    } catch {
      // storage unavailable: no rejoin after a reload
    }
  }

  /** The room whose call this tab was in before the reload. Reading it forgets it. */
  private takeRememberedCall(): string | null {
    if (!this.rejoinAfterReload) return null;
    try {
      const room = sessionStorage.getItem(this.rejoinKey);
      sessionStorage.removeItem(this.rejoinKey);
      return room;
    } catch {
      return null;
    }
  }

  private forgetCall(): void {
    if (!this.rejoinAfterReload) return;
    try {
      sessionStorage.removeItem(this.rejoinKey);
    } catch {
      // storage unavailable: nothing to forget
    }
  }
}

function announcementOf(joined: boolean, muted: boolean, microphone: DeviceState, speaking: boolean, camera: DeviceState): Announcement {
  if (!joined) return NOT_IN_CALL;
  const micLive = microphone === 'live';
  return { inCall: true, mic: micLive, muted: muted || !micLive, speaking: micLive && !muted && speaking, camera: camera === 'live' };
}

function membersOf(
  players: readonly Player[],
  announcements: Readonly<Record<SeatId, Announcement>>,
  streams: Readonly<Record<SeatId, MediaStream>>,
  connected: readonly SeatId[],
  locallyMuted: ReadonlySet<SeatId>,
  own: Announcement,
): Record<SeatId, CallMember> {
  const linked = new Set(connected);
  const members: Record<SeatId, CallMember> = {};
  for (const player of players) {
    if (player.isMe) {
      members[player.id] = { ...own, connected: own.inCall, locallyMuted: false, stream: null };
      continue;
    }
    // What a player announced holds only while we are linked: without a link, we do not know.
    const announced = linked.has(player.id) ? (announcements[player.id] ?? NOT_IN_CALL) : NOT_IN_CALL;
    const stream = streams[player.id] ?? null;
    members[player.id] = {
      ...announced,
      speaking: announced.speaking && stream !== null,
      connected: stream !== null,
      locallyMuted: locallyMuted.has(player.id),
      stream,
    };
  }
  return members;
}

function othersInCall(members: Readonly<Record<SeatId, CallMember>>, me: SeatId | null): SeatId[] {
  return (Object.entries(members) as [SeatId, CallMember][])
    .filter(([seatId, member]) => seatId !== me && member.inCall)
    .map(([seatId]) => seatId)
    .sort();
}

function toAnnouncement(payload: unknown): Announcement {
  const announced = payload as Partial<Record<keyof Announcement, unknown>> | null | undefined;
  return {
    inCall: announced?.inCall === true,
    mic: announced?.mic === true,
    muted: announced?.muted === true,
    speaking: announced?.speaking === true,
    camera: announced?.camera === true,
  };
}

function sameAnnouncement(a: Announcement, b: Announcement): boolean {
  return a.inCall === b.inCall && a.mic === b.mic && a.muted === b.muted && a.speaking === b.speaking && a.camera === b.camera;
}
