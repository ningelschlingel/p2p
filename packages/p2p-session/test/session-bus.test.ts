import { describe, expect, it } from 'vitest';
import { toPeerAddress, toRoomCode, toSeatId, toUserId, type SeatId } from '../src/domain/identifiers.js';
import type { Room, Seat } from '../src/domain/room.js';
import type { PeerMesh, PeerMessage } from '../src/mesh/peer-mesh.js';
import { SessionBus, type Update } from '../src/session/session-bus.js';

const me = toSeatId('ME');
const host = toSeatId('HOST');
const other = toSeatId('OTHER');

function seat(id: SeatId, order: number): Seat {
  return { id, userId: toUserId(`user-${id}`), name: id, address: toPeerAddress(`p2p-${id}-A`), order, joinedAt: 0, lastSeen: 0 };
}

function roomWith(hostId: SeatId, hostEpoch: number): Room {
  const seats = { [me]: seat(me, 2), [host]: seat(host, 0), [other]: seat(other, 1) };
  return { code: toRoomCode('ROOM1'), hostId, hostEpoch, maxPlayers: 4, seats, expiresAt: Number.MAX_SAFE_INTEGER };
}

function busInRoom(initial: Room) {
  let room = initial;
  let receive: (message: PeerMessage) => void = () => undefined;
  const mesh = {
    onMessage: (listener: (message: PeerMessage) => void) => {
      receive = listener;
      return () => undefined;
    },
    send: () => false,
    broadcast: () => undefined,
  } as unknown as PeerMesh;
  const bus = new SessionBus(mesh, { me: () => me, room: () => room });
  const delivered: unknown[] = [];
  bus.onUpdate((update) => delivered.push(update.payload));
  return {
    bus,
    delivered,
    receiveUpdate: (from: SeatId, update: Update) => receive({ from, type: '_upd', payload: update }),
    changeRoom: (next: Room) => {
      room = next;
      bus.deliverHeldUpdates();
    },
  };
}

describe('session bus', () => {
  it('delivers updates of the current host only', () => {
    const { delivered, receiveUpdate } = busInRoom(roomWith(host, 1));

    receiveUpdate(host, { epoch: 1, type: 'state', payload: 'from the host' });
    receiveUpdate(other, { epoch: 1, type: 'state', payload: 'forged' });

    expect(delivered).toEqual(['from the host']);
  });

  it('holds updates of a host change it has not heard of, until the directory confirms the new host', () => {
    const { delivered, receiveUpdate, changeRoom } = busInRoom(roomWith(host, 1));

    receiveUpdate(other, { epoch: 2, type: 'state', payload: 'from the new host' });
    receiveUpdate(me, { epoch: 2, type: 'state', payload: 'forged for the new era' });
    expect(delivered).toEqual([]);

    changeRoom(roomWith(other, 2));
    expect(delivered).toEqual(['from the new host']);
  });

  it('drops updates of a host that was replaced', () => {
    const { delivered, receiveUpdate } = busInRoom(roomWith(other, 2));
    receiveUpdate(host, { epoch: 1, type: 'state', payload: 'stale' });
    expect(delivered).toEqual([]);
  });

  it('says when a command could not be sent', () => {
    const { bus } = busInRoom(roomWith(host, 1));
    expect(bus.sendCommand('move', {})).toBe(false); // the stub mesh has no link to the host
  });
});
