import { browserPageEnvironment, isBrowser } from '../adapters/browser-page-environment.js';
import {
  isLocalStorageAvailable,
  localStorageSessionPersistence,
  memorySessionPersistence,
} from '../adapters/session-persistence.js';
import { staticPageEnvironment } from '../adapters/static-page-environment.js';
import { newSeatId, toRoomCode, type PeerAddress, type RoomCode, type SeatId } from '../domain/identifiers.js';
import { newPeerAddress } from '../domain/peer-address.js';
import { seatOf, type Room } from '../domain/room.js';
import { DirectoryError } from '../domain/directory-error.js';
import { isTransient, problemFrom, type SessionProblem } from '../domain/session-problem.js';
import { PeerMesh, type IncomingMediaCall, type PeerMessage } from '../mesh/peer-mesh.js';
import type { Logger } from '../ports/logger.js';
import type { PageEnvironment } from '../ports/page-environment.js';
import type { RoomDirectory, SeatClaim } from '../ports/room-directory.js';
import type { SavedSession, SessionPersistence } from '../ports/session-persistence.js';
import type { MediaCall, OutgoingTracks, Transport, TransportStatus } from '../ports/transport.js';
import { derived, WritableStore, type Listener, type Store, type Unsubscribe } from '../shared/store.js';
import { sleep } from '../shared/time.js';
import { Membership, type MembershipEnd } from './membership.js';
import { playersOf, type Player } from './player.js';
import { assertApplicationMessageType, SessionBus, type Command, type Update } from './session-bus.js';
import { resolveSessionConfig, type SessionConfig } from './session-config.js';
import { AttemptSupersededError, Turns } from './turn.js';

/**
 *   idle        not in a room
 *   recovering  getting the seat back after a reload
 *   joining     creating or joining a room
 *   active      in a room
 */
export type SessionPhase = 'idle' | 'recovering' | 'joining' | 'active';

export interface SessionDependencies {
  readonly directory: RoomDirectory;
  readonly transport: Transport;
  readonly config?: Partial<SessionConfig>;
  /** Default: localStorage where available, else memory (no recovery after a reload). */
  readonly persistence?: SessionPersistence;
  /** Default: the browser page where there is one. */
  readonly environment?: PageEnvironment;
  readonly logger?: Logger;
}

export interface JoinOptions {
  readonly name: string;
}

export interface CreateRoomOptions extends JoinOptions {
  readonly maxPlayers?: number;
}

/** Media calls to and from the current page loads of the other players. */
export interface SessionMedia {
  call(to: SeatId, tracks: OutgoingTracks): MediaCall | null;
  onIncomingCall(listener: Listener<IncomingMediaCall>): Unsubscribe;
}

const RECOVERY_ATTEMPTS = 5;
const RECOVERY_BACKOFF_MS = 1_500;

export function createSession(dependencies: SessionDependencies): Session {
  return new Session(dependencies);
}

/**
 * A browser's membership in peer-to-peer rooms: rooms, seats, one host, host change, recovery
 * after a reload, and the command/update bus. One instance per page.
 */
export class Session {
  readonly config: SessionConfig;
  readonly environment: PageEnvironment;
  readonly logger: Logger;
  readonly phase: Store<SessionPhase>;
  /** Why the last attempt failed, or why we left a room on our own. Cleared by the next attempt. */
  readonly problem: Store<SessionProblem | null>;
  /** The room we just lost our seat in, to offer a rejoin. Cleared by the next attempt. */
  readonly rejoinableRoom: Store<RoomCode | null>;
  readonly room: Store<Room | null>;
  readonly roomCode: Store<RoomCode | null>;
  /** My seat while in a room. */
  readonly me: Store<SeatId | null>;
  readonly name: Store<string>;
  readonly hostId: Store<SeatId | null>;
  readonly isHost: Store<boolean>;
  readonly players: Store<readonly Player[]>;
  /** Seats with an open link right now. */
  readonly connectedPeers: Store<readonly SeatId[]>;
  /**
   * My registration with the signaling service. Not 'ready' while in a room: existing links keep
   * working, but nobody new can connect to me.
   */
  readonly signaling: Store<TransportStatus>;
  readonly media: SessionMedia;

