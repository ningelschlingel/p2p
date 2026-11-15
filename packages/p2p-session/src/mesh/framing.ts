import { randomToken } from '../shared/random.js';

/** What goes over a data channel: a message type and its JSON payload. */
export interface Frame {
  readonly t: string;
  readonly p?: unknown;
}

/** Frame type of one slice of a message that was too big to go as one frame. */
export const SLICE_FRAME_TYPE = '_part';

/** Larger messages are neither sent nor put back together. */
export const MAX_MESSAGE_CHARS = 4_000_000;

/** Room for the slice's own fields around its piece of the message. */
const SLICE_ENVELOPE_BYTES = 200;
const MESSAGE_ID_LENGTH = 8;
// UTF-8 takes at most 3 bytes per UTF-16 unit, which lets most messages be judged without encoding them.
const MAX_UTF8_BYTES_PER_CHAR = 3;
const SLICE_SHRINK_FACTOR = 0.6;

/** Field names are short because every slice repeats them on the wire. */
interface SlicePayload {
  /** message id */
  readonly i: string;
  /** index of this slice */
  readonly n: number;
  /** number of slices */
  readonly of: number;
  /** this slice of the message's JSON text */
  readonly d: string;
}

const utf8 = new TextEncoder();

export function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && typeof (value as Partial<Frame>).t === 'string';
}

export class FrameEncoder {
  private readonly sliceBytes: number;

  constructor(private readonly maxFrameBytes: number) {
    this.sliceBytes = maxFrameBytes - SLICE_ENVELOPE_BYTES;
    if (this.sliceBytes <= 0) throw new RangeError(`maxFrameBytes must exceed ${SLICE_ENVELOPE_BYTES}`);
  }

  /**
   * The frames that carry one message: the message itself if it fits, otherwise its JSON text cut
   * into slices that each fit. On a reliable, ordered channel the slices arrive back to back.
   */
  encode(type: string, payload?: unknown): Frame[] {
    const message: Frame = { t: type, p: payload };
    const json = JSON.stringify(message);
    if (this.fits(json)) return [message];
    if (json.length > MAX_MESSAGE_CHARS) throw new RangeError(`Message "${type}" too big: ${json.length} chars`);

    const slices = this.slice(json);
    const id = randomToken(MESSAGE_ID_LENGTH);
    return slices.map((d, n) => ({ t: SLICE_FRAME_TYPE, p: { i: id, n, of: slices.length, d } satisfies SlicePayload }));
  }

  private fits(json: string): boolean {
    return json.length * MAX_UTF8_BYTES_PER_CHAR < this.maxFrameBytes || utf8.encode(json).length < this.maxFrameBytes;
  }

  private slice(json: string): string[] {
    const slices: string[] = [];
    for (let start = 0; start < json.length; ) {
      let length = Math.min(this.sliceBytes, json.length - start);
      // Escaping (a quote becomes \") and multi-byte characters make a slice bigger on the wire.
      while (length > 1 && utf8.encode(JSON.stringify(json.slice(start, start + length))).length > this.sliceBytes) {
        length = Math.floor(length * SLICE_SHRINK_FACTOR);
      }
      if (length > 1 && isHighSurrogate(json.charCodeAt(start + length - 1))) length--; // keep surrogate pairs together
      slices.push(json.slice(start, start + length));
      start += length;
    }
    return slices;
  }
}

/**
 * Puts sliced messages back together, for one channel. Expects the slices of a message in order and
 * with nothing in between (what FrameEncoder produces on an ordered channel). Anything else drops
 * the message being assembled.
 */
export class FrameDecoder {
  private messageId = '';
  private slices: string[] = [];
  private size = 0;

  /** The whole message, once the frame that completes it is in. Null while slices are missing. */
  accept(frame: Frame): Frame | null {
    if (frame.t !== SLICE_FRAME_TYPE) {
      this.reset(); // slices come back to back: whatever was being assembled is incomplete
      return frame;
    }
    return this.acceptSlice(frame.p);
  }

  reset(): void {
    this.messageId = '';
    this.slices = [];
    this.size = 0;
  }

  private acceptSlice(payload: unknown): Frame | null {
    if (!isSlicePayload(payload)) return this.discard();
    if (payload.n === 0) {
      this.reset();
      this.messageId = payload.i;
    } else if (payload.i !== this.messageId || payload.n !== this.slices.length) {
      return this.discard(); // a slice went missing, or a new message began
    }

    this.slices.push(payload.d);
    this.size += payload.d.length;
    if (this.size > MAX_MESSAGE_CHARS) return this.discard();
    if (this.slices.length < payload.of) return null;

    const json = this.slices.join('');
    this.reset();
    return parseWholeMessage(json);
  }

  private discard(): null {
    this.reset();
    return null;
  }
}

function isSlicePayload(value: unknown): value is SlicePayload {
  const slice = value as Partial<SlicePayload> | null;
  return (
    typeof slice === 'object' &&
    slice !== null &&
    typeof slice.i === 'string' &&
    typeof slice.d === 'string' &&
    Number.isInteger(slice.n) &&
    Number.isInteger(slice.of) &&
    slice.of! > 1 &&
    slice.n! >= 0 &&
    slice.n! < slice.of!
  );
}

function parseWholeMessage(json: string): Frame | null {
  try {
    const frame: unknown = JSON.parse(json);
    return isFrame(frame) && frame.t !== SLICE_FRAME_TYPE ? frame : null;
  } catch {
    return null;
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
