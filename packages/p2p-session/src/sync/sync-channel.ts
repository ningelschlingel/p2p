import type { SeatId } from '../domain/identifiers.js';
import type { Session } from '../session/session.js';
import { randomToken } from '../shared/random.js';
import { derived, subscribeToChanges, WritableStore, type Store, type Unsubscribe } from '../shared/store.js';
import type { Command, Update } from '../session/session-bus.js';
import type { PeerMessage } from '../mesh/peer-mesh.js';
import { ReplicatedLog } from './replicated-log.js';
import {
  isEntryId,
  isWellFormedEntry,
  wellFormedEntries,
  type LoggedEntry,
  type SyncEntry,
  type SyncOrdering,
  type SyncValueGuard,
} from './sync-entry.js';

export interface SyncChannelOptions<T> {
  /** Keeps the messages of this channel apart from those of other channels. Letters, digits and dashes. */
  readonly name: string;
  readonly ordering: SyncOrdering;
  /**
   * Accepts a value from another browser. With host ordering the host applies it before it
   * confirms an entry, so it can also enforce rules ("only the player whose turn it is").
   */
  readonly isValid: SyncValueGuard<T>;
  /** Entries kept. Older ones are dropped, on every player alike. */
  readonly maxEntries?: number;
}

/** An ordered list of entries, replicated to every player of the room. */
export interface SyncChannel<T> {
  readonly ordering: SyncOrdering;
  /** In total order, then my own pending ones. A new room (or none) starts empty. */
  readonly entries: Store<readonly SyncEntry<T>[]>;
  /** Returns the new entry's id, or null when not in a room. */
  append(value: T): string | null;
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
  private readonly subscriptions: Unsubscribe[] = [];

  constructor(
    protected readonly session: Session,
    protected readonly name: string,
    options: SyncChannelOptions<T>,
  ) {
    this.isValid = options.isValid;
    this.log = new ReplicatedLog(options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.entries = derived([this.log.entries, this.pending], toSyncEntries);
    this.follow(subscribeToChanges(session.roomCode, () => this.clear()));
  }

  abstract append(value: T): string | null;

  dispose(): void {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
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

  /** Merges into the log; confirmed entries are no longer pending. Returns what was new. */
  protected merge(incoming: readonly LoggedEntry<T>[]): LoggedEntry<T>[] {
    const fresh = this.log.merge(incoming);
    if (fresh.length > 0 && this.pending.get().length > 0) {
      this.pending.update((pending) => pending.filter((entry) => !this.log.has(entry.id)));
    }
    return fresh;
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

  constructor(session: Session, options: SyncChannelOptions<T>) {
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
 *   submit    player -> host  { id, value }   the host confirms it as an entry
 *   catch-up  player -> host  { entries }     a host that reloaded or took over learns what it lacks
 *   entry     host -> all     one confirmed entry
 *   log       host -> one/all { entries }     a player who (re)connected catches up
 */
class HostOrderedChannel<T> extends BaseChannel<T> {
  readonly ordering = 'host' as const;
  private readonly submitType = this.messageType('submit');
  private readonly catchUpType = this.messageType('catch-up');
  private readonly entryType = this.messageType('entry');
  private readonly logType = this.messageType('log');

  constructor(session: Session, options: SyncChannelOptions<T>) {
    super(session, options.name, options);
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
      if (isEntryId(submitted?.id) && this.isValid(submitted.value, command.from)) this.confirm(command.from, submitted.id, submitted.value);
    } else if (command.type === this.catchUpType) {
      // What a player knows and we lack (we reloaded, or took over without having seen everything)
      // is merged and published again, so that all players converge.
      const entries = wellFormedEntries((command.payload as { entries?: unknown } | undefined)?.entries, this.isValid);
      for (const entry of this.merge(entries)) this.session.publishUpdate(this.entryType, entry);
    }
  }

  private confirm(from: SeatId, id: string, value: T): void {
    if (this.log.has(id)) return; // sent again
    const entry: LoggedEntry<T> = { id, seq: this.log.nextSeq(), from, value };
    this.session.publishUpdate(this.entryType, entry); // reaches us too, via onUpdate
  }

  // --- everyone -----------------------------------------------------------

  private onUpdate(update: Update): void {
    if (update.type === this.entryType) {
      if (isWellFormedEntry(update.payload, this.isValid)) this.merge([update.payload]);
    } else if (update.type === this.logType) {
      this.merge(wellFormedEntries((update.payload as { entries?: unknown } | undefined)?.entries, this.isValid));
    }
  }

  private onPeerConnected(seatId: SeatId): void {
    if (this.session.isHost.get()) this.session.publishUpdate(this.logType, { entries: this.log.entries.get() }, seatId);
    else if (seatId === this.session.hostId.get()) this.catchUpHost();
  }

  private onHostChanged(hostId: SeatId | null, isHost: boolean): void {
    if (isHost) {
      // My own unconfirmed entries never reached the old host: I confirm them myself now.
      for (const entry of this.pending.get()) this.confirm(entry.from, entry.id, entry.value);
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
