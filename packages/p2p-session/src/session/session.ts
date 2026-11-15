import { browserPageEnvironment, isBrowser } from '../adapters/browser-page-environment.js';
import {
  isLocalStorageAvailable,
  localStorageSessionPersistence,
  memorySessionPersistence,
} from '../adapters/session-persistence.js';
import { staticPageEnvironment } from '../adapters/static-page-environment.js';
import { newSeatId, toRoomCode, type PeerAddress, type RoomCode, type SeatId } from '../domain/identifiers.js';
import { newPeerAddress } from '../domain/peer-address.js';
import type { Room } from '../domain/room.js';
import { isTransient, problemFrom, type SessionProblem } from '../domain/session-problem.js';
import { PeerMesh, type IncomingMediaCall, type PeerMessage } from '../mesh/peer-mesh.js';
import type { Logger } from '../ports/logger.js';
import type { PageEnvironment } from '../ports/page-environment.js';
import type { RoomDirectory } from '../ports/room-directory.js';
import type { SavedSession, SessionPersistence } from '../ports/session-persistence.js';
import type { MediaCall, OutgoingTracks, Transport } from '../ports/transport.js';
import { derived, WritableStore, type Listener, type Store, type Unsubscribe } from '../shared/store.js';
import { sleep } from '../shared/time.js';
import { Membership, type MembershipEnd } from './membership.js';
import { playersOf, type Player } from './player.js';
import { assertApplicationMessageType, SessionBus, type Command, type Update } from './session-bus.js';
import { resolveSessionConfig, type SessionConfig } from './session-config.js';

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
  private membership: Membership | null = null;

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
   */
  async restore(linkedCode?: string): Promise<void> {
    if (this.phaseState.get() !== 'idle') return;
    const saved = this.loadFreshSavedSession();
    if (!saved || (linkedCode !== undefined && saved.roomCode !== toRoomCode(linkedCode))) return;

    this.beginAttempt('recovering');
    this.meState.set(saved.seatId);
    this.nameState.set(saved.name);
    let lastProblem: SessionProblem = 'network';
    for (let attempt = 1; attempt <= RECOVERY_ATTEMPTS; attempt++) {
      try {
        await this.directory.signIn();
        const address = newPeerAddress(this.config.namespace, saved.seatId);
        const claim = { seatId: saved.seatId, name: saved.name, address };
        const room = await this.directory.takeSeat(saved.roomCode, claim, 'reclaim');
        if (this.phaseState.get() === 'recovering') this.activate(room, address);
        return;
      } catch (error) {
        if (this.phaseState.get() !== 'recovering') return; // the application moved on meanwhile
        lastProblem = problemFrom(error);
        if (!isTransient(lastProblem)) {
          // The directory has spoken: the room or the seat is gone, or we may not have it.
          const rejoinable = lastProblem === 'seat-lost' ? saved.roomCode : null;
          this.returnToIdle({ problem: lastProblem, keepSaved: false, rejoinable });
          return;
        }
        if (lastProblem === 'unknown') this.logger.warn('[p2p-session] unexpected error while recovering', error);
        if (attempt < RECOVERY_ATTEMPTS) await sleep(RECOVERY_BACKOFF_MS * attempt); // most likely offline
      }
    }
    // Keeps the saved session: the next page load tries again.
    if (this.phaseState.get() === 'recovering') this.returnToIdle({ problem: lastProblem, keepSaved: true, rejoinable: null });
  }

  /** Creates a room with me as host. Throws a DirectoryError. */
  async createRoom(options: CreateRoomOptions): Promise<RoomCode> {
    const { seatId, address } = await this.prepareAttempt(options.name);
    try {
      const maxPlayers = options.maxPlayers ?? this.config.maxPlayers;
      const room = await this.directory.create({ maxPlayers, host: { seatId, name: this.nameState.get(), address } });
      this.activate(room, address);
      return room.code;
    } catch (error) {
      this.failAttempt(error);
      throw error;
    }
  }

  /** Throws a DirectoryError: not-found, full, ... */
  async joinRoom(code: string, options: JoinOptions): Promise<void> {
    const { seatId, address } = await this.prepareAttempt(options.name);
    try {
      const claim = { seatId, name: this.nameState.get(), address };
      const room = await this.directory.takeSeat(toRoomCode(code), claim, 'join');
      this.activate(room, address);
    } catch (error) {
      this.failAttempt(error);
      throw error;
    }
  }

  /** Hands the seat (and the host role) on, closes every link and forgets the saved session. */
  async leave(): Promise<void> {
    const membership = this.membership;
    this.membership = null;
    if (membership) await membership.leave();
    this.returnToIdle({ problem: null, keepSaved: false, rejoinable: null });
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

  /** Local teardown, for when the page or the application component goes away. The seat stays. */
  dispose(): void {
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

  private async prepareAttempt(name: string): Promise<{ seatId: SeatId; address: PeerAddress }> {
    if (this.membership) await this.leave();
    this.beginAttempt('joining');
    const normalized = this.normalizeName(name);
    if (normalized) this.nameState.set(normalized);
    try {
      await this.directory.signIn();
    } catch (error) {
      this.failAttempt(error);
      throw error;
    }
    const seatId = newSeatId();
    this.meState.set(seatId);
    return { seatId, address: newPeerAddress(this.config.namespace, seatId) };
  }

  private normalizeName(name: string): string {
    return name.trim().slice(0, this.config.maxNameLength);
  }

  private beginAttempt(phase: 'recovering' | 'joining'): void {
    this.problemState.set(null);
    this.rejoinableState.set(null);
    this.phaseState.set(phase);
  }

  private activate(room: Room, address: PeerAddress): void {
    const me = this.meState.get();
    if (!me) throw new Error('No seat to activate');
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
    });
    this.membership = membership;
    membership.start(room);
    this.phaseState.set('active');
  }

  private returnToIdle(end: MembershipEnd): void {
    this.membership?.stop();
    this.membership = null;
    this.bus.reset();
    this.roomState.set(null);
    this.meState.set(null);
    if (!end.keepSaved) this.persistence.clear();
    this.problemState.set(end.problem);
    this.rejoinableState.set(end.rejoinable);
    this.phaseState.set('idle');
  }

  private failAttempt(error: unknown): void {
    const problem = problemFrom(error);
    if (problem === 'unknown') this.logger.warn('[p2p-session] unexpected error', error);
    this.meState.set(null);
    this.problemState.set(problem);
    this.phaseState.set('idle');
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
