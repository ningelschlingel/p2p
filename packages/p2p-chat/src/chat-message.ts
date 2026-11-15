import type { SeatId, SyncValueGuard } from '@ningelschlingel/p2p-session';

/** What one chat entry carries. `A` is the application's kind of attachment, for example a FileRef. */
export interface ChatValue<A = never> {
  /** May be empty when there are attachments. */
  readonly text: string;
  /**
   * The sender's name when sending, as told by the sender. Shown only once the sender has left the
   * room; for players in the room the name comes from the room itself.
   */
  readonly name: string;
  readonly attachments: readonly A[];
}

/** What the application shows. */
export interface ChatEntry<A = never> {
  readonly id: string;
  readonly from: SeatId;
  readonly name: string;
  readonly text: string;
  readonly attachments: readonly A[];
  /** When it was sent (peer ordering) or confirmed (host ordering), in ms. For display only. */
  readonly at: number;
  readonly mine: boolean;
  /** Sent, but not yet confirmed by the host. Never true with peer ordering. */
  readonly pending: boolean;
}

export type AttachmentGuard<A> = (value: unknown) => value is A;

export const CHAT_MAX_LENGTH = 500;
/** Names of players who left arrive with their messages: bounded like everything from other browsers. */
const MAX_CARRIED_NAME_LENGTH = 100;

export function normalizeText(text: string): string {
  return text.trim().slice(0, CHAT_MAX_LENGTH);
}

export function carriedName(name: string): string {
  return name.slice(0, MAX_CARRIED_NAME_LENGTH);
}

/** Values come from other browsers: keep only well-formed ones that say something. */
export function chatValueGuard<A>(isAttachment: AttachmentGuard<A>, maxAttachments: number): SyncValueGuard<ChatValue<A>> {
  return (value): value is ChatValue<A> => {
    const chat = value as Partial<ChatValue<unknown>> | null;
    return (
      typeof chat === 'object' &&
      chat !== null &&
      typeof chat.text === 'string' &&
      chat.text.length <= CHAT_MAX_LENGTH &&
      typeof chat.name === 'string' &&
      chat.name.length <= MAX_CARRIED_NAME_LENGTH &&
      Array.isArray(chat.attachments) &&
      chat.attachments.length <= maxAttachments &&
      chat.attachments.every(isAttachment) &&
      (chat.text.length > 0 || chat.attachments.length > 0)
    );
  };
}
