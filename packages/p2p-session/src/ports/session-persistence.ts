import type { RoomCode, SeatId } from '../domain/identifiers.js';

/** "Which room am I in, as whom": what a reload needs to get its seat back. */
export interface SavedSession {
  readonly seatId: SeatId;
  readonly name: string;
  readonly roomCode: RoomCode;
  readonly savedAt: number;
}

export interface SessionPersistence {
  /** Returns false when the session could not be saved (storage full or blocked): recovery will not work. */
  save(session: SavedSession): boolean;
  load(): SavedSession | null;
  clear(): void;
}
