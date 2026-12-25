import type { SeatId } from '../domain/identifiers.js';
import type { PeerMessage } from '../mesh/peer-mesh.js';
import type { Command, Update } from '../session/session-bus.js';
import type { Session } from '../session/session.js';
import { Emitter } from '../shared/emitter.js';
import { randomToken } from '../shared/random.js';
import { derived, subscribeToChanges, WritableStore, type Listener, type Store, type Unsubscribe } from '../shared/store.js';
import { HistoryCollector, historyBatches, MAX_VALUE_CHARS } from './history.js';
import { ReplicatedLog } from './replicated-log.js';
import {
  compareEntries,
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
  /**
   * Entries kept, 500 by default. Older ones are dropped, on every player alike: when the entries
   * only make sense as a whole (all moves of a game), set it above the longest list there can be.
   */
  readonly maxEntries?: number;
}

export interface PeerOrderedChannelOptions<T> extends CommonChannelOptions<T> {
  readonly ordering: 'peers';
}

export interface HostOrderedChannelOptions<T> extends CommonChannelOptions<T> {
  readonly ordering: 'host';
  /**
   * The host's rules, for example "only the player whose turn it is". Default: everything well-formed.
   *
   * One way around them remains: right after a host change, or a reload of the host, the new host
   * learns from the others what it missed and has to take their word for it.
   */
  readonly authorize?: SyncAuthorization<T>;
}

export type SyncChannelOptions<T> = PeerOrderedChannelOptions<T> | HostOrderedChannelOptions<T>;

/** An ordered list of entries, replicated to every player of the room. */
export interface SyncChannel<T> {
  readonly ordering: SyncOrdering;
  /** In total order, then my own pending ones. A new room (or none) starts empty. */
  readonly entries: Store<readonly SyncEntry<T>[]>;
  /** Returns the new entry's id, or null when not in a room. Throws a RangeError when the value is too big. */
  append(value: T): string | null;
  /** The host refused an entry of mine (by id): it is gone from `entries`. Never with peer ordering. */
  onRejected(listener: Listener<string>): Unsubscribe;
  dispose(): void;
}

const DEFAULT_MAX_ENTRIES = 500;
/** How long a new or reloaded host takes over history from the others without being able to check it. */
const HISTORY_WINDOW_MS = 30_000;
const MAX_REMEMBERED_REJECTIONS = 500;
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

  /** Entries from another browser: well-formed, and not from the far future. */
  protected entriesIn(payload: unknown): LoggedEntry<T>[] {
    return wellFormedEntries((payload as { entries?: unknown } | undefined)?.entries, this.isValid);
  }

  protected assertSendable(value: T): void {
    const size = JSON.stringify(value)?.length ?? 0;
    if (size > MAX_VALUE_CHARS) throw new RangeError(`Value too big for a sync channel: ${size} characters, at most ${MAX_VALUE_CHARS}`);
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

  protected clear(): void {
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
  private readonly askType = this.messageType('ask');

  constructor(session: Session, options: PeerOrderedChannelOptions<T>) {
    super(session, options.name, options);
    this.follow(
      session.onMessage((message) => this.onMessage(message)),
      session.onPeerConnected((seatId) => this.sendLog(seatId)),
    );
    // Opened after the links came up (a chat panel shown on demand): the logs were swapped without us.
    session.broadcast(this.askType);
  }

  append(value: T): string | null {
    const me = this.session.me.get();
    if (!me || this.session.phase.get() !== 'active') return null;
    this.assertSendable(value);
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
      for (const entry of this.merge(this.entriesIn(message.payload))) this.passOn(entry, message.from);
    } else if (message.type === this.askType) {
      this.sendLog(message.from);
    }
  }

  private sendLog(to: SeatId): void {
    for (const batch of historyBatches(this.log.entries.get())) this.session.sendTo(to, this.logType, batch);
  }

  private passOn(entry: LoggedEntry<T>, receivedFrom: SeatId): void {
    for (const seatId of this.session.connectedPeers.get()) {
      if (seatId !== receivedFrom && seatId !== entry.from) this.session.sendTo(seatId, this.entryType, entry);
    }
  }
}