  private readonly phaseState = new WritableStore<SessionPhase>('idle');
  private readonly problemState = new WritableStore<SessionProblem | null>(null);
  private readonly rejoinableState = new WritableStore<RoomCode | null>(null);
  private readonly roomState = new WritableStore<Room | null>(null);
  private readonly meState = new WritableStore<SeatId | null>(null);
  private readonly nameState = new WritableStore('');

  private readonly directory: RoomDirectory;
  private readonly persistence: SessionPersistence;
  private readonly mesh: PeerMesh;
  private readonly bus: SessionBus;
  private readonly pageSubscriptions: Unsubscribe[];
  private readonly turns = new Turns();
  private membership: Membership | null = null;
  /** The previous stay, still saying goodbye. The mesh is its until it is done. */
  private vacating: Promise<void> | null = null;
  /** A createRoom() or joinRoom() is under way. */
  private entering = false;
  private disposed = false;

  constructor(dependencies: SessionDependencies) {
    this.config = resolveSessionConfig(dependencies.config);
    this.directory = dependencies.directory;
    this.environment = dependencies.environment ?? (isBrowser() ? browserPageEnvironment() : staticPageEnvironment());
    this.persistence = dependencies.persistence ?? defaultPersistence(this.config.namespace);
    this.logger = dependencies.logger ?? console;
    this.mesh = new PeerMesh(dependencies.transport, this.environment, this.config.namespace, this.config, this.logger);
    this.bus = new SessionBus(this.mesh, { me: () => this.meState.get(), room: () => this.roomState.get() });

    this.phase = this.phaseState.asReadonly();
    this.problem = this.problemState.asReadonly();
    this.rejoinableRoom = this.rejoinableState.asReadonly();
    this.room = this.roomState.asReadonly();
    this.roomCode = derived([this.roomState], (room) => room?.code ?? null);
    this.me = this.meState.asReadonly();
    this.name = this.nameState.asReadonly();
    this.hostId = derived([this.roomState], (room) => room?.hostId ?? null);
    this.isHost = derived([this.roomState, this.meState], (room, me) => me !== null && room?.hostId === me);
    this.players = derived([this.roomState, this.meState, this.nameState, this.mesh.presences], playersOf);
    this.connectedPeers = this.mesh.connected;
    this.signaling = dependencies.transport.status;
    this.media = {
      call: (to, tracks) => this.mesh.call(to, tracks),
      onIncomingCall: (listener) => this.mesh.onIncomingCall(listener),
    };

    this.pageSubscriptions = [
      this.environment.onPageHide(() => this.membership?.depart()),
      this.environment.onPageRestore(() => this.onPageRestore()),
    ];
  }

  // --- entering and leaving rooms ----------------------------------------

  /**
   * Call once at startup: gets the seat back after a reload, if there is a saved session.
   * `linkedCode`: the page was opened with a link to a room. A saved session for a different room
   * is then not restored, because the link says where the player wants to be.
   *
   * createRoom(), joinRoom() and leave() may interrupt it: the old seat is then given up.
   */
  async restore(linkedCode?: string): Promise<void> {
    this.assertUsable();
    if (this.phaseState.get() !== 'idle') return;
    const saved = this.loadFreshSavedSession();
    if (!saved || (linkedCode !== undefined && saved.roomCode !== toRoomCode(linkedCode))) return;

    const turn = this.turns.begin();
    this.problemState.set(null);
    this.rejoinableState.set(null);
    this.nameState.set(saved.name);
    this.phaseState.set('recovering');
    try {
      await this.reclaimSeat(saved, () => turn.assertCurrent());
    } catch (error) {
      if (!turn.isCurrent) {
        // Moved on. A disposed session keeps the seat: the next page load may still want it.
        if (!this.disposed) this.giveUpSaved(saved);
        return;
      }
      const problem = problemFrom(error);
      // A transient problem keeps the saved session: the next page load tries again. Otherwise the
      // directory has spoken: the room or the seat is gone, or we may not have it.
      this.returnToIdle({
        problem,
        keepSaved: isTransient(problem),
        rejoinable: problem === 'seat-lost' ? saved.roomCode : null,
      });
    }
  }

