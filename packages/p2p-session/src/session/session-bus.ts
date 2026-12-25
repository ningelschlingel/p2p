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
  /** Host -> one player: "I am taking your seat away", so that they can tell it from an accident. */
  Kick: '_kick',
} as const;

const RESERVED_PREFIX = '_';
/** Updates of a host change we have not heard of yet. Bounded: anyone can claim a future epoch. */
const MAX_HELD_UPDATES = 64;

export function assertApplicationMessageType(type: string): void {
  if (type.startsWith(RESERVED_PREFIX)) {
    throw new RangeError(`Message type "${type}" is reserved: types starting with "${RESERVED_PREFIX}" belong to the session`);
  }
}

interface BusContext {
  me(): SeatId | null;
  room(): Room | null;
}

interface HeldUpdate {
  readonly from: SeatId;
  readonly update: Update;
}

/**
 * The host-authoritative message flow: players send commands to the host, the host publishes
 * updates to everyone. Other application messages go peer to peer, past the host.
 *
 * Who the host is, is the room directory's word: an update counts only if it comes from the seat
 * the directory names as host, in the directory's current host era.
 */
export class SessionBus {
  private readonly commands = new Emitter<Command>();
  private readonly updates = new Emitter<Update>();
  private readonly directMessages = new Emitter<PeerMessage>();
  private heldUpdates: HeldUpdate[] = [];
  private kicked = false;

  constructor(
    private readonly mesh: PeerMesh,
    private readonly context: BusContext,
  ) {
    mesh.onMessage((message) => this.route(message));
  }

  onCommand(listener: Listener<Command>): Unsubscribe {
    return this.commands.on(listener);
  }

  /** Only updates of the room's current host arrive here. */
  onUpdate(listener: Listener<Update>): Unsubscribe {
    return this.updates.on(listener);
  }

  onDirectMessage(listener: Listener<PeerMessage>): Unsubscribe {
    return this.directMessages.on(listener);
  }

  /**
   * On the host itself the command is delivered locally. Returns false when it could not be sent:
   * not in a room, or no link to the host right now. A sent command may still be lost in a host change.
   */
  sendCommand(type: string, payload: unknown): boolean {
    const me = this.context.me();
    const room = this.context.room();
    if (!me || !room) return false;
    if (room.hostId === me) {
      this.commands.emit({ from: me, type, payload });
      return true;
    }
    return this.mesh.send(room.hostId, BusFrame.Command, { type, payload });
  }

  /**
   * Host only: to everyone (the host included), or just to `to`, for example a snapshot for a
   * player who just connected. Returns false when we are not the host, or `to` is not linked.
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

  /** Host only. Just the announcement: the seat itself is taken away in the directory. */
  announceKick(to: SeatId): void {
    this.mesh.send(to, BusFrame.Kick);
  }

  get wasKicked(): boolean {
    return this.kicked;
  }

  /** Call after the room changed: updates that were ahead of our view of the room may count now. */
  deliverHeldUpdates(): void {
    const room = this.context.room();
    if (!room || this.heldUpdates.length === 0) return;
    const held = this.heldUpdates;
    this.heldUpdates = held.filter(({ update }) => update.epoch > room.hostEpoch);
    for (const { from, update } of held) {
      if (isFromCurrentHost(room, from, update)) this.updates.emit(update);
    }
  }

  reset(): void {
    this.heldUpdates = [];
    this.kicked = false;
  }

  private route(message: PeerMessage): void {
    switch (message.type) {
      case BusFrame.Command:
        this.receiveCommand(message);
        break;
      case BusFrame.Update:
        this.receiveUpdate(message);
        break;
      case BusFrame.Kick:
        if (message.from === this.context.room()?.hostId) this.kicked = true;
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

  private receiveUpdate(message: PeerMessage): void {
    const received = message.payload as Partial<Update> | undefined;
    const room = this.context.room();
    if (!room || typeof received?.type !== 'string' || typeof received.epoch !== 'number') return;
    const update: Update = { epoch: received.epoch, type: received.type, payload: received.payload };
    if (update.epoch > room.hostEpoch) {
      // A new host may publish before the directory tells us about the change. Kept until it does.
      this.heldUpdates.push({ from: message.from, update });
      if (this.heldUpdates.length > MAX_HELD_UPDATES) this.heldUpdates.shift();
      return;
    }
    // Else: from a host that has since been replaced, or from someone who is not the host at all.
    if (isFromCurrentHost(room, message.from, update)) this.updates.emit(update);
  }
}

function isFromCurrentHost(room: Room, from: SeatId, update: Update): boolean {
  return update.epoch === room.hostEpoch && from === room.hostId;
}
