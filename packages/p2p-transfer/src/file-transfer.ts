import {
  randomToken,
  subscribeToChanges,
  WritableStore,
  type PeerMessage,
  type SeatId,
  type Session,
  type Store,
  type Unsubscribe,
} from '@ningelschlingel/p2p-session';
import { fromBase64, sha256Hex, toBase64 } from './binary.js';
import { Download } from './download.js';
import { isFileRef, MAX_ID_LENGTH, MAX_NAME_LENGTH, MAX_TYPE_LENGTH, type FileRef } from './file-ref.js';

/**
 *   fetching  on its way; `received` of `size` bytes are here
 *   ready     here, and served to others who ask
 *   missing   nobody reachable has it. Tried again whenever another player connects, and now and then.
 *   evicted   dropped to keep memory within maxHeldBytes. release() it to fetch it again.
 */
export type FileState =
  | { readonly status: 'fetching'; readonly received: number; readonly size: number }
  | { readonly status: 'ready'; readonly file: Blob }
  | { readonly status: 'missing' }
  | { readonly status: 'evicted' };

export interface FileTransferOptions {
  /** Larger files are neither shared nor fetched. Files are held in memory. */
  readonly maxFileBytes?: number;
  /** Memory for files of others. The least recently used go first; my own files always stay. */
  readonly maxHeldBytes?: number;
}

interface HeldFile {
  readonly ref: FileRef;
  readonly blob: Blob;
  readonly own: boolean;
  usedAt: number;
}

const MEBIBYTE = 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 100 * MEBIBYTE;
const DEFAULT_MAX_HELD_BYTES = 256 * MEBIBYTE;
const CHUNK_BYTES = 32 * 1024;
/**
 * Chunks asked for ahead, per download. Bounded so that a big file never fills the link: the
 * session's heartbeats share it, and a link whose heartbeats are stuck for long is declared dead.
 */
const REQUEST_WINDOW = 8;
/** A source that sends nothing for this long is replaced by the next one. */
const STALL_TIMEOUT_MS = 15_000;
const STALL_CHECK_INTERVAL_MS = 1_000;
/** Players who did not have a missing file may have fetched it since. */
const MISSING_RETRY_MS = 30_000;
const ID_LENGTH = 16;
const DEFAULT_NAME = 'file';

const TransferMessageType = {
  /** "Send me chunk i of file id": { id, i } */
  Want: 'transfer:want',
  /** The chunk: { id, i, d } with d in base64 */
  Chunk: 'transfer:chunk',
  /** "I do not have that file": { id }. The asker moves on to the next player. */
  None: 'transfer:none',
} as const;

export function createFileTransfer(session: Session, options: FileTransferOptions = {}): FileTransfer {
  return new FileTransfer(session, options);
}

/**
 * Files of any kind, shared among the players of a room, peer to peer, without a host and without
 * a server. Everyone who has a file can serve it, so it stays available as long as anyone who has
 * it is in the room.
 *
 *   share(file)  keeps my file and gives a FileRef to put into any message
 *   fetch(ref)   gets the file: asks the owner first, then the others, one at a time
 *
 * The receiver pulls chunk by chunk; the serving side keeps no state per download. Files belong
 * to their room: leaving it forgets them all.
 */
export class FileTransfer {
  /** Every file I share, fetch or hold, by id. */
  readonly files: Store<Readonly<Record<string, FileState>>>;