  /**
   * Creates a room with me as host. Throws a DirectoryError, or an AttemptSupersededError when
   * something newer took its place. A room I am in is left only once the new one exists.
   */
  async createRoom(options: CreateRoomOptions): Promise<RoomCode> {
    const maxPlayers = options.maxPlayers ?? this.config.maxPlayers;
    const room = await this.enter(options.name, (host) => this.directory.create({ maxPlayers, host }));
    return room.code;
  }

  /**
   * Throws a DirectoryError (not-found, full, ...), or an AttemptSupersededError when something
   * newer took its place. A room I am in is left only once I have a seat in the new one, so a
   * mistyped code costs nothing.
   */
  async joinRoom(code: string, options: JoinOptions): Promise<void> {
    const roomCode = toRoomCode(code);
    if (this.membership?.code === roomCode) {
      this.turns.begin(); // staying here is the newest wish
      this.entering = false;
      await this.rename(options.name);
      return;
    }
    await this.enter(options.name, (claim) => this.directory.takeSeat(roomCode, claim, 'join'));
  }

  /**
   * Hands the seat (and the host role) on, closes every link and forgets the saved session. Also
   * calls off a create, join or restore that is under way.
   */
  async leave(): Promise<void> {
    const turn = this.turns.begin();
    this.entering = false;
    this.persistence.clear(); // first: closing the page while we say goodbye must not bring us back
    await this.vacate();
    if (turn.isCurrent) this.returnToIdle({ problem: null, keepSaved: false, rejoinable: null });
  }

  // --- host controls ------------------------------------------------------

  /**
   * Host only: takes a player's seat away and tells them so (their `problem` is 'kicked'). They
   * are free to join again with the room code. Throws a DirectoryError: 'denied' when I am not the host.
   */
  async kick(seatId: SeatId): Promise<void> {
    const { room, me } = this.asHost();
    const seat = seatOf(room, seatId);
    if (!seat) return;
    if (seatId === me) throw new RangeError('The host cannot kick itself: use leave()');
    this.bus.announceKick(seatId);
    await this.directory.evict(room.code, me, [{ seatId, address: seat.address }]);
  }

  /** Host only: makes another player host. Throws a DirectoryError: 'denied' when I am not the host. */
  async transferHost(to: SeatId): Promise<void> {
    const { room, me } = this.asHost();
    if (to !== me) await this.directory.transferHost(room.code, me, to);
  }

  /** Renames me, here and for everyone in the room. */
  async rename(name: string): Promise<void> {
    const normalized = this.normalizeName(name);
    if (!normalized) return;
    this.nameState.set(normalized);
    if (!this.membership) return;
    this.membership.save();
    try {
      await this.membership.rename(normalized);
    } catch (error) {
      this.logger.warn('[p2p-session] rename not published', error);
    }
  }

  /**
   * Local teardown, for when the page or the application component goes away. The seat stays, and
   * the stores keep their last values. A disposed session cannot be used again.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.turns.begin(); // whatever is under way finds out at its next step
    for (const unsubscribe of this.pageSubscriptions) unsubscribe();
    this.membership?.stop();
    this.membership = null;
    this.mesh.stop();
  }

  // --- messages -----------------------------------------------------------

  /**
   * Player -> host. On the host itself it is delivered locally. Returns false when it could not be
   * sent: not in a room, or no link to the host right now. A sent command may still be lost in a
   * host change.
   */
  sendCommand(type: string, payload?: unknown): boolean {
    assertApplicationMessageType(type);
    return this.bus.sendCommand(type, payload);
  }

