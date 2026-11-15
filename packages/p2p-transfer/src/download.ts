import type { SeatId } from '@ningelschlingel/p2p-session';
import type { FileRef } from './file-ref.js';

/**
 * One file on its way to us, chunk by chunk. The chunks may come from several players in turn: when
 * the source changes, what is missing is simply asked of the next one.
 */
export class Download {
  readonly chunkCount: number;
  /** Who is being asked now. Null: nobody reachable has the file; we wait for someone new. */
  source: SeatId | null = null;
  /** Asked already, this round. */
  readonly asked = new Set<SeatId>();
  receivedBytes = 0;
  lastProgressAt = Date.now();

  private readonly chunks: (Uint8Array<ArrayBuffer> | undefined)[];
  private readonly inFlight = new Set<number>();
  private receivedCount = 0;
  /** Next chunk to consider requesting. */
  private cursor = 0;

  constructor(
    readonly ref: FileRef,
    private readonly chunkBytes: number,
  ) {
    this.chunkCount = Math.ceil(ref.size / chunkBytes);
    this.chunks = new Array<Uint8Array<ArrayBuffer> | undefined>(this.chunkCount);
  }

  get isComplete(): boolean {
    return this.receivedCount === this.chunkCount;
  }

  /** Changes the source. Whatever was asked of the old one is asked of the new one. */
  assign(source: SeatId | null, now: number): void {
    this.source = source;
    if (source) this.asked.add(source);
    this.inFlight.clear();
    this.cursor = 0;
    this.lastProgressAt = now;
  }

  /** The chunks to ask for now, so that `window` of them are in flight. */
  nextRequests(window: number): number[] {
    const requests: number[] = [];
    while (this.inFlight.size < window && this.cursor < this.chunkCount) {
      const index = this.cursor++;
      if (this.chunks[index]) continue;
      this.inFlight.add(index);
      requests.push(index);
    }
    return requests;
  }

  /** Returns whether the chunk was new. A chunk from an earlier source is welcome too. */
  accept(index: number, bytes: Uint8Array<ArrayBuffer>, now: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.chunkCount || this.chunks[index]) return false;
    if (bytes.length !== this.expectedLength(index)) return false;
    this.chunks[index] = bytes;
    this.receivedCount++;
    this.receivedBytes += bytes.length;
    this.inFlight.delete(index);
    this.lastProgressAt = now;
    return true;
  }

  assemble(): Blob {
    return new Blob(this.chunks as Uint8Array<ArrayBuffer>[], { type: this.ref.type });
  }

  /** The assembled file did not match its hash: everything starts over. */
  restart(): void {
    this.chunks.fill(undefined);
    this.receivedCount = 0;
    this.receivedBytes = 0;
    this.inFlight.clear();
    this.cursor = 0;
  }

  isStalled(now: number, timeoutMs: number): boolean {
    return this.source !== null && now - this.lastProgressAt > timeoutMs;
  }

  private expectedLength(index: number): number {
    return index < this.chunkCount - 1 ? this.chunkBytes : this.ref.size - this.chunkBytes * (this.chunkCount - 1);
  }
}
