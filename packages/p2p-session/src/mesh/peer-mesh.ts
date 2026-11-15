import type { PeerAddress, SeatId } from '../domain/identifiers.js';
import { seatOfAddress } from '../domain/peer-address.js';
import type { PeerPresence } from '../domain/presence.js';
import type { Logger } from '../ports/logger.js';
import type { PageEnvironment } from '../ports/page-environment.js';
import type { DataChannel, MediaCall, OutgoingTracks, Transport, TransportStatus } from '../ports/transport.js';
import type { SessionConfig } from '../session/session-config.js';
import { Emitter } from '../shared/emitter.js';
import { sameEntries, sameItems } from '../shared/equality.js';
import { WritableStore, type Listener, type Store, type Unsubscribe } from '../shared/store.js';
import { Dial } from './dial.js';
import { FrameEncoder, isFrame, type Frame } from './framing.js';
import { Link } from './link.js';
import { PeerReport } from './peer-report.js';

export interface PeerMessage {
  readonly from: SeatId;
  readonly type: string;
  readonly payload: unknown;
}

export interface IncomingMediaCall {
  readonly from: SeatId;
  readonly call: MediaCall;
}

export type MeshTimings = Pick<SessionConfig, 'heartbeatMs' | 'deadAfterMs' | 'hiddenDeadAfterMs' | 'dialTimeoutMs' | 'redialMaxMs'>;

const ControlFrame = {
  Ping: '_ping',
  Pong: '_pong',
  Bye: '_bye',
} as const;

const TICK_MS = 1_000;
/** A tab that is just starting up is not registered yet either: "not registered" must stand a moment. */
const UNREGISTERED_CONFIRMATION_MS = 3_000;

/** What every ping and every answer tells about the sender. Short keys: it goes out every few seconds. */
interface Hello {
  /** the sender's tab is hidden */
  readonly h: boolean;
  /** whom the sender is linked to */
  readonly l: readonly SeatId[];
}

/**
 * Keeps a link to every peer on the roster (full mesh), and heals it. Knows no host and no room
 * rules: the session tells it whom to reach.
 *
 *  - Peers are addressed by seat. The address behind a seat changes on every page load; the
 *    roster says which one is current, and links to older ones are refused.
 *  - One tick per second reconciles "whom I should be linked to" with "whom I am linked to".
 *  - Dead links are found by ping, because WebRTC can take long to notice a vanished tab. Every
 *    ping is answered at once, so a background tab, whose timers are slowed down, still proves it
 *    is alive.
 *  - Pings carry the sender's visibility, and a closing tab says goodbye, so that a silence can be
 *    told apart: left, frozen in the background, or unexplained. See presenceOf().
 *  - Pings also carry whom the sender is linked to, so that "I cannot reach X" can be checked
 *    against what the others see before anyone acts on it. See seenByOthers().
 *  - Messages of any size up to MAX_MESSAGE_CHARS: big ones are sliced to the transport's limit.
 *  - Both sides may dial at once; the duplicate is resolved the same way on both sides.
 */
export class PeerMesh {
  readonly connected: Store<readonly SeatId[]>;
  readonly presences: Store<Readonly<Record<SeatId, PeerPresence>>>;

  private readonly connectedState = new WritableStore<readonly SeatId[]>([], sameItems);
  private readonly presenceState = new WritableStore<Readonly<Record<SeatId, PeerPresence>>>({}, sameEntries);
  private readonly messages = new Emitter<PeerMessage>();
  private readonly linkUps = new Emitter<SeatId>();
  private readonly linkDowns = new Emitter<SeatId>();
  private readonly incomingCalls = new Emitter<IncomingMediaCall>();
  private readonly encoder: FrameEncoder;

  private me: SeatId | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private subscriptions: Unsubscribe[] = [];
  private lastBeatAt = 0;
  private lastTickAt = 0;
  /** Seat -> address of its current page load. Null: the tab said goodbye; nothing to dial. */
  private roster = new Map<SeatId, PeerAddress | null>();
  private readonly links = new Map<SeatId, Link>();
  private readonly dials = new Map<SeatId, Dial>();
  private readonly reports = new Map<SeatId, PeerReport>();