  /** Host only: to everyone, or just to `to`. Returns false when we are not the host. */
  publishUpdate(type: string, payload?: unknown, to?: SeatId): boolean {
    assertApplicationMessageType(type);
    return this.bus.publishUpdate(type, payload, to);
  }

  /** Host only: commands of all players, the host's own included. */
  onCommand(listener: Listener<Command>): Unsubscribe {
    return this.bus.onCommand(listener);
  }

  /** Everyone: updates published by the room's current host. All others are dropped. */
  onUpdate(listener: Listener<Update>): Unsubscribe {
    return this.bus.onUpdate(listener);
  }

  /** Peer to peer, past the host. Returns false when there is no open link to `to`. */
  sendTo(to: SeatId, type: string, payload?: unknown): boolean {
    assertApplicationMessageType(type);
    return this.mesh.send(to, type, payload);
  }

  broadcast(type: string, payload?: unknown): void {
    assertApplicationMessageType(type);
    this.mesh.broadcast(type, payload);
  }

  onMessage(listener: Listener<PeerMessage>): Unsubscribe {
    return this.bus.onDirectMessage(listener);
  }

  /** A link became usable, also after every repair. The host can answer with a snapshot. */
  onPeerConnected(listener: Listener<SeatId>): Unsubscribe {
    return this.mesh.onLinkUp(listener);
  }

  onPeerDisconnected(listener: Listener<SeatId>): Unsubscribe {
    return this.mesh.onLinkDown(listener);
  }

  isConnected(seatId: SeatId): boolean {
    return this.mesh.isConnected(seatId);
  }

  // --- internals ----------------------------------------------------------

  /** The way into a room, shared by create and join. */
  private async enter(name: string, takeSeat: (claim: SeatClaim) => Promise<Room>): Promise<Room> {
    this.assertUsable();
    const turn = this.turns.begin();
    const seatId = newSeatId();
    const claim: SeatClaim = {
      seatId,
      name: this.normalizeName(name) || this.nameState.get(),
      address: newPeerAddress(this.config.namespace, seatId),
    };
    this.entering = true;
    this.problemState.set(null);
    this.rejoinableState.set(null);
    if (!this.membership) {
      this.nameState.set(claim.name);
      this.phaseState.set('joining');
    }

    let room: Room | null = null;
    try {
      await this.directory.signIn();
      turn.assertCurrent();
      room = await takeSeat(claim);
      turn.assertCurrent();
      if (this.membership) this.phaseState.set('joining'); // the new seat is ours: now the old one can go
      await this.vacate();
      turn.assertCurrent();
      this.activate(room, seatId, claim.address, claim.name);
      return room;
    } catch (error) {
      if (room) this.release(room.code, seatId); // nobody is going to use this seat
      if (!turn.isCurrent) throw new AttemptSupersededError();
      this.failAttempt(error);
      throw error;
    }
  }

