# p2p suite

> **Experimental (alpha).** The API will change between releases. The PeerJS transport and audio/video have not yet been tested across browsers and devices.

Framework-independent npm packages for browser peer-to-peer sessions: rooms, seats, one host, host change and recovery after a reload, with optional chat and audio/video on top. The suite does not replace general p2p libraries; it adds the session layer on top of a transport.

| Package | Purpose | Depends on |
| --- | --- | --- |
| `@ningelschlingel/p2p-session` | Core: rooms, seats, host control, host change, presence, command/update bus, large messages in parts. Defines the ports and ships in-memory adapters. | – |
| `@ningelschlingel/p2p-transport-peerjs` | Transport adapter for PeerJS: data links and media calls | `p2p-session`, `peerjs` (peer) |
| `@ningelschlingel/p2p-chat` | Chat with text and attachments, history for late joiners; ordered between the peers or by the host | `p2p-session` (peer) |
| `@ningelschlingel/p2p-transfer` | Files of any kind, pulled chunk by chunk from whoever has them, checked by SHA-256 | `p2p-session` (peer) |
| `@ningelschlingel/p2p-audio-video` | Voice and video calls over the full mesh (experimental) | `p2p-session` (peer) |

Feature packages take `p2p-session` as a peer dependency, so an application has exactly one session.

## Usage

```ts
import { createSession } from '@ningelschlingel/p2p-session';
import { createPeerJsTransport } from '@ningelschlingel/p2p-transport-peerjs';
import { createChat } from '@ningelschlingel/p2p-chat';

const session = createSession({
  directory: myRoomDirectory, // your backend, see "Your own backend"
  transport: createPeerJsTransport({ iceServers: fetchIceServers }), // see "TURN"
});
const chat = createChat(session);

await session.restore(); // gets the seat back after a reload
const code = await session.createRoom({ name: 'Ada' });
session.players.subscribe((players) => render(players));
chat.send('hello');
```

For shared, ordered data, open a sync channel and choose who sets the order:

```ts
import { createSyncChannel } from '@ningelschlingel/p2p-session';

// No host: never waits for anyone. Chat uses this by default.
const notes = createSyncChannel(session, { name: 'notes', ordering: 'peers', isValid: isNote });

// The current host sets the order and may reject entries; the host role moves on when the host leaves.
const moves = createSyncChannel(session, {
  name: 'moves',
  ordering: 'host',
  isValid: isMove,                           // shape only: runs on every player and on every replay
  authorize: (move, from) => isTurnOf(from), // the rules: runs on the host only, when an entry is submitted
});
moves.append({ from: 'e2', to: 'e4' }); // only the newest `maxEntries` (500) are kept: raise it for long games
moves.entries.subscribe((entries) => replay(entries));
```

Every piece of state is a `Store` with `get()` and `subscribe(listener)` (Svelte's store contract; React's `useSyncExternalStore` accepts it too).

### Changing rooms

The newest of `createRoom()`, `joinRoom()` and `leave()` wins, also over a `restore()` that is still under way. A create or join that lost throws an `AttemptSupersededError` (check with `isAttemptSuperseded`): nothing to show to the player. Joining another room leaves the current one only once the new seat is certain, so a mistyped code costs nothing.

### Host controls

`session.kick(seatId)` takes a player's seat away; their `problem` becomes `'kicked'`. It is not a ban: they can join again with the code. `session.transferHost(seatId)` hands the host role on.

### TURN

STUN alone does not connect players behind strict NATs, on many mobile networks, or behind firewalls. For them you need a TURN server, which relays the traffic. Its credentials end up in the browser, so let your backend hand out short-lived ones:

```ts
const fetchIceServers = async () => (await fetch('/api/ice-servers')).json(); // RTCIceServer[]
createPeerJsTransport({ iceServers: fetchIceServers, iceServersRefreshMs: 30 * 60_000 });
```

They are fetched before the first connection and renewed for later ones. `iceTransportPolicy: 'relay'` forces everything through TURN, to test that it works.

### What is trusted

Players' browsers are not trusted with the room (your backend's rules see to that), and hosts check entries of host-ordered channels. Not protected against, by a player who has the room code:

- **Authors of relayed entries.** Peers pass on entries of others, so `from` in a sync channel or chat is as claimed by whoever sent it.
- **History after a host change or a host reload.** For 30 seconds, the host takes what it missed from the others without checking it against `authorize`.
- **Claiming the host role.** Any seated player can.

## Your own backend

Implement `RoomStore` (atomic read-modify-write of one room, and watching it) and wrap it in a `RuleDirectory`, or implement the whole `RoomDirectory` port. Either way, run the contract tests against it:

```ts
import { roomDirectoryContract } from '@ningelschlingel/p2p-session/testing';

for (const { name, run } of roomDirectoryContract) it(name, () => run({ connect: (user) => myDirectoryFor(user) }));
```

`RuleDirectory` runs in the browser. If browsers write to your database directly, the database must enforce the rules listed at the `RoomDirectory` port as well.

## Architecture of `p2p-session`

```
src/
  domain/    Room, Seat, identifiers, errors, liveness policies. Pure, no I/O.
  ports/     What adapters implement: RoomDirectory (or just RoomStore), Transport, SessionPersistence, PageEnvironment.
  mesh/      Full-mesh link layer over any Transport: heartbeats, presence, redial, message slicing.
  session/   The application layer: Session (facade), Membership (one stay in one room), command/update bus.
  sync/      SyncChannel: an ordered list of entries replicated to every player, ordered by the host or between the peers.
  adapters/  RuleDirectory, in-memory directory and transport, localStorage persistence, browser page environment.
  testing/   The contract tests for room directories (`p2p-session/testing`).
  shared/    Store, Emitter and other small building blocks.
```

The core reaches servers only through the ports. To use a different backend or signaling service, write an adapter; the core does not change. `RuleDirectory` holds every rule of the directory contract; the in-memory directory only adds the storage.

## Development

```sh
npm install
npm run build       # builds all packages in dependency order (tsc -b)
npm test            # runs the tests against the sources
npm run typecheck   # type-checks packages and tests
```

## Adding a package

1. Copy `packages/p2p-chat` to `packages/<name>` and update `name`, `description` and `repository.directory`.
2. Add `{ "path": "packages/<name>" }` to the root `tsconfig.json`, and an alias to `vitest.config.ts` and `tsconfig.test.json`.

## Releasing

Releases are automated with [Changesets](https://github.com/changesets/changesets) and the `Release` workflow. All packages share one version.

1. With every change worth releasing, run `npm run changeset`, pick the bump (patch, minor, major) and describe the change. Commit the generated file with the change.
2. On every push to `main`, the workflow collects the pending changesets into a "Version Packages" pull request that bumps the versions and writes the changelogs.
3. Merging that pull request publishes the new versions to npm and creates a GitHub release per package.

The suite is in alpha pre-release mode (`.changeset/pre.json`): versions look like `0.1.0-alpha.3` and are published under the npm tag `alpha`, so `npm install @ningelschlingel/p2p-session@alpha` is needed to get them. `npx changeset pre exit` ends the alpha; the next release is then a normal one.

The workflow needs an npm access token with publish rights for the `@ningelschlingel` scope, stored as the repository secret `NPM_TOKEN`.

## License

[MIT](LICENSE)
