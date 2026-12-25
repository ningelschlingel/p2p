import { isDirectoryError, type DirectoryErrorCode } from './directory-error.js';

/**
 * Why the last attempt failed, or why the session left a room on its own.
 *
 *   room-closed  the room was deleted (the last player left, or it expired)
 *   kicked       the host took the seat away on purpose
 *   superseded   the same player opened the room in another tab, which now holds the seat
 *   unknown      an error that is not one of the directory errors (a bug in an adapter)
 */
export type SessionProblem = DirectoryErrorCode | 'room-closed' | 'kicked' | 'superseded' | 'unknown';

export function problemFrom(error: unknown): SessionProblem {
  return isDirectoryError(error) ? error.code : 'unknown';
}

/**
 * Worth another try: the directory could not be asked, or failed in a way it did not explain. Every
 * other problem is the directory's answer, which trying again does not change.
 */
export function isTransient(problem: SessionProblem): boolean {
  return problem === 'network' || problem === 'unknown';
}
