import { isDirectoryError, type DirectoryErrorCode } from './directory-error.js';

/**
 * Why the last attempt failed, or why the session left a room on its own.
 *
 *   room-closed  the room was deleted (the last player left, or it expired)
 *   superseded   the same player opened the room in another tab, which now holds the seat
 *   unknown      an error that is not one of the directory errors (a bug in an adapter)
 */
export type SessionProblem = DirectoryErrorCode | 'room-closed' | 'superseded' | 'unknown';

export function problemFrom(error: unknown): SessionProblem {
  return isDirectoryError(error) ? error.code : 'unknown';
}