/**
 * The host gives every entry its place and publishes it. An entry the host has not confirmed yet
 * stays pending, and is sent again whenever the host sends its log; the host ignores ids it
 * already has.
 *
 *   submit    player -> host  { id, value }   the host confirms it as an entry, or rejects it
 *   ask       player -> host                  "send me your log"
 *   catch-up  player -> host  { entries }     what the host's log lacks
 *   entry     host -> all     one confirmed entry
 *   log       host -> one/all { entries }     sent when a link comes up, on a host change, and when asked
 *   reject    host -> author  { id }          the host's rules refused the entry
 *   retract   host -> one     { ids }         entries of a catch-up that the host does not accept
 *
 * The host's log starts every exchange. That way it does not matter who hears of a host change
 * first: a player answers a log only a host can have sent, so the host is ready for the answer.
 *
 * The session delivers updates only from the room's current host, so what the others see was
 * confirmed by a host. A host that may have missed history (it just took over, or reloaded) takes
 * it from the players for a short while and cannot check it: that part is as trustworthy as the
 * players in the room. At any other time the host knows better, and retracts what it does not know.
 */
class HostOrderedChannel<T> extends BaseChannel<T> {
  readonly ordering = 'host' as const;
  private readonly authorize: SyncAuthorization<T>;
  private readonly submitType = this.messageType('submit');
  private readonly askType = this.messageType('ask');
  private readonly catchUpType = this.messageType('catch-up');
  private readonly entryType = this.messageType('entry');
  private readonly logType = this.messageType('log');
  private readonly rejectType = this.messageType('reject');
  private readonly retractType = this.messageType('retract');

  /** The host's log, on its way to us in batches. */
  private readonly hostLog = new HistoryCollector<T>();
  /** Host: decided already. The author may send an entry again before our answer arrives. */
  private readonly rejectedIds = new Set<string>();
  /** Host: until when the others may know confirmed entries that we lack. */
  private historyOpenUntil = 0;

  constructor(session: Session, options: HostOrderedChannelOptions<T>) {
    super(session, options.name, options);
    this.authorize = options.authorize ?? (() => true);
    const host = derived([session.hostId, session.isHost], (hostId, isHost) => ({ hostId, isHost }), sameHost);
    this.follow(
      session.onCommand((command) => this.onCommand(command)),
      session.onUpdate((update) => this.onUpdate(update)),
      session.onPeerConnected((seatId) => {
        if (session.isHost.get()) this.publishLog(seatId);
      }),
      subscribeToChanges(host, ({ isHost }) => {
        if (isHost) this.takeOver();
      }),
      session.phase.subscribe((phase) => {
        if (phase === 'recovering') this.openHistory(Infinity); // until we are back in the room
        else if (phase !== 'active') this.openHistory(0); // the next room starts with a clean slate
        else if (this.historyOpenUntil === Infinity) this.openHistory();
      }),
    );
    // Opened after the links came up: what happened so far went past us.
    if (session.isHost.get()) this.takeOver();
    else session.sendCommand(this.askType);
  }

  append(value: T): string | null {
    const me = this.session.me.get();
    if (!me || this.session.phase.get() !== 'active') return null;
    this.assertSendable(value);
    const entry: LoggedEntry<T> = { id: this.newEntryId(), seq: Date.now(), from: me, value };
    this.pending.update((pending) => [...pending, entry]);
    this.session.sendCommand(this.submitType, { id: entry.id, value }); // on the host it is delivered locally
    return entry.id;
  }

  protected override clear(): void {
    super.clear();
    this.hostLog.reset();
    this.rejectedIds.clear();
  }

  // --- host side ----------------------------------------------------------

  private onCommand(command: Command): void {
    if (command.type === this.submitType) {
      const submitted = command.payload as { id?: unknown; value?: unknown } | undefined;
      if (isEntryId(submitted?.id)) this.decide(command.from, submitted.id, submitted.value);
    } else if (command.type === this.askType) {
      this.publishLog(command.from);
    } else if (command.type === this.catchUpType) {
      this.onCatchUp(command.from, this.entriesIn(command.payload));
    }
  }

