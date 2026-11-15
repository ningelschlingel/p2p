import { toRoomCode, toSeatId } from '../domain/identifiers.js';
import type { SavedSession, SessionPersistence } from '../ports/session-persistence.js';

const FORMAT_VERSION = 1;

interface StoredFormat {
  readonly v: typeof FORMAT_VERSION;
  readonly seatId: string;
  readonly name: string;
  readonly roomCode: string;
  readonly savedAt: number;
}

/**
 * Keeps the session in localStorage. Tabs of one browser share it, so two tabs of one browser are
 * the same player; give each tab its own `key` to test with several players in one browser.
 */
export function localStorageSessionPersistence(key: string): SessionPersistence {
  return {
    save(session) {
      try {
        const stored: StoredFormat = { v: FORMAT_VERSION, ...session };
        localStorage.setItem(key, JSON.stringify(stored));
        return true;
      } catch {
        return false; // storage full, or blocked (private mode)
      }
    },
    load() {
      try {
        const raw = localStorage.getItem(key);
        return raw ? fromStored(JSON.parse(raw)) : null;
      } catch {
        return null; // corrupt entry, or storage unavailable
      }
    },
    clear() {
      try {
        localStorage.removeItem(key);
      } catch {
        // storage unavailable: nothing to clear
      }
    },
  };
}

/** Forgets everything with the page: no recovery after a reload. */
export function memorySessionPersistence(): SessionPersistence {
  let saved: SavedSession | null = null;
  return {
    save(session) {
      saved = session;
      return true;
    },
    load: () => saved,
    clear() {
      saved = null;
    },
  };
}

export function isLocalStorageAvailable(): boolean {
  try {
    return typeof localStorage !== 'undefined';
  } catch {
    return false; // some browsers throw on mere access when storage is blocked
  }
}

function fromStored(value: unknown): SavedSession | null {
  const stored = value as Partial<StoredFormat> | null;
  if (
    stored?.v !== FORMAT_VERSION ||
    typeof stored.seatId !== 'string' ||
    typeof stored.name !== 'string' ||
    typeof stored.roomCode !== 'string' ||
    typeof stored.savedAt !== 'number'
  ) {
    return null;
  }
  return {
    seatId: toSeatId(stored.seatId),
    name: stored.name,
    roomCode: toRoomCode(stored.roomCode),
    savedAt: stored.savedAt,
  };
}
