import type { SeatId } from '../domain/identifiers.js';
import type { PeerMessage } from '../mesh/peer-mesh.js';
import type { Command, Update } from '../session/session-bus.js';
import type { Session } from '../session/session.js';
import { Emitter } from '../shared/emitter.js';
import { randomToken } from '../shared/random.js';
import { derived, subscribeToChanges, WritableStore, type Listener, type Store, type Unsubscribe } from '../shared/store.js';
import { ReplicatedLog } from './replicated-log.js';
import {
  isEntryId,
  isWellFormedEntry,
  wellFormedEntries,
  type LoggedEntry,
  type SyncAuthorization,
  type SyncEntry,
  type SyncOrdering,
  type SyncValueGuard,
} from './sync-entry.js';

interface CommonChannelOptions<T> {
  /** Keeps the messages of this channel apart from those of other channels. Letters, digits and dashes. */
  readonly name: string;
  /** The shape of a value. Must depend on the value alone; see SyncValueGuard. */
  readonly isValid: SyncValueGuard<T>;
  /** Entries kept. Older ones are dropped, on every player alike. */
  readonly maxEntries?: number;
}

export interface PeerOrderedChannelOptions<T> extends CommonChannelOptions<T> {
  readonly ordering: 'peers';
}

export interface HostOrderedChannelOptions<T> extends CommonChannelOptions<T> {
  readonly ordering: 'host';
  /** The host's rules, for example "only the player whose turn it is". Default: everything well-formed. */
  readonly authorize?: SyncAuthorization<T>;
}

export type SyncChannelOptions<T> = PeerOrderedChannelOptions<T> | HostOrderedChannelOptions<T>;

/** An ordered list of entries, replicated to every player of the room. */
export interface SyncChannel<T> {
  readonly ordering: SyncOrdering;
  /** In total order, then my own pending ones. A new room (or none) starts empty. */
  readonly entries: Store<readonly SyncEntry<T>[]>;
  /** Returns the new entry's id, or null when not in a room. */
  append(value: T): string | null;
  /** The host refused an entry of mine (by id): it is gone from `entries`. Never with peer ordering. */
  onRejected(listener: Listener<string>): Unsubscribe;
  dispose(): void;
}

const DEFAULT_MAX_ENTRIES = 500;
const ENTRY_ID_LENGTH = 12;
const CHANNEL_NAME = /^[A-Za-z0-9-]+$/;

export function createSyncChannel<T>(session: Session, options: SyncChannelOptions<T>): SyncChannel<T> {
  if (!CHANNEL_NAME.test(options.name)) throw new RangeError(`Channel name "${options.name}" must consist of letters, digits and dashes`);
  return options.ordering === 'host' ? new HostOrderedChannel(session, options) : new PeerOrderedChannel(session, options);
}

abstract class BaseChannel<T> implements SyncChannel<T> {
  abstract readonly ordering: SyncOrdering;
  readonly entries: Store<readonly SyncEntry<T>[]>;

  protected readonly log: ReplicatedLog<T>;
  protected readonly isValid: SyncValueGuard<T>;
  protected readonly pending = new WritableStore<readonly LoggedEntry<T>[]>([]);
  protected readonly rejections = new Emitter<string>();
  private readonly subscriptions: Unsubscribe[] = [];

