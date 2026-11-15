import {
  createSyncChannel,
  derived,
  seatOf,
  type Room,
  type SeatId,
  type Session,
  type Store,
  type SyncChannel,
  type SyncEntry,
  type SyncOrdering,
} from '@ningelschlingel/p2p-session';
import {
  carriedName,
  chatValueGuard,
  normalizeText,
  type AttachmentGuard,
  type ChatEntry,
  type ChatValue,
} from './chat-message.js';

export interface ChatOptions<A = never> {
  /**
   * Default 'peers': messages go to everyone directly, so the chat never waits for a host whose
   * tab is frozen in the background. 'host' gives every player exactly the same order at once.
   */
  readonly ordering?: SyncOrdering;
  /** Messages kept per player. Older ones are dropped, on every player alike. */
  readonly maxHistory?: number;
  /**
   * Allows attachments, and says what one looks like. Keep them small: the content belongs
   * elsewhere. With p2p-transfer: `isAttachment: isFileRef`. Default: no attachments.
   */
  readonly isAttachment?: AttachmentGuard<A>;
  readonly maxAttachments?: number;
}

const CHANNEL_NAME = 'chat';
const DEFAULT_MAX_HISTORY = 200;
const DEFAULT_MAX_ATTACHMENTS = 10;

export function createChat<A = never>(session: Session, options: ChatOptions<A> = {}): Chat<A> {
  return new Chat(session, options);
}

/**
 * Chat for one room: text, attachments, or both. A player who joins late gets the history. No
 * server keeps it: the history lives in the memory of the players in the room.
 */
export class Chat<A = never> {
  readonly messages: Store<readonly ChatEntry<A>[]>;
  private readonly channel: SyncChannel<ChatValue<A>>;
  private readonly maxAttachments: number;

  constructor(
    private readonly session: Session,
    options: ChatOptions<A> = {},
  ) {
    const isAttachment = options.isAttachment ?? ((_value: unknown): _value is A => false);
    this.maxAttachments = options.isAttachment ? (options.maxAttachments ?? DEFAULT_MAX_ATTACHMENTS) : 0;
    this.channel = createSyncChannel(session, {
      name: CHANNEL_NAME,
      ordering: options.ordering ?? 'peers',
      isValid: chatValueGuard(isAttachment, this.maxAttachments),
      maxEntries: options.maxHistory ?? DEFAULT_MAX_HISTORY,
    });
    this.messages = derived([this.channel.entries, session.me, session.room], (entries, me, room) =>
      entries.map((entry) => toChatEntry(entry, me, room)),
    );
  }

  get ordering(): SyncOrdering {
    return this.channel.ordering;
  }

  /** A message needs text or an attachment. Returns false when there is nothing to send, or no room. */
  send(text: string, attachments: readonly A[] = []): boolean {
    if (attachments.length > this.maxAttachments) {
      throw new RangeError(`Too many attachments: ${attachments.length}, at most ${this.maxAttachments}`);
    }
    const normalized = normalizeText(text);
    if (!normalized && attachments.length === 0) return false;
    const value: ChatValue<A> = { text: normalized, name: carriedName(this.session.name.get()), attachments };
    return this.channel.append(value) !== null;
  }

  dispose(): void {
    this.channel.dispose();
  }
}

function toChatEntry<A>({ id, from, seq, pending, value }: SyncEntry<ChatValue<A>>, me: SeatId | null, room: Room | null): ChatEntry<A> {
  return {
    id,
    from,
    // The room knows the names of its players; a sender who left is known only by what they said.
    name: (room && seatOf(room, from)?.name) ?? value.name,
    text: value.text,
    attachments: value.attachments,
    at: seq,
    mine: from === me,
    pending,
  };
}
