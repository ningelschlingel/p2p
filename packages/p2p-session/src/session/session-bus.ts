import type { SeatId } from '../domain/identifiers.js';
import type { Room } from '../domain/room.js';
import type { PeerMesh, PeerMessage } from '../mesh/peer-mesh.js';
import { Emitter } from '../shared/emitter.js';
import type { Listener, Unsubscribe } from '../shared/store.js';

/** Player -> host. Only the host receives commands. */
export interface Command {
  readonly from: SeatId;
  readonly type: string;
  readonly payload: unknown;
}

/** Host -> players. `epoch` is the host era the update was published in. */
export interface Update {
  readonly epoch: number;
  readonly type: string;
  readonly payload: unknown;
}

const BusFrame = {
  Command: '_cmd',
  Update: '_upd',
} as const;

const RESERVED_PREFIX = '_';

export function assertApplicationMessageType(type: string): void {
  if (type.startsWith(RESERVED_PREFIX)) {
    throw new RangeError(`Message type "${type}" is reserved: types starting with "${RESERVED_PREFIX}" belong to the session`);
  }
}

interface BusContext {
  me(): SeatId | null;
  room(): Room | null;
}

/**
 * The host-authoritative message flow: players send commands to the host, the host publishes
 * updates to everyone. Other application messages go peer to peer, past the host.
 */
export class SessionBus {
  private readonly commands = new Emitter<Command>();
  private readonly updates = new Emitter<Update>();
  private readonly directMessages = new Emitter<PeerMessage>();
  private highestEpoch = 0;

  constructor(
    private readonly mesh: PeerMesh,
    private readonly context: BusContext,
  ) {
    mesh.onMessage((message) => this.route(message));
  }

  onCommand(listener: Listener<Command>): Unsubscribe {
    return this.commands.on(listener);
  }

  /** Updates of a host that has since been replaced are dropped. */
  onUpdate(listener: Listener<Update>): Unsubscribe {
    return this.updates.on(listener);
  }

  onDirectMessage(listener: Listener<PeerMessage>): Unsubscribe {
    return this.directMessages.on(listener);
  }

  /** On the host itself the command is delivered locally. Best effort across a host change. */
  sendCommand(type: string, payload: unknown): void {
    const me = this.context.me();
    const room = this.context.room();
    if (!me || !room) return;
    if (room.hostId === me) {
      this.commands.emit({ from: me, type, payload });
      return;
    }
    this.mesh.send(room.hostId, BusFrame.Command, { type, payload });
  }

  /**
   * Host only: to everyone (the host included), or just to `to`, for example a snapshot for a
   * player who just connected. Returns false when we are not the host.
   */
  publishUpdate(type: string, payload: unknown, to?: SeatId): boolean {
    const me = this.context.me();
    const room = this.context.room();
    if (!me || room?.hostId !== me) return false;
    const update: Update = { epoch: room.hostEpoch, type, payload };
    if (to !== undefined) return this.mesh.send(to, BusFrame.Update, update);
    this.mesh.broadcast(BusFrame.Update, update);
    this.updates.emit(update);
    return true;
  }

  /** Host epochs are also learned from the room directory, which may know of a host change first. */
  observeEpoch(epoch: number): void {
    this.highestEpoch = Math.max(this.highestEpoch, epoch);
  }

  reset(): void {
    this.highestEpoch = 0;
  }

  private route(message: PeerMessage): void {
    switch (message.type) {
      case BusFrame.Command:
        this.receiveCommand(message);
        break;
      case BusFrame.Update:
        this.receiveUpdate(message.payload);
        break;
      default:
        if (!message.type.startsWith(RESERVED_PREFIX)) this.directMessages.emit(message);
    }
  }

  private receiveCommand(message: PeerMessage): void {
    const me = this.context.me();
    if (!me || this.context.room()?.hostId !== me) return;
    const command = message.payload as { type?: unknown; payload?: unknown } | undefined;
    if (typeof command?.type !== 'string') return;
    this.commands.emit({ from: message.from, type: command.type, payload: command.payload });
  }

  private receiveUpdate(payload: unknown): void {
    const update = payload as Partial<Update> | undefined;
    if (typeof update?.type !== 'string' || typeof update.epoch !== 'number') return;
    if (update.epoch < this.highestEpoch) return; // from a host that has since been replaced
    this.highestEpoch = update.epoch;
    this.updates.emit({ epoch: update.epoch, type: update.type, payload: update.payload });
  }
}
