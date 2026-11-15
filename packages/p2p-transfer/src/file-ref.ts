import type { SeatId } from '@ningelschlingel/p2p-session';

/**
 * Points to a shared file. Small, plain JSON: this is what goes into a chat message, game state or
 * anything else that "contains" a file. The content itself travels on demand.
 */
export interface FileRef {
  readonly id: string;
  readonly name: string;
  /** MIME type as given by the sharer. Not checked: treat content from other players as untrusted. */
  readonly type: string;
  readonly size: number;
  /** Hex SHA-256 of the content. A file may come from any player, so it is checked against this. */
  readonly sha256: string;
  /** Who shared it: asked first. */
  readonly owner: SeatId;
}

export const MAX_ID_LENGTH = 32;
export const MAX_NAME_LENGTH = 255;
export const MAX_TYPE_LENGTH = 255;
const MAX_SEAT_ID_LENGTH = 64;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Refs arrive from other browsers: check before use. */
export function isFileRef(value: unknown): value is FileRef {
  const ref = value as Partial<FileRef> | null;
  return (
    typeof ref === 'object' &&
    ref !== null &&
    typeof ref.id === 'string' &&
    ref.id.length > 0 &&
    ref.id.length <= MAX_ID_LENGTH &&
    typeof ref.name === 'string' &&
    ref.name.length <= MAX_NAME_LENGTH &&
    typeof ref.type === 'string' &&
    ref.type.length <= MAX_TYPE_LENGTH &&
    Number.isSafeInteger(ref.size) &&
    ref.size! >= 0 &&
    typeof ref.sha256 === 'string' &&
    SHA256_HEX.test(ref.sha256) &&
    typeof ref.owner === 'string' &&
    ref.owner.length > 0 &&
    ref.owner.length <= MAX_SEAT_ID_LENGTH
  );
}
