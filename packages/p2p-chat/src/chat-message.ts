import type { SeatId } from '@ningelschlingel/p2p-session';

/** What one chat entry carries. */
export interface ChatValue {
  readonly text: string;
  /**
   * The sender's name when sending. Kept with the message, because the sender's seat (and with it
   * the name) may be gone by the time someone reads it.
   */
  readonly name: string;
}

/** What the application shows. */
export interface ChatEntry {
  readonly id: string;
  readonly from: SeatId;
  readonly name: string;
  readonly text: string;
  /** When it was sent (peer ordering) or confirmed (host ordering), in ms. For display only. */
  readonly at: number;
  readonly mine: boolean;
  /** Sent, but not yet confirmed by the host. Never true with peer ordering. */
  readonly pending: boolean;
}

export const CHAT_MAX_LENGTH = 500;
export const CHAT_MAX_NAME_LENGTH = 100;

export function normalizeText(text: string): string {
  return text.trim().slice(0, CHAT_MAX_LENGTH);
}

/** Values come from other browsers: keep only well-formed ones. */
export function isChatValue(value: unknown): value is ChatValue {
  const chat = value as Partial<ChatValue> | null;
  return (
    typeof chat === 'object' &&
    chat !== null &&
    typeof chat.text === 'string' &&
    chat.text.length > 0 &&
    chat.text.length <= CHAT_MAX_LENGTH &&
    typeof chat.name === 'string' &&
    chat.name.length <= CHAT_MAX_NAME_LENGTH
  );
}