  private readonly states = new WritableStore<Readonly<Record<string, FileState>>>({});
  private readonly held = new Map<string, HeldFile>();
  private readonly downloads = new Map<string, Download>();
  private readonly maxFileBytes: number;
  private readonly maxHeldBytes: number;
  private readonly subscriptions: Unsubscribe[];
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly session: Session,
    options: FileTransferOptions = {},
  ) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxHeldBytes = options.maxHeldBytes ?? DEFAULT_MAX_HELD_BYTES;
    this.files = this.states.asReadonly();
    this.subscriptions = [
      session.onMessage((message) => this.onMessage(message)),
      session.onPeerConnected((seatId) => this.onPeerConnected(seatId)),
      session.onPeerDisconnected((seatId) => this.onPeerDisconnected(seatId)),
      subscribeToChanges(session.roomCode, () => this.clear()),
    ];
    this.timer = setInterval(() => this.replaceStalledSources(), STALL_CHECK_INTERVAL_MS);
  }

  /** Keeps my file, to be served to whoever asks. Put the returned ref wherever the file should show up. */
  async share(file: Blob, name: string = fileNameOf(file)): Promise<FileRef> {
    const owner = this.session.me.get();
    const room = this.session.roomCode.get();
    if (!owner || !room) throw new Error('Not in a room');
    if (file.size > this.maxFileBytes) throw new RangeError(`File too big: ${file.size} bytes, at most ${this.maxFileBytes}`);
    const ref: FileRef = {
      id: randomToken(ID_LENGTH),
      name: name.slice(0, MAX_NAME_LENGTH),
      type: file.type.slice(0, MAX_TYPE_LENGTH),
      size: file.size,
      sha256: await sha256Hex(file),
      owner,
    };
    if (this.session.roomCode.get() !== room) throw new Error('Left the room while the file was being prepared');
    this.hold(ref, file, true);
    return ref;
  }

  /** Makes sure the file is here or on its way. Cheap to call repeatedly. */
  fetch(ref: FileRef): void {
    if (!isFileRef(ref) || ref.size > this.maxFileBytes) return;
    const held = this.held.get(ref.id);
    if (held) {
      held.usedAt = Date.now();
      return;
    }
    if (this.states.get()[ref.id]) return; // on its way, missing, or evicted
    const download = new Download(ref, CHUNK_BYTES);
    this.downloads.set(ref.id, download);
    if (download.isComplete) void this.complete(download); // an empty file
    else this.askNextSource(download);
  }

  /** Stops a download, or drops a file. Releasing my own file means nobody can fetch it from me any more. */
  release(id: string): void {
    this.downloads.delete(id);
    this.held.delete(id);
    this.states.update(({ [id]: _released, ...rest }) => rest);
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const unsubscribe of this.subscriptions) unsubscribe();
    this.clear();
  }

  // --- fetching -----------------------------------------------------------

  private askNextSource(download: Download): void {
    const connected = this.session.connectedPeers.get();
    const owner = download.ref.owner;
    // The owner first; then the others, in random order to spread the uploads.
    const candidates = [owner, ...shuffled(connected.filter((seatId) => seatId !== owner))];
    const next = candidates.find((seatId) => connected.includes(seatId) && !download.asked.has(seatId)) ?? null;
    download.assign(next, Date.now());
    if (next === null) {
      this.setState(download.ref.id, { status: 'missing' });
      return;
    }
    // A missing file stays missing until something of it arrives: asking again is not progress.
    if (this.states.get()[download.ref.id]?.status !== 'missing') this.reportProgress(download);
    this.requestMore(download);
  }

  private requestMore(download: Download): void {
    const source = download.source;
    if (!source) return;
    for (const index of download.nextRequests(REQUEST_WINDOW)) {
      if (!this.session.sendTo(source, TransferMessageType.Want, { id: download.ref.id, i: index })) {
        this.askNextSource(download); // the link went down just now
        return;
      }
    }
  }

  private receiveChunk(from: SeatId, payload: unknown): void {
    const chunk = payload as { id?: unknown; i?: unknown; d?: unknown } | undefined;
    if (typeof chunk?.id !== 'string' || typeof chunk.i !== 'number' || typeof chunk.d !== 'string') return;
    const download = this.downloads.get(chunk.id);
    if (!download?.isExpectedFrom(from)) return;
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = fromBase64(chunk.d);
    } catch {
      return; // garbled: asked again when the source is replaced as stalled
    }
    if (!download.accept(from, chunk.i, bytes, Date.now())) return;
    if (download.isComplete) {
      void this.complete(download);
      return;
    }
    this.reportProgress(download);
    this.requestMore(download);
  }

  private async complete(download: Download): Promise<void> {
    const file = download.assemble();
    let sha256: string | null = null;
    try {
      sha256 = await sha256Hex(file);
    } catch (error) {
      this.session.logger.warn('[p2p-transfer] file could not be checked', error); // counts as a mismatch
    }
    if (this.downloads.get(download.ref.id) !== download) return; // released meanwhile
    if (sha256 !== download.ref.sha256) {
      if (download.chunkCount === 0) {
        this.setState(download.ref.id, { status: 'missing' }); // the ref itself is wrong: nobody can help
        return;
      }
      download.restart(); // someone sent something else: start over with the next player
      this.askNextSource(download);
      return;
    }
    this.downloads.delete(download.ref.id);
    this.hold(download.ref, file, false);
  }

  private onPeerConnected(seatId: SeatId): void {
    // Someone (back) in reach: they may have what nobody else had.
    for (const download of this.downloads.values()) {
      if (download.source !== null) continue;
      download.askAgain(seatId);
      this.askNextSource(download);
    }
  }

  private onPeerDisconnected(seatId: SeatId): void {
    for (const download of this.downloads.values()) if (download.source === seatId) this.askNextSource(download);
  }

  private replaceStalledSources(): void {
    const now = Date.now();
    for (const download of this.downloads.values()) {
      if (download.isComplete) continue; // being checked
      if (download.isStalled(now, STALL_TIMEOUT_MS)) this.askNextSource(download);
      else if (download.source === null && now - download.lastProgressAt > MISSING_RETRY_MS) {
        download.askEveryoneAgain();
        this.askNextSource(download);
      }
    }
  }

  // --- serving ------------------------------------------------------------

  private onMessage(message: PeerMessage): void {
    switch (message.type) {
      case TransferMessageType.Want:
        void this.serve(message.from, message.payload);
        break;
      case TransferMessageType.Chunk:
        this.receiveChunk(message.from, message.payload);
        break;
      case TransferMessageType.None:
        this.onNotAvailable(message.from, message.payload);
        break;
    }
  }

  private async serve(to: SeatId, payload: unknown): Promise<void> {
    const want = payload as { id?: unknown; i?: unknown } | undefined;
    if (typeof want?.id !== 'string' || want.id.length > MAX_ID_LENGTH) return;
    const held = this.held.get(want.id);
    const index = want.i;
    if (!held || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index * CHUNK_BYTES >= held.blob.size) {
      this.session.sendTo(to, TransferMessageType.None, { id: want.id });
      return;
    }
    held.usedAt = Date.now();
    const start = index * CHUNK_BYTES;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await held.blob.slice(start, start + CHUNK_BYTES).arrayBuffer());
    } catch (error) {
      // A file on disk that was changed or deleted since: we do not have it any more.
      this.session.logger.warn('[p2p-transfer] shared file can no longer be read', error);
      this.session.sendTo(to, TransferMessageType.None, { id: want.id });
      return;
    }
    this.session.sendTo(to, TransferMessageType.Chunk, { id: want.id, i: index, d: toBase64(bytes) });
  }

  private onNotAvailable(from: SeatId, payload: unknown): void {
    const id = (payload as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string') return;
    const download = this.downloads.get(id);
    if (download?.source === from) this.askNextSource(download);
  }

  // --- the store ----------------------------------------------------------

  private hold(ref: FileRef, blob: Blob, own: boolean): void {
    this.held.set(ref.id, { ref, blob, own, usedAt: Date.now() });
    this.setState(ref.id, { status: 'ready', file: blob });
    this.evictBeyondBudget();
  }

  private evictBeyondBudget(): void {
    const others = [...this.held.values()].filter((held) => !held.own).sort((a, b) => a.usedAt - b.usedAt);
    let total = others.reduce((sum, held) => sum + held.blob.size, 0);
    for (const held of others) {
      if (total <= this.maxHeldBytes) return;
      this.held.delete(held.ref.id);
      total -= held.blob.size;
      // Not fetched again on its own: that would only push out the next file.
      this.setState(held.ref.id, { status: 'evicted' });
    }
  }

  private reportProgress(download: Download): void {
    this.setState(download.ref.id, { status: 'fetching', received: download.receivedBytes, size: download.ref.size });
  }

  private setState(id: string, state: FileState): void {
    this.states.update((all) => ({ ...all, [id]: state }));
  }

  /** Files belong to the room they were shared in. */
  private clear(): void {
    this.held.clear();
    this.downloads.clear();
    this.states.set({});
  }
}

function fileNameOf(blob: Blob): string {
  return typeof File !== 'undefined' && blob instanceof File && blob.name ? blob.name : DEFAULT_NAME;
}

function shuffled<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}