  constructor(
    protected readonly session: Session,
    protected readonly name: string,
    options: CommonChannelOptions<T>,
  ) {
    this.isValid = options.isValid;
    this.log = new ReplicatedLog(options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.entries = derived([this.log.entries, this.pending], toSyncEntries);
    this.follow(subscribeToChanges(session.roomCode, () => this.clear()));
  }

  abstract append(value: T): string | null;

  onRejected(listener: Listener<string>): Unsubscribe {
    return this.rejections.on(listener);
  }

  dispose(): void {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    this.rejections.clear();
  }

  protected follow(...subscriptions: Unsubscribe[]): void {
    this.subscriptions.push(...subscriptions);
  }

  protected messageType(kind: string): string {
    return `${this.name}:${kind}`;
  }

  protected newEntryId(): string {
    return randomToken(ENTRY_ID_LENGTH);
  }

  /** Merges into the log. Returns what was new. */
  protected merge(incoming: readonly LoggedEntry<T>[]): LoggedEntry<T>[] {
    const fresh = this.log.merge(incoming);
    // Whatever arrives as an entry is confirmed, also when it is too old for the kept window.
    this.dropPending(new Set(incoming.map((entry) => entry.id)));
    return fresh;
  }

  protected dropPending(ids: ReadonlySet<string>): void {
    if (this.pending.get().some((entry) => ids.has(entry.id))) {
      this.pending.update((pending) => pending.filter((entry) => !ids.has(entry.id)));
    }
  }

  private clear(): void {
    this.log.clear();
    this.pending.set([]);
  }
}

/**
 * No host: the author gives the entry its place (its logical time) and sends it to everyone.
 * Every player passes on what it has not seen before, so an entry also reaches players the author
 * has no link to, and two players swap their logs whenever a link comes up, which brings late
 * joiners and returning players up to date.
 */
class PeerOrderedChannel<T> extends BaseChannel<T> {
  readonly ordering = 'peers' as const;
  private readonly entryType = this.messageType('entry');
  private readonly logType = this.messageType('log');

  constructor(session: Session, options: PeerOrderedChannelOptions<T>) {
    super(session, options.name, options);
    this.follow(
      session.onMessage((message) => this.onMessage(message)),
      session.onPeerConnected((seatId) => session.sendTo(seatId, this.logType, { entries: this.log.entries.get() })),
    );
  }

  append(value: T): string | null {
    const me = this.session.me.get();
    if (!me || this.session.phase.get() !== 'active') return null;
    const entry: LoggedEntry<T> = { id: this.newEntryId(), seq: this.log.nextSeq(), from: me, value };
    this.merge([entry]);
    this.session.broadcast(this.entryType, entry);
    return entry.id;
  }

  private onMessage(message: PeerMessage): void {
    if (message.type === this.entryType) {
      if (!isWellFormedEntry(message.payload, this.isValid)) return;
      // Passed on once, by everyone who sees it first: it terminates, since known entries are not.
      for (const entry of this.merge([message.payload])) this.passOn(entry, message.from);
    } else if (message.type === this.logType) {
      const entries = wellFormedEntries((message.payload as { entries?: unknown } | undefined)?.entries, this.isValid);
      for (const entry of this.merge(entries)) this.passOn(entry, message.from);
    }
  }

  private passOn(entry: LoggedEntry<T>, receivedFrom: SeatId): void {
    for (const seatId of this.session.connectedPeers.get()) {
      if (seatId !== receivedFrom && seatId !== entry.from) this.session.sendTo(seatId, this.entryType, entry);
    }
  }
}

/**
 * The host gives every entry its place and publishes it. An entry the host has not confirmed yet
 * stays pending and is sent again whenever a link to a host comes up, also after a host change;
 * the host ignores ids it already has.
 *
 *   submit    player -> host  { id, value }   the host confirms it as an entry, or rejects it
 *   catch-up  player -> host  { entries }     a host that reloaded or took over learns what it lacks
 *   entry     host -> all     one confirmed entry
 *   log       host -> one/all { entries }     a player who (re)connected catches up
 *   reject    host -> author  { id }          the host's rules refused the entry
 *
 * The session delivers updates only from the room's current host, so what the others see was
 * confirmed by a host. A host that lost or missed history takes it from the players (catch-up)
 * and cannot check who wrote it: that part is as trustworthy as the players in the room.
 */
class HostOrderedChannel<T> extends BaseChannel<T> {
  readonly ordering = 'host' as const;
  private readonly authorize: SyncAuthorization<T>;
  private readonly submitType = this.messageType('submit');
  private readonly catchUpType = this.messageType('catch-up');
  private readonly entryType = this.messageType('entry');
  private readonly logType = this.messageType('log');
  private readonly rejectType = this.messageType('reject');

  constructor(session: Session, options: HostOrderedChannelOptions<T>) {
    super(session, options.name, options);
    this.authorize = options.authorize ?? (() => true);
    const host = derived([session.hostId, session.isHost], (hostId, isHost) => ({ hostId, isHost }), sameHost);
    this.follow(
      session.onCommand((command) => this.onCommand(command)),
      session.onUpdate((update) => this.onUpdate(update)),
      session.onPeerConnected((seatId) => this.onPeerConnected(seatId)),
      subscribeToChanges(host, ({ hostId, isHost }) => this.onHostChanged(hostId, isHost)),
    );
  }

