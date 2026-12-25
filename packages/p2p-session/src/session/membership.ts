import type { PeerAddress, RoomCode, SeatId } from '../domain/identifiers.js';
import { isHostAbsent, maySeatBeReleased, successionRank, type AbsenceEvidence } from '../domain/liveness.js';
import { newPeerAddress } from '../domain/peer-address.js';
import { isSeated, rosterOf, seatCount, seatOf, type Room, type Seat } from '../domain/room.js';
import type { SessionProblem } from '../domain/session-problem.js';
import type { PeerMesh } from '../mesh/peer-mesh.js';
import type { Logger } from '../ports/logger.js';
import type { PageEnvironment } from '../ports/page-environment.js';
import type { RoomDirectory } from '../ports/room-directory.js';
import { SingleFlight } from '../shared/single-flight.js';
import type { Unsubscribe } from '../shared/store.js';
import { settleWithin } from '../shared/time.js';
import { elapsedSince, HostSignOfLife, UnreachabilityClock } from './liveness-trackers.js';
import type { SessionConfig } from './session-config.js';

export interface MembershipEnd {
  readonly problem: SessionProblem | null;
  /** Keep the saved session: another tab uses it, or the next page load should try again. */
  readonly keepSaved: boolean;
  /** The room we lost our seat in, so that the application can offer a one-tap rejoin. */
  readonly rejoinable: RoomCode | null;
}

export interface MembershipContext {
  readonly directory: RoomDirectory;
  readonly mesh: PeerMesh;
  readonly config: SessionConfig;
  readonly environment: PageEnvironment;
  readonly logger: Logger;
  readonly currentName: () => string;
  readonly roomChanged: (room: Room) => void;
  readonly ended: (end: MembershipEnd) => void;
  readonly save: () => boolean;
  /** The host told us that it is taking our seat away. */
  readonly wasKicked: () => boolean;
}

const MAINTENANCE_INTERVAL_MS = 1_000;
/** The maintenance timer did not run for this long: we were asleep (tab frozen, laptop closed). */
const ASLEEP_AFTER_MS = 5_000;
/** Another page load of ours has published a newer address for this long: it holds the seat now. */
const SUPERSEDED_AFTER_MS = 5_000;
const REWATCH_DELAY_MS = 3_000;
const TOUCH_RETRY_MS = 10_000;
/** Keeps the saved session's age relative to the last activity. */
const RESAVE_INTERVAL_MS = 30_000;
const LEAVE_PUBLISH_TIMEOUT_MS = 3_000;

/**
 * One stay in one room, from taking the seat to leaving it. Roles are never stored locally: "am I
 * host?" is always read from the room, so a reloaded former host simply finds that someone else
 * took over.
 *
 * How a player gets out of the room, and how long the seat stays (see SessionConfig):
 *
 *   "Leave"                       frees the seat at once; the peers are told directly as well
 *   tab closed or reloaded        says goodbye on the way out, to the peers and in the directory.
 *                                 The seat is kept for leftGraceMs for a reload to pick it up.
 *   tab gone without a goodbye    (crash, killed in the background): found by ping. Freed after
 *                                 leftGraceMs once the signaling service confirms the tab is gone,
 *                                 else after seatGraceMs.
 *   tab in the background         stays. If the device freezes it, the seat is kept for seatGraceMs.
 *   any of these to the host      another player takes over first (follower duties), then the same applies
 */
export class Membership {
  private room: Room | null = null;
  private stopWatching: Unsubscribe | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private leaving = false;
  private departed = false;
  private seenSeated = false;
  private lastMaintenanceAt = Date.now();
  private lastTouchAt = 0;
  private lastSavedAt = 0;
  private supersededSince: number | null = null;
  private hostAbsentSince: number | null = null;
  private readonly unreachable = new UnreachabilityClock();
  private readonly hostSignOfLife = new HostSignOfLife();
  private readonly jobs: SingleFlight;

  constructor(
    readonly code: RoomCode,
    readonly me: SeatId,
    private address: PeerAddress,
    private readonly context: MembershipContext,
  ) {
    this.jobs = new SingleFlight((job, error) => context.logger.warn(`[p2p-session] ${job} failed`, error));
  }

  /** The tab said goodbye (page hide). Nothing is done until the page is either gone or restored. */
  get hasDeparted(): boolean {
    return this.departed;
  }

  /** `seated`: the room as returned by the directory when we took the seat. */
  start(seated: Room): void {
    this.context.mesh.start(this.me, this.address);
    this.apply(seated);
    this.watch();
    this.timer = setInterval(() => this.maintain(), MAINTENANCE_INTERVAL_MS);
    this.save();
  }