  constructor(
    private readonly transport: Transport,
    private readonly environment: PageEnvironment,
    private readonly namespace: string,
    private readonly timings: MeshTimings,
    private readonly logger: Logger,
  ) {
    this.encoder = new FrameEncoder(transport.maxMessageBytes);
    this.connected = this.connectedState.asReadonly();
    this.presences = this.presenceState.asReadonly();
  }

  onMessage(listener: Listener<PeerMessage>): Unsubscribe {
    return this.messages.on(listener);
  }

  /** A link became usable. Also after every repair. */
  onLinkUp(listener: Listener<SeatId>): Unsubscribe {
    return this.linkUps.on(listener);
  }

  onLinkDown(listener: Listener<SeatId>): Unsubscribe {
    return this.linkDowns.on(listener);
  }

  /** Calls from the current page load of a roster member. The listener answers or closes them. */
  onIncomingCall(listener: Listener<IncomingMediaCall>): Unsubscribe {
    return this.incomingCalls.on(listener);
  }

  // --- lifecycle ----------------------------------------------------------

  start(me: SeatId, address: PeerAddress): void {
    this.stop();
    this.me = me;
    this.lastTickAt = Date.now();
    this.subscriptions = [
      this.transport.onIncomingChannel((channel) => this.adopt(channel, false)),
      this.transport.onPeerUnavailable((peer) => this.onPeerUnavailable(peer)),
      this.transport.onIncomingCall((call) => this.onIncomingTransportCall(call)),
      this.environment.onVisibilityChange(this.onVisibilityChange),
      this.environment.onOnline(this.wake),
    ];
    this.transport.start(address);
    this.subscriptions.push(this.transport.status.subscribe((status) => this.onTransportStatus(status)));
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    for (const unsubscribe of this.subscriptions) unsubscribe();
    this.subscriptions = [];
    if (this.timer) clearInterval(this.timer);
    this.timer = null;

    // Forget everything before closing: close events re-enter, and must find nothing to repair.
    const channels = [...this.links.values()].map((link) => link.channel);
    const dials = [...this.dials.values()];
    this.links.clear();
    this.dials.clear();
    this.reports.clear();
    this.roster = new Map();
    for (const channel of channels) channel.close();
    for (const dial of dials) dial.reset();

    if (this.me !== null) this.transport.stop();
    this.me = null;
    this.publishState();
  }

  /** Call on every roster change. */
  setRoster(roster: ReadonlyMap<SeatId, PeerAddress | null>): void {
    const me = this.me;
    if (me === null) return;
    const next = new Map([...roster].filter(([seatId]) => seatId !== me));

    for (const [seatId, link] of [...this.links]) {
      const address = next.get(seatId);
      // Left the room, or came back as a new page load: this link leads to a tab that is gone.
      if (address === undefined || (address !== null && address !== link.channel.remoteAddress)) {
        this.dropLink(seatId, link.channel);
      }
    }
    for (const [seatId, dial] of [...this.dials]) {
      if (!next.has(seatId)) {
        dial.reset();
        this.dials.delete(seatId);
      } else if (this.roster.get(seatId) !== next.get(seatId)) {
        dial.reset();
      }
    }
    for (const seatId of [...this.reports.keys()]) {
      // Gone from the room, or a new page load to which the old goodbye no longer applies.
      if (next.get(seatId) !== null && this.roster.get(seatId) !== next.get(seatId)) this.reports.delete(seatId);
    }
    this.noteDeparturesFromRoster(next);
    this.roster = next;
    this.tick();
  }

  // --- messaging ----------------------------------------------------------

