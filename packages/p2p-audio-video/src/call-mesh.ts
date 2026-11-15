import {
  sameEntries,
  WritableStore,
  type IncomingMediaCall,
  type MediaCall,
  type MediaKind,
  type OutgoingTracks,
  type SeatId,
  type Session,
  type Store,
  type Unsubscribe,
} from '@ningelschlingel/p2p-session';

interface ActiveCall {
  readonly call: MediaCall;
  readonly since: number;
  remote: MediaStream | null;
  disconnectedSince: number | null;
  readonly subscriptions: Unsubscribe[];
}

interface Backoff {
  attempts: number;
  nextAttemptAt: number;
}

const RECONCILE_INTERVAL_MS = 1_000;
const CONNECT_TIMEOUT_MS = 12_000;
/** ICE "disconnected" often recovers on its own. */
const DISCONNECTED_GRACE_MS = 6_000;
/** A call may come in before the caller's "I am in the call" announcement. */
const ADOPT_GRACE_MS = 3_000;
const FIRST_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10_000;

/**
 * Keeps one call with every target and collects what they send. Like the session's data links, a
 * reconcile loop compares "should have a call" with "has a call" and repairs the difference, so a
 * dropped call or a reloaded peer heals by itself.
 *
 *  - Only the player with the smaller seat id dials, so the two never call each other at once.
 *  - A call is attempted only while the data link is up: that proves the peer is reachable now.
 *  - Every call carries one audio and one video sender from the start: turning the camera on or
 *    off later replaces a track, without a new negotiation.
 */
export class CallMesh {
  /** What each peer sends, once it arrived. */
  readonly remoteStreams: Store<Readonly<Record<SeatId, MediaStream>>>;

  private readonly remoteStreamsValue = new WritableStore<Readonly<Record<SeatId, MediaStream>>>({}, sameEntries);
  private readonly calls = new Map<SeatId, ActiveCall>();
  private readonly backoff = new Map<SeatId, Backoff>();
  private readonly subscriptions: Unsubscribe[];
  private outgoing: OutgoingTracks = { audio: null, video: null };
  private targets = new Set<SeatId>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly session: Session,
    private readonly onError: (message: string, error: unknown) => void,
  ) {
    this.remoteStreams = this.remoteStreamsValue.asReadonly();
    this.subscriptions = [
      session.media.onIncomingCall((incoming) => this.onIncomingCall(incoming)),
      session.onPeerDisconnected((seatId) => this.backoff.delete(seatId)), // a fresh start once the link is back
    ];
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }

  start(tracks: OutgoingTracks): void {
    this.stop();
    this.outgoing = tracks;
    this.timer = setInterval(() => this.reconcile(), RECONCILE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const seatId of [...this.calls.keys()]) this.hangUp(seatId);
    this.outgoing = { audio: null, video: null };
    this.targets.clear();
    this.backoff.clear();
  }

  dispose(): void {
    this.stop();
    for (const unsubscribe of this.subscriptions) unsubscribe();
  }

  /** Everyone to keep a call with right now. */
  setTargets(seatIds: Iterable<SeatId>): void {
    this.targets = new Set(seatIds);
    this.reconcile();
  }

  setTrack(kind: MediaKind, track: MediaStreamTrack | null): void {
    this.outgoing = { ...this.outgoing, [kind]: track };
    for (const { call } of this.calls.values()) {
      call.replaceTrack(kind, track).catch((error: unknown) => this.onError(`${kind} track not replaced`, error));
    }
  }

  // --- reconcile ----------------------------------------------------------

  private reconcile(): void {
    if (!this.isRunning) return;
    const now = Date.now();
    for (const [seatId, active] of [...this.calls]) this.checkCall(seatId, active, now);

    const me = this.session.me.get();
    if (!me) return;
    for (const seatId of this.targets) {
      if (this.calls.has(seatId) || !this.session.isConnected(seatId)) continue;
      if (me > seatId) continue; // they dial us
      const backoff = this.backoff.get(seatId);
      if (backoff && now < backoff.nextAttemptAt) continue;
      const call = this.session.media.call(seatId, this.outgoing);
      if (call) this.adopt(seatId, call);
      else this.fail(seatId);
    }
  }

  private checkCall(seatId: SeatId, active: ActiveCall, now: number): void {
    if (!this.targets.has(seatId)) {
      if (now - active.since > ADOPT_GRACE_MS) this.hangUp(seatId);
      return;
    }
    const state = active.call.connectionState;
    if (state === 'failed' || state === 'closed') {
      this.fail(seatId);
    } else if (state === 'disconnected') {
      active.disconnectedSince ??= now;
      if (now - active.disconnectedSince > DISCONNECTED_GRACE_MS) this.fail(seatId);
    } else {
      active.disconnectedSince = null;
      if (!active.remote && now - active.since > CONNECT_TIMEOUT_MS) this.fail(seatId);
    }
  }

  private onIncomingCall({ from, call }: IncomingMediaCall): void {
    if (!this.isRunning) {
      call.close(); // not in the call
      return;
    }
    if (this.calls.has(from)) this.hangUp(from); // they started over, for example after a reload
    call.answer(this.outgoing);
    this.adopt(from, call);
  }

  private adopt(seatId: SeatId, call: MediaCall): void {
    const active: ActiveCall = { call, since: Date.now(), remote: null, disconnectedSince: null, subscriptions: [] };
    this.calls.set(seatId, active);
    active.subscriptions.push(
      call.onRemoteStream((stream) => {
        if (this.calls.get(seatId) !== active) return;
        active.remote = stream;
        this.backoff.delete(seatId);
        this.publish();
      }),
      call.onClose(() => {
        if (this.calls.get(seatId) === active) this.fail(seatId);
      }),
    );
  }

  /** Hang up, and try again later with exponential back-off. */
  private fail(seatId: SeatId): void {
    this.hangUp(seatId);
    const backoff = this.backoff.get(seatId) ?? { attempts: 0, nextAttemptAt: 0 };
    backoff.attempts++;
    backoff.nextAttemptAt = Date.now() + Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (backoff.attempts - 1));
    this.backoff.set(seatId, backoff);
  }

  private hangUp(seatId: SeatId): void {
    const active = this.calls.get(seatId);
    if (!active) return;
    this.calls.delete(seatId); // before close(): its close event re-enters fail()
    for (const unsubscribe of active.subscriptions) unsubscribe();
    active.call.close();
    this.publish();
  }

  private publish(): void {
    const streams: Record<SeatId, MediaStream> = {};
    for (const [seatId, { remote }] of this.calls) if (remote) streams[seatId] = remote;
    this.remoteStreamsValue.set(streams);
  }
}
