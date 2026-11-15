// 32 symbols without 0/O/1/I: easy to read aloud, and 256 % 32 === 0, so there is no modulo bias.
const READABLE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function randomToken(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => READABLE_ALPHABET[byte % READABLE_ALPHABET.length]).join('');
}
