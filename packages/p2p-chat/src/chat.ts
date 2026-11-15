import {
  createSyncChannel,
  derived,
  type SeatId,
  type Session,
  type Store,
  type SyncChannel,
  type SyncEntry,
  type SyncOrdering,
} from '@ningelschlingel/p2p-session';
import { CHAT_MAX_NAME_LENGTH, isChatValue, normalizeText, type ChatEntry, type ChatValue } from './chat-message.js';

export interface ChatOptions {
  /**
   * Default 'peers': messages go to everyone directly, so the chat never waits for a host whose
   * tab is frozen in the background. 'host' gives every player exactly the same order at once.
   */
  readonly ordering?: SyncOrdering;
  /** Messages kept per player. Older ones are dropped, on every player alike. */
  readonly maxHistory?: number;
}

const CHANNEL_NAME = 'chat';
const DEFAULT_MAX_HISTORY = 200;

export function createChat(session: Session, options: ChatOptions = {}): Chat {
  return new Chat(session, options);
}

/**
 * Text chat for one room. A player who joins late gets the history. No server keeps it: the
 * history lives in the memory of the players in the room.
 */
export class Chat {
  readonly messages: Store<readonly ChatEntry[]>;
  private readonly channel: SyncChannel<ChatValue>;

  constructor(
    private readonly session: Session,
    options: ChatOptions = {},
  ) {
    this.channel = createSyncChannel(session, {
      name: CHANNEL_NAME,
      ordering: options.ordering ?? 'peers',
      isValid: isChatValue,
      maxEntries: options.maxHistory ?? DEFAULT_MAX_HISTORY,
    });
    this.messages = derived([this.channel.entries, session.me], toChatEntries);
  }

  get ordering(): SyncOrdering {
    return this.channel.ordering;
  }

  send(text: string): void {
    const normalized = normalizeText(text);
    if (!normalized) return;
    this.channel.append({ text: normalized, name: this.session.name.get().slice(0, CHAT_MAX_NAME_LENGTH) });
  }

  dispose(): void {
    this.channel.dispose();
  }
}

function toChatEntries(entries: readonly SyncEntry<ChatValue>[], me: SeatId | null): ChatEntry[] {
  return entries.map(({ id, from, seq, pending, value }) => ({
    id,
    from,
    name: value.name,
    text: value.text,
    at: seq,
    mine: from === me,
    pending,
  }));
}