  append(value: T): string | null {
    const me = this.session.me.get();
    if (!me || this.session.phase.get() !== 'active') return null;
    const entry: LoggedEntry<T> = { id: this.newEntryId(), seq: Date.now(), from: me, value };
    this.pending.update((pending) => [...pending, entry]);
    this.session.sendCommand(this.submitType, { id: entry.id, value }); // on the host it is delivered locally
    return entry.id;
  }

  // --- host side ----------------------------------------------------------

  private onCommand(command: Command): void {
    if (command.type === this.submitType) {
      const submitted = command.payload as { id?: unknown; value?: unknown } | undefined;
      if (isEntryId(submitted?.id)) this.decide(command.from, submitted.id, submitted.value);
    } else if (command.type === this.catchUpType) {
      // What a player knows and we lack (we reloaded, or took over without having seen everything)
      // is merged and published again, so that all players converge. Not authorized again: a
      // previous host confirmed it, under the state of that time.
      const entries = wellFormedEntries((command.payload as { entries?: unknown } | undefined)?.entries, this.isValid);
      for (const entry of this.merge(entries)) this.session.publishUpdate(this.entryType, entry);
    }
  }

  private decide(from: SeatId, id: string, value: unknown): void {
    if (this.log.has(id)) return; // sent again
    if (!this.isValid(value) || !this.authorize(value, from)) {
      this.reject(from, id);
      return;
    }
    const entry: LoggedEntry<T> = { id, seq: this.log.nextSeq(), from, value };
    this.session.publishUpdate(this.entryType, entry); // reaches us too, via onUpdate
  }

  private reject(from: SeatId, id: string): void {
    if (from === this.session.me.get()) this.onRejection(id);
    else this.session.publishUpdate(this.rejectType, { id }, from);
  }

  // --- everyone -----------------------------------------------------------

  private onUpdate(update: Update): void {
    if (update.type === this.entryType) {
      if (isWellFormedEntry(update.payload, this.isValid)) this.merge([update.payload]);
    } else if (update.type === this.logType) {
      this.merge(wellFormedEntries((update.payload as { entries?: unknown } | undefined)?.entries, this.isValid));
    } else if (update.type === this.rejectType) {
      const id = (update.payload as { id?: unknown } | undefined)?.id;
      if (isEntryId(id)) this.onRejection(id);
    }
  }

  private onRejection(id: string): void {
    if (!this.pending.get().some((entry) => entry.id === id)) return;
    this.dropPending(new Set([id]));
    this.rejections.emit(id);
  }

  private onPeerConnected(seatId: SeatId): void {
    if (this.session.isHost.get()) this.session.publishUpdate(this.logType, { entries: this.log.entries.get() }, seatId);
    else if (seatId === this.session.hostId.get()) this.catchUpHost();
  }

  private onHostChanged(hostId: SeatId | null, isHost: boolean): void {
    if (isHost) {
      // My own unconfirmed entries never reached the old host: I decide on them myself now.
      for (const entry of this.pending.get()) this.decide(entry.from, entry.id, entry.value);
      // The others keep their links to me, so no link comes up: bring them in line explicitly.
      this.session.publishUpdate(this.logType, { entries: this.log.entries.get() });
    } else if (hostId && this.session.isConnected(hostId)) {
      this.catchUpHost(); // otherwise onPeerConnected does it, once the link is there
    }
  }

  private catchUpHost(): void {
    this.session.sendCommand(this.catchUpType, { entries: this.log.entries.get() });
    for (const entry of this.pending.get()) this.session.sendCommand(this.submitType, { id: entry.id, value: entry.value });
  }
}

function toSyncEntries<T>(log: readonly LoggedEntry<T>[], pending: readonly LoggedEntry<T>[]): SyncEntry<T>[] {
  return [...log.map((entry) => ({ ...entry, pending: false })), ...pending.map((entry) => ({ ...entry, pending: true }))];
}

function sameHost(a: { hostId: SeatId | null; isHost: boolean }, b: { hostId: SeatId | null; isHost: boolean }): boolean {
  return a.hostId === b.hostId && a.isHost === b.isHost;
}
