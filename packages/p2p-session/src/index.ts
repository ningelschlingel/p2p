// Session
export { createSession, Session } from './session/session.js';
export type { CreateRoomOptions, JoinOptions, SessionDependencies, SessionMedia, SessionPhase } from './session/session.js';
export { AttemptSupersededError, isAttemptSuperseded } from './session/turn.js';
export { DEFAULT_SESSION_CONFIG, resolveSessionConfig } from './session/session-config.js';
export type { SessionConfig } from './session/session-config.js';
export type { Command, Update } from './session/session-bus.js';
export type { Player } from './session/player.js';
export type { IncomingMediaCall, PeerMessage } from './mesh/peer-mesh.js';

// Sync channels
export { createSyncChannel } from './sync/sync-channel.js';
export type {
  HostOrderedChannelOptions,
  PeerOrderedChannelOptions,
  SyncChannel,
  SyncChannelOptions,
} from './sync/sync-channel.js';
export type { LoggedEntry, SyncAuthorization, SyncEntry, SyncOrdering, SyncValueGuard } from './sync/sync-entry.js';

// Domain
export { newSeatId, toPeerAddress, toRoomCode, toSeatId, toUserId } from './domain/identifiers.js';
export type { PeerAddress, RoomCode, SeatId, UserId } from './domain/identifiers.js';
export { isSeated, rosterOf, seatCount, seatOf, seatsInJoinOrder } from './domain/room.js';
export type { Room, Seat } from './domain/room.js';
export { DirectoryError, isDirectoryError } from './domain/directory-error.js';
export type { DirectoryErrorCode } from './domain/directory-error.js';
export { isTransient, problemFrom } from './domain/session-problem.js';
export type { SessionProblem } from './domain/session-problem.js';
export { isLinked } from './domain/presence.js';
export type { PeerPresence } from './domain/presence.js';

// Ports
export type { NewRoom, RoomDirectory, SeatClaim, SeatIncarnation, SeatMode } from './ports/room-directory.js';
export type { RoomChange, RoomStore, StoredRoom } from './ports/room-store.js';
export type { DataChannel, MediaCall, MediaKind, OutgoingTracks, Transport, TransportStatus } from './ports/transport.js';
export type { SavedSession, SessionPersistence } from './ports/session-persistence.js';
export type { PageEnvironment } from './ports/page-environment.js';
export type { Logger } from './ports/logger.js';

// Adapters
export { InMemoryRoomBackend } from './adapters/in-memory-room-directory.js';
export type { InMemoryDirectoryOptions } from './adapters/in-memory-room-directory.js';
export { RuleDirectory } from './adapters/rule-directory.js';
export type { RuleDirectoryOptions } from './adapters/rule-directory.js';
export { InMemoryNetwork } from './adapters/in-memory-transport.js';
export type { InMemoryTransportOptions } from './adapters/in-memory-transport.js';
export { localStorageSessionPersistence, memorySessionPersistence } from './adapters/session-persistence.js';
export { browserPageEnvironment } from './adapters/browser-page-environment.js';
export { staticPageEnvironment } from './adapters/static-page-environment.js';

// State contract, for modules built on the session
export { derived, subscribeToChanges, WritableStore } from './shared/store.js';
export type { Equality, Listener, Store, Unsubscribe } from './shared/store.js';
export { Emitter } from './shared/emitter.js';
export { sameEntries, sameItems } from './shared/equality.js';
export { randomToken } from './shared/random.js';
