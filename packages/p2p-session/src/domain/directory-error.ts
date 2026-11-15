/**
 * The only errors a room directory may throw. Each backend maps its own failures onto these.
 *
 *   not-found      the room does not exist, or it has expired
 *   full           the room has no free seat
 *   seat-lost      a reclaim found no seat of this user (it was freed, or belongs to someone else)
 *   denied         the backend rejected the change
 *   network        the backend cannot be reached
 *   misconfigured  the backend is not set up (no rules, sign-in disabled, ...)
 */
export type DirectoryErrorCode = 'not-found' | 'full' | 'seat-lost' | 'denied' | 'network' | 'misconfigured';

export class DirectoryError extends Error {
  override readonly name = 'DirectoryError';

  constructor(
    readonly code: DirectoryErrorCode,
    message: string = code,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function isDirectoryError(error: unknown): error is DirectoryError {
  return error instanceof DirectoryError;
}