  /** Local teardown only: the seat stays in the directory. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.stopWatching?.();
    this.stopWatching = null;
    this.context.mesh.stop();
  }

  /** Gives up the seat (and the host role), and tells the peers. */
  async leave(): Promise<void> {
    this.leaving = true; // our own removal must not look like an eviction
    this.stopWatching?.();
    this.stopWatching = null;
    // The peers first, directly: they show us as gone at once, and the host frees our seat itself
    // should our own directory write not make it (bad network, page closed too early).
    this.context.mesh.announceDeparture(true);
    const published = this.context.directory
      .leave(this.code, this.me, this.context.mesh.connectedSeats)
      .catch((error: unknown) => this.context.logger.warn('[p2p-session] leave not published', error));
    await settleWithin(published, LEAVE_PUBLISH_TIMEOUT_MS); // never hang the application on a bad connection
    this.stop();
  }

  /**
   * The page is being closed, reloaded or navigated away from. Says goodbye twice, because neither
   * way is certain while a page dies: to the peers (fast), and in the directory (a request the
   * browser finishes without us). A reload is back within leftGraceMs and keeps the seat.
   */
  depart(): void {
    if (this.leaving || this.stopped || this.departed) return;
    this.departed = true;
    this.save();
    this.context.directory.announceDeparture(this.code, this.me);
    this.context.mesh.announceDeparture(false);
    this.context.mesh.stop(); // closes the links and deregisters, so the peers notice even without the message
  }

  async rename(name: string): Promise<void> {
    await this.context.directory.takeSeat(this.code, { seatId: this.me, name, address: this.address }, 'reclaim');
  }

  save(): void {
    if (this.context.save()) this.lastSavedAt = Date.now();
  }

  // --- the room as the directory sees it ---------------------------------

  private watch(): void {
    this.stopWatching = this.context.directory.watch(
      this.code,
      (room) => this.onRoomChanged(room),
      (error) => {
        this.context.logger.warn('[p2p-session] room watch failed, watching again', error);
        this.stopWatching = null;
        setTimeout(() => {
          if (!this.stopped && !this.leaving) this.watch();
        }, REWATCH_DELAY_MS);
      },
    );
  }

  private onRoomChanged(room: Room | null): void {
    if (this.leaving || this.stopped) return;
    if (!room) {
      this.end({ problem: 'room-closed', keepSaved: false, rejoinable: null }); // the last player left, or it expired
      return;
    }
    if (!isSeated(room, this.me)) {
      // Conclusive only once we have seen ourselves seated: the first snapshot may come from a
      // cache that predates our join.
      if (!this.seenSeated) return;
      const kicked = this.context.wasKicked();
      this.end({ problem: kicked ? 'kicked' : 'seat-lost', keepSaved: false, rejoinable: kicked ? null : this.code });
      return;
    }
    this.seenSeated = true;
    this.apply(room);
  }

  private apply(room: Room): void {
    if (room.hostId !== this.room?.hostId) this.hostAbsentSince = null;
    this.room = room;
    this.hostSignOfLife.observe(room, Date.now());
    this.context.roomChanged(room);
    if (!this.departed) this.context.mesh.setRoster(rosterOf(room));
  }

  private end(end: MembershipEnd): void {
    if (this.stopped) return;
    this.stop();
    this.context.ended(end);
  }

  // --- self-healing duties, once per second ------------------------------

  private maintain(): void {
    const room = this.room;
    // Departed: the page is on its way out. Above all, do not take the goodbye back.
    if (this.stopped || this.leaving || this.departed || !room) return;
    const { mesh, environment } = this.context;
    const now = Date.now();

    // Have we been away ourselves? Asleep: this timer did not run. Cut off: no network or no
    // signaling, so nobody could reach us. Either way the others' silence proves nothing.
    const asleep = now - this.lastMaintenanceAt > ASLEEP_AFTER_MS;
    const online = environment.isOnline();
    this.lastMaintenanceAt = now;
    if (asleep || !online) this.hostSignOfLife.restartCount(now); // the room snapshot may be just as stale

    if (mesh.transportStatus === 'address-rejected') {
      this.jobs.run('republish', () => this.republish({ freshAddress: true }));
      return;
    }
    if (!this.checkOwnSeat(room, now)) return;

    const cutOff = !online || !mesh.isRegistered;
    this.unreachable.update(room, this.me, now, asleep || cutOff, (seatId) => mesh.isConnected(seatId));
    if (room.hostId === this.me) {
      this.hostAbsentSince = null;
      this.performHostDuties(room, now);
    } else {
      this.performFollowerDuties(room, now);
    }

    if (now - this.lastSavedAt > RESAVE_INTERVAL_MS) this.save();
  }

