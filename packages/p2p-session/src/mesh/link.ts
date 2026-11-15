import type { DataChannel } from '../ports/transport.js';
import { FrameDecoder } from './framing.js';

/** An open, healthy data channel to one peer. */
export class Link {
  readonly decoder = new FrameDecoder();

  constructor(
    readonly channel: DataChannel,
    /** We dialed it. Decides which of two simultaneous links survives. */
    readonly outgoing: boolean,
    public lastHeardAt: number,
  ) {}
}