  send(to: SeatId, type: string, payload?: unknown): boolean {
    const link = this.links.get(to);
    if (!link?.channel.isOpen) return false;
    let frames: Frame[];
    try {
      frames = this.encoder.encode(type, payload);
    } catch (error) {
      this.logger.warn('[p2p-session] message not sent', error);
      return false;
    }
    try {
      // All slices in one go: nothing else can come between them on the ordered channel.
      for (const frame of frames) link.channel.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  broadcast(type: string, payload?: unknown, except?: SeatId): void {
    for (const seatId of [...this.links.keys()]) if (seatId !== except) this.send(seatId, type, payload);
  }

  /**
   * Tells every peer that this tab goes away: `quit` = for good ("Leave"), otherwise it is being
   * closed or reloaded. Give the messages a moment to go out before stop() where possible.
   */
  announceDeparture(quit: boolean): void {
    for (const seatId of [...this.links.keys()]) this.send(seatId, ControlFrame.Bye, { quit });
  }

  /** Calls the current page load of a seat. Each call has its own connection, whose health is the caller's business. */
  call(to: SeatId, tracks: OutgoingTracks): MediaCall | null {
    const address = this.roster.get(to);
    if (!address || !this.isRegistered) return null;
    try {
      return this.transport.call(address, tracks);
    } catch (error) {
      this.logger.warn('[p2p-session] call not started', error);
      return null;
    }
  }

  // --- what we know about the others -------------------------------------

  get connectedSeats(): SeatId[] {
    return [...this.links.keys()];
  }

  isConnected(seatId: SeatId): boolean {
    return this.links.has(seatId);
  }

  /** The player pressed "Leave": their seat can be freed right away. */
  hasQuit(seatId: SeatId): boolean {
    return !this.links.has(seatId) && this.reports.get(seatId)?.quit === true;
  }

  presenceOf(seatId: SeatId): PeerPresence {
    const report = this.reports.get(seatId);
    if (this.links.has(seatId)) return report?.hidden ? 'background' : 'active';
    const leftAt = this.leftSince(seatId);
    // A goodbye shows at once. The signaling service's word has to stand for a moment first.
    if (leftAt !== null && (report?.departedAt != null || Date.now() - leftAt >= UNREGISTERED_CONFIRMATION_MS)) return 'left';
    return report?.hidden ? 'suspended' : 'lost';
  }

  /**
   * Since when this player's tab is known to be gone, for seat purposes. A goodbye is conclusive.
   * "Not registered" counts only for a tab that was in the foreground: a frozen background tab on
   * a phone loses its signaling connection too, and comes back when the player returns.
   */
  leftSince(seatId: SeatId): number | null {
    if (this.links.has(seatId)) return null;
    const report = this.reports.get(seatId);
    if (report?.departedAt != null) return report.departedAt;
    return report?.hidden ? null : this.unregisteredSince(seatId);
  }

  /**
   * Since when this player has been out of action, whether or not they will be back. Unlike
   * leftSince() this includes frozen background tabs: a frozen host cannot do its job.
   */
  goneSince(seatId: SeatId): number | null {
    if (this.links.has(seatId)) return null;
    return this.reports.get(seatId)?.departedAt ?? this.unregisteredSince(seatId);
  }

  /** Someone we are linked to has a link to this player: then they are alive, whatever it looks like from here. */
  seenByOthers(seatId: SeatId): boolean {
    for (const linked of this.links.keys()) {
      if (linked !== seatId && this.reports.get(linked)?.links.includes(seatId)) return true;
    }
    return false;
  }

  get transportStatus(): TransportStatus {
    return this.transport.status.get();
  }

  get isRegistered(): boolean {
    return this.transportStatus === 'ready';
  }

  // --- the reconcile loop -------------------------------------------------

  private tick(): void {
    if (this.me === null) return;
    const now = Date.now();
    // Did we not run for a while (tab frozen, device asleep)? Then what we did not hear meanwhile
    // proves nothing: everybody gets a moment to answer a fresh ping first.
    const overslept = now - this.lastTickAt > this.timings.deadAfterMs / 2;
    this.lastTickAt = now;

    for (const [seatId, link] of [...this.links]) {
      const deadline = this.silenceDeadline(seatId);
      if (overslept) link.lastHeardAt = Math.max(link.lastHeardAt, now - deadline + this.timings.heartbeatMs);
      else if (now - link.lastHeardAt > deadline) this.dropLink(seatId, link.channel);
    }
    if (overslept || now - this.lastBeatAt >= this.timings.heartbeatMs) this.beat();
    if (this.isRegistered) this.dialMissing(now);
    this.publishState();
  }

  private dialMissing(now: number): void {
    for (const [seatId, address] of this.roster) {
      const dial = this.dialFor(seatId);
      // No verdict on registration here: signaling services do not answer every dial to a missing peer.
      if (dial.hasTimedOut(now, this.timings.dialTimeoutMs)) dial.fail(now);
      if (address === null || this.links.has(seatId) || !dial.isDue(now)) continue;
      if (this.reports.get(seatId)?.quit) continue; // left on purpose: nothing to repair
      let channel: DataChannel;
      try {
        channel = this.transport.connect(address);
      } catch {
        dial.fail(now);
        continue;
      }
      dial.begin(channel, now);
      this.adopt(channel, true);
    }
  }

  private beat(): void {
    this.lastBeatAt = Date.now();
    const hello = this.hello();
    for (const seatId of [...this.links.keys()]) this.send(seatId, ControlFrame.Ping, hello);
  }

  private hello(): Hello {
    return { h: this.environment.isHidden(), l: [...this.links.keys()] };
  }

  private readonly wake = (): void => {
    if (!this.environment.isHidden()) this.tick();
  };

  // Tell the peers at once, not with the next ping: a phone may freeze the tab any moment now.
  private readonly onVisibilityChange = (): void => {
    this.beat();
    this.wake();
  };

  /** A seat whose address went null in the directory: its tab said goodbye there. */
  private noteDeparturesFromRoster(next: ReadonlyMap<SeatId, PeerAddress | null>): void {
    const now = Date.now();
    for (const [seatId, address] of next) {
      if (address !== null) continue;
      const report = this.reportOf(seatId);
      if (report.departedAt !== null) continue;
      report.departedAt = now;
      // A link that is still up is probably a leftover of the closed tab. A living tab answers a
      // ping at once; if this one does not within a heartbeat, the link goes.
      const link = this.links.get(seatId);
      if (link && this.send(seatId, ControlFrame.Ping, this.hello())) {
        link.lastHeardAt = Math.min(link.lastHeardAt, now - this.silenceDeadline(seatId) + this.timings.heartbeatMs);
      }
    }
  }

  // --- transport events ---------------------------------------------------

  private onTransportStatus(status: TransportStatus): void {
    if (status !== 'ready') return;
    // (Re-)registered: what the signaling service told us before is stale, and everyone gets a fresh dial.
    for (const dial of this.dials.values()) dial.restartBackoff();
    this.tick();
  }

  private onPeerUnavailable(address: PeerAddress): void {
    const seatId = seatOfAddress(this.namespace, address);
    if (!seatId || this.roster.get(seatId) !== address) return;
    const dial = this.dials.get(seatId);
    if (!dial) return;
    const now = Date.now();
    dial.unavailableSince ??= now;
    dial.fail(now);
  }

  private onIncomingTransportCall(call: MediaCall): void {
    const seatId = seatOfAddress(this.namespace, call.remoteAddress);
    if (this.me === null || !seatId || this.roster.get(seatId) !== call.remoteAddress) {
      call.close();
      return;
    }
    this.incomingCalls.emit({ from: seatId, call });
  }

  // --- links --------------------------------------------------------------

  private adopt(channel: DataChannel, outgoing: boolean): void {
    const seatId = seatOfAddress(this.namespace, channel.remoteAddress);
    if (!seatId || this.roster.get(seatId) !== channel.remoteAddress) {
      // Not a room member, an older page load of one, or one our roster does not know yet. In the
      // last case we dial them ourselves as soon as the roster arrives.
      channel.close();
      return;
    }
    if (!outgoing) {
      const dial = this.dials.get(seatId);
      if (dial) dial.unavailableSince = null; // they dial us, so they are registered
    }
    channel.onMessage((message) => this.onChannelMessage(seatId, channel, message));
    channel.onClose(() => this.onChannelClosed(seatId, channel));
    if (channel.isOpen) this.onChannelOpen(seatId, channel, outgoing);
    else channel.onOpen(() => this.onChannelOpen(seatId, channel, outgoing));
  }

  private onChannelOpen(seatId: SeatId, channel: DataChannel, outgoing: boolean): void {
    const dial = this.dials.get(seatId);
    dial?.settle(channel);

    const current = this.links.get(seatId);
    const stale = this.roster.get(seatId) !== channel.remoteAddress; // the roster moved on during the handshake
    const redundant =
      current !== undefined &&
      current.channel !== channel &&
      this.isCanonical(seatId, current.outgoing) &&
      !this.isCanonical(seatId, outgoing);
    if (stale || redundant) {
      channel.close();
      return;
    }
    if (current && current.channel !== channel) {
      this.links.delete(seatId);
      current.channel.close();
    }

    this.links.set(seatId, new Link(channel, outgoing, Date.now()));
    dial?.succeed();
    const report = this.reports.get(seatId);
    if (report) report.departedAt = null; // here after all: whatever goodbye we heard is void
    this.send(seatId, ControlFrame.Ping, this.hello());
    this.publishState();
    this.linkUps.emit(seatId);
  }

  private onChannelMessage(seatId: SeatId, channel: DataChannel, message: unknown): void {
    const link = this.links.get(seatId);
    if (!link || link.channel !== channel || !isFrame(message)) return;
    link.lastHeardAt = Date.now(); // every slice of a big message counts: the link is busy, not silent

    const frame = link.decoder.accept(message);
    if (!frame) return;
    switch (frame.t) {
      case ControlFrame.Ping:
      case ControlFrame.Pong:
        this.onHello(seatId, frame);
        break;
      case ControlFrame.Bye:
        this.onBye(seatId, channel, frame.p);
        break;
      default:
        this.messages.emit({ from: seatId, type: frame.t, payload: frame.p });
    }
  }

  private onHello(seatId: SeatId, frame: Frame): void {
    const hello = frame.p as Partial<Hello> | undefined;
    const hidden = hello?.h === true;
    const report = this.reportOf(seatId);
    report.links = Array.isArray(hello?.l) ? hello.l.filter((linked): linked is SeatId => typeof linked === 'string') : [];
    if (report.hidden !== hidden) {
      report.hidden = hidden;
      this.publishState();
    }
    // Answer from the message handler: unlike our timers, it is not slowed down in a background tab.
    if (frame.t === ControlFrame.Ping) this.send(seatId, ControlFrame.Pong, this.hello());
  }

  private onBye(seatId: SeatId, channel: DataChannel, payload: unknown): void {
    const report = this.reportOf(seatId);
    report.departedAt = Date.now();
    report.quit = (payload as { quit?: unknown } | undefined)?.quit === true;
    this.dropLink(seatId, channel); // do not wait for the transport to notice
  }

  private onChannelClosed(seatId: SeatId, channel: DataChannel): void {
    if (this.links.get(seatId)?.channel === channel) {
      this.dropLink(seatId, channel);
      return;
    }
    const dial = this.dials.get(seatId);
    if (dial?.channel === channel) dial.fail(Date.now());
  }

  private dropLink(seatId: SeatId, channel: DataChannel): void {
    const wasCurrent = this.links.get(seatId)?.channel === channel;
    if (wasCurrent) this.links.delete(seatId); // before close(): the close event re-enters onChannelClosed
    channel.close();
    if (!wasCurrent) return;

    this.dials.get(seatId)?.repairSoon(Date.now());
    this.publishState();
    this.linkDowns.emit(seatId);
  }

  // --- helpers ------------------------------------------------------------

  /** Only while we are registered ourselves: otherwise the signaling service tells us nothing. */
  private unregisteredSince(seatId: SeatId): number | null {
    if (!this.isRegistered) return null;
    return this.dials.get(seatId)?.unavailableSince ?? null;
  }

  private silenceDeadline(seatId: SeatId): number {
    return this.reports.get(seatId)?.hidden ? this.timings.hiddenDeadAfterMs : this.timings.deadAfterMs;
  }

  /** Of the two possible links between two players, the one dialed by the smaller seat id is canonical. */
  private isCanonical(seatId: SeatId, outgoing: boolean): boolean {
    return outgoing === this.me! < seatId;
  }

  private dialFor(seatId: SeatId): Dial {
    let dial = this.dials.get(seatId);
    if (!dial) {
      dial = new Dial(this.timings.redialMaxMs);
      this.dials.set(seatId, dial);
    }
    return dial;
  }

  private reportOf(seatId: SeatId): PeerReport {
    let report = this.reports.get(seatId);
    if (!report) {
      report = new PeerReport();
      this.reports.set(seatId, report);
    }
    return report;
  }

  private publishState(): void {
    this.connectedState.set([...this.links.keys()]);
    const presences: Record<SeatId, PeerPresence> = {};
    for (const seatId of this.roster.keys()) presences[seatId] = this.presenceOf(seatId);
    this.presenceState.set(presences);
  }
}