  /** Returns false when the membership ended. */
  private checkOwnSeat(room: Room, now: number): boolean {
    const seat = seatOf(room, this.me);
    if (seat?.address === null) {
      // Our goodbye stands in the directory although we are here: it overtook a reload, or the page
      // was not closed after all. Take it back before the host frees the seat.
      this.jobs.run('republish', () => this.republish({ freshAddress: false }));
    } else if (seat && seat.address !== this.address) {
      // Another page load of the same player published a newer address: we are the stale one.
      this.supersededSince ??= now;
      if (now - this.supersededSince > SUPERSEDED_AFTER_MS) {
        this.end({ problem: 'superseded', keepSaved: true, rejoinable: null }); // the other tab uses the saved session
        return false;
      }
    } else {
      this.supersededSince = null;
    }
    return true;
  }

  private performHostDuties(room: Room, now: number): void {
    const { directory, mesh, config } = this.context;

    // Keeps the room alive in the directory, and refreshes our own lastSeen: the sign of life the
    // followers fall back on.
    if (now - this.lastTouchAt >= config.roomTouchMs) {
      this.lastTouchAt = now - config.roomTouchMs + TOUCH_RETRY_MS; // should it fail: again soon
      this.jobs.run('touch', async () => {
        await directory.touch(this.code, this.me, mesh.connectedSeats);
        this.lastTouchAt = Date.now();
      });
    }

    const releasable = Object.values(room.seats).filter(
      (seat) => seat.id !== this.me && !mesh.isConnected(seat.id) && maySeatBeReleased(this.seatAbsence(seat, now), config),
    );
    if (releasable.length > 0) {
      // Only these page loads: whoever is back by the time the write lands keeps the seat.
      const incarnations = releasable.map((seat) => ({ seatId: seat.id, address: seat.address }));
      this.jobs.run('evict', () => directory.evict(this.code, this.me, incarnations));
    }
  }

  private performFollowerDuties(room: Room, now: number): void {
    const { directory, mesh, config } = this.context;
    const host = room.hostId;
    if (mesh.isConnected(host)) {
      this.hostAbsentSince = null;
      return;
    }
    const absent = isHostAbsent(
      {
        quit: mesh.hasQuit(host),
        goneFor: elapsedSince(mesh.goneSince(host), now),
        unreachableFor: this.unreachable.durationFor(host, now),
        seenByOthers: mesh.seenByOthers(host),
        hasWitnesses: mesh.connectedSeats.length > 0 || seatCount(room) === 2,
        signOfLifeAge: this.hostSignOfLife.age(now),
      },
      config,
    );
    if (!absent) {
      this.hostAbsentSince = null;
      return;
    }
    this.hostAbsentSince ??= now;

    const rank = successionRank(room, this.me, (seatId) => mesh.isConnected(seatId));
    if (rank < 0 || now - this.hostAbsentSince < rank * config.takeoverStaggerMs) return;
    // The directory decides: its compare-and-set lets exactly one candidate win; the others see the new host.
    this.jobs.run('claim-host', () => directory.claimHost(this.code, this.me, host));
  }

  private seatAbsence(seat: Seat, now: number): AbsenceEvidence {
    const { mesh } = this.context;
    return {
      quit: mesh.hasQuit(seat.id),
      goneFor: elapsedSince(mesh.leftSince(seat.id), now),
      unreachableFor: this.unreachable.durationFor(seat.id, now),
      seenByOthers: mesh.seenByOthers(seat.id),
    };
  }

  /**
   * Puts our address (back) into the directory. With a fresh address the transport registers
   * anew, for when the signaling service refused the old one.
   */
  private async republish({ freshAddress }: { freshAddress: boolean }): Promise<void> {
    const { directory, mesh, config } = this.context;
    const address = freshAddress ? newPeerAddress(config.namespace, this.me) : this.address;
    await directory.takeSeat(this.code, { seatId: this.me, name: this.context.currentName(), address }, 'reclaim');
    if (!freshAddress || this.stopped || this.leaving) return;
    this.address = address;
    mesh.start(this.me, address);
    if (this.room) mesh.setRoster(rosterOf(this.room));
  }
}