  private decide(from: SeatId, id: string, value: unknown): void {
    if (this.log.has(id)) return; // sent again
    if (this.rejectedIds.has(id) || !this.isValid(value) || !this.authorize(value, from)) {
      this.reject(from, id);
      return;
    }
    const entry: LoggedEntry<T> = { id, seq: this.log.nextSeq(), from, value };
    this.session.publishUpdate(this.entryType, entry); // reaches us too, via onUpdate
  }

  private reject(from: SeatId, id: string): void {
    this.rejectedIds.add(id);
    if (this.rejectedIds.size > MAX_REMEMBERED_REJECTIONS) this.rejectedIds.delete(this.rejectedIds.values().next().value!);
    if (from === this.session.me.get()) this.onRejection(id);
    else this.session.publishUpdate(this.rejectType, { id }, from);
  }

  private onCatchUp(from: SeatId, entries: LoggedEntry<T>[]): void {
    const unknown = entries.filter((entry) => !this.log.has(entry.id));
    if (Date.now() < this.historyOpenUntil) {
      // Merged and published again, so that all players converge. Not authorized again: a previous
      // host confirmed it, under the state of that time.
      for (const entry of this.merge(unknown)) this.session.publishUpdate(this.entryType, entry);
    } else if (unknown.length > 0) {
      this.session.publishUpdate(this.retractType, { ids: unknown.map((entry) => entry.id) }, from);
    }
  }

  private takeOver(): void {
    // A room that was just created has no history to miss, and only its creator starts alone.
    const room = this.session.room.get();
    if (room && (room.hostEpoch > 1 || this.session.connectedPeers.get().length > 0)) this.openHistory();
    // My own unconfirmed entries never reached the old host: I decide on them myself now.
    for (const entry of this.pending.get()) this.decide(entry.from, entry.id, entry.value);
    // The others keep their links to me, so no link comes up: bring them in line explicitly.
    this.publishLog();
  }

  private openHistory(until = Date.now() + HISTORY_WINDOW_MS): void {
    this.historyOpenUntil = until;
  }

  private publishLog(to?: SeatId): void {
    for (const batch of historyBatches(this.log.entries.get())) this.session.publishUpdate(this.logType, batch, to);
  }

  // --- everyone -----------------------------------------------------------

  private onUpdate(update: Update): void {
    if (update.type === this.entryType) {
      if (isWellFormedEntry(update.payload, this.isValid)) this.merge([update.payload]);
    } else if (update.type === this.logType) {
      this.onHostLog(update.payload);
    } else if (update.type === this.rejectType) {
      const id = (update.payload as { id?: unknown } | undefined)?.id;
      if (isEntryId(id)) this.onRejection(id);
    } else if (update.type === this.retractType) {
      const ids = (update.payload as { ids?: unknown } | undefined)?.ids;
      if (Array.isArray(ids)) this.log.remove(new Set(ids.filter(isEntryId)));
    }
  }

  private onHostLog(payload: unknown): void {
    if (this.session.isHost.get()) return; // our own
    const entries = this.entriesIn(payload);
    this.merge(entries);
    const complete = this.hostLog.accept(payload, entries);
    if (!complete) return;

    // What we have and the host lacks. Not what is older than all it has: that fell out of its window.
    const known = new Set(complete.map((entry) => entry.id));
    const oldest = complete[0];
    const lacking = this.log.entries.get().filter((entry) => !known.has(entry.id) && (!oldest || compareEntries(entry, oldest) > 0));
    if (lacking.length > 0) {
      for (const batch of historyBatches(lacking)) this.session.sendCommand(this.catchUpType, batch);
    }
    for (const entry of this.pending.get()) this.session.sendCommand(this.submitType, { id: entry.id, value: entry.value });
  }

  private onRejection(id: string): void {
    if (!this.pending.get().some((entry) => entry.id === id)) return;
    this.dropPending(new Set([id]));
    this.rejections.emit(id);
  }
}

function toSyncEntries<T>(log: readonly LoggedEntry<T>[], pending: readonly LoggedEntry<T>[]): SyncEntry<T>[] {
  return [...log.map((entry) => ({ ...entry, pending: false })), ...pending.map((entry) => ({ ...entry, pending: true }))];
}

function sameHost(a: { hostId: SeatId | null; isHost: boolean }, b: { hostId: SeatId | null; isHost: boolean }): boolean {
  return a.hostId === b.hostId && a.isHost === b.isHost;
}