  private async reclaimSeat(saved: SavedSession, assertCurrent: () => void): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.directory.signIn();
        assertCurrent();
        const address = newPeerAddress(this.config.namespace, saved.seatId);
        const room = await this.directory.takeSeat(saved.roomCode, { seatId: saved.seatId, name: saved.name, address }, 'reclaim');
        assertCurrent();
        this.activate(room, saved.seatId, address, saved.name);
        return;
      } catch (error) {
        assertCurrent();
        const problem = problemFrom(error);
        if (problem === 'unknown') this.logger.warn('[p2p-session] unexpected error while recovering', error);
        if (!isTransient(problem) || attempt >= RECOVERY_ATTEMPTS) throw error;
        await sleep(RECOVERY_BACKOFF_MS * attempt); // most likely offline
        assertCurrent();
      }
    }
  }

  /** Leaves the room we are in, or waits for a goodbye that is already under way. */
  private vacate(): Promise<void> {
    const membership = this.membership;
    if (membership) {
      this.membership = null;
      this.vacating = membership.leave().then(() => {
        this.vacating = null;
        this.clearRoom();
      });
    }
    return this.vacating ?? Promise.resolve();
  }

  /** Gives up a seat we hold in the directory but are not going to use. Best effort. */
  private release(code: RoomCode, seatId: SeatId): void {
    this.directory
      .leave(code, seatId, [])
      .catch((error: unknown) => this.logger.warn('[p2p-session] unused seat not given up', error));
  }

  private giveUpSaved(saved: SavedSession): void {
    this.release(saved.roomCode, saved.seatId);
    if (this.persistence.load()?.seatId === saved.seatId) this.persistence.clear();
  }

  private asHost(): { room: Room; me: SeatId } {
    const room = this.roomState.get();
    const me = this.meState.get();
    if (!room || !me || !this.membership || room.hostId !== me) throw new DirectoryError('denied', 'Only the host may do this');
    return { room, me };
  }

  private assertUsable(): void {
    if (this.disposed) throw new Error('The session was disposed');
  }

  private normalizeName(name: string): string {
    return name.trim().slice(0, this.config.maxNameLength);
  }

  private activate(room: Room, me: SeatId, address: PeerAddress, name: string): void {
    this.entering = false;
    this.meState.set(me);
    this.nameState.set(name);
    this.problemState.set(null);
    this.rejoinableState.set(null);
    this.bus.reset();
    const membership = new Membership(room.code, me, address, {
      directory: this.directory,
      mesh: this.mesh,
      config: this.config,
      environment: this.environment,
      logger: this.logger,
      currentName: () => this.nameState.get(),
      roomChanged: (changed) => {
        this.roomState.set(changed);
        this.bus.deliverHeldUpdates();
      },
      ended: (end) => {
        if (this.membership !== membership) return;
        this.membership = null;
        this.returnToIdle(end);
      },
      save: () => this.save(room.code),
      wasKicked: () => this.bus.wasKicked,
    });
    this.membership = membership;
    membership.start(room);
    this.phaseState.set('active');
  }

  private returnToIdle(end: MembershipEnd): void {
    this.membership?.stop();
    this.membership = null;
    this.clearRoom();
    if (!end.keepSaved) this.persistence.clear();
    this.problemState.set(end.problem);
    this.rejoinableState.set(end.rejoinable);
    // The room we were in may close under us while we are on our way into another one.
    this.phaseState.set(this.entering ? 'joining' : 'idle');
  }

  private clearRoom(): void {
    this.bus.reset();
    this.roomState.set(null);
    this.meState.set(null);
  }

  private failAttempt(error: unknown): void {
    this.entering = false;
    const problem = problemFrom(error);
    if (problem === 'unknown') this.logger.warn('[p2p-session] unexpected error', error);
    this.problemState.set(problem);
    if (!this.membership) this.phaseState.set('idle'); // else we are still where we were
  }

  /** Back from the back/forward cache after we said goodbye: start over, like a reload would. */
  private onPageRestore(): void {
    if (!this.membership?.hasDeparted) return;
    this.membership.stop();
    this.membership = null;
    this.returnToIdle({ problem: null, keepSaved: true, rejoinable: null });
    void this.restore();
  }

  private save(roomCode: RoomCode): boolean {
    const seatId = this.meState.get();
    if (!seatId) return false;
    return this.persistence.save({ seatId, name: this.nameState.get(), roomCode, savedAt: Date.now() });
  }

  private loadFreshSavedSession(): SavedSession | null {
    const saved = this.persistence.load();
    if (saved && Date.now() - saved.savedAt < this.config.savedSessionTtlMs) return saved;
    this.persistence.clear();
    return null;
  }
}

function defaultPersistence(namespace: string): SessionPersistence {
  return isLocalStorageAvailable() ? localStorageSessionPersistence(`${namespace}:session`) : memorySessionPersistence();
}
