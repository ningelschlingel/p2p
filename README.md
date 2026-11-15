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
  directory: myRoomDirectory, // your backend, see the RoomDirectory port
  transport: createPeerJsTransport({ iceServers: [{ urls: 'stun:stun.example.org' }, myTurnServer] }),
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
moves.append({ from: 'e2', to: 'e4' });
moves.entries.subscribe((entries) => replay(entries));
```

Every piece of state is a `Store` with `get()` and `subscribe(listener)` (Svelte's store contract; React's `useSyncExternalStore` accepts it too).

## Architecture of `p2p-session`

```
src/
  domain/    Room, Seat, identifiers, errors, liveness policies. Pure, no I/O.
  ports/     What adapters implement: RoomDirectory, Transport, SessionPersistence, PageEnvironment.
  mesh/      Full-mesh link layer over any Transport: heartbeats, presence, redial, message slicing.
  session/   The application layer: Session (facade), Membership (one stay in one room), command/update bus.
  sync/      SyncChannel: an ordered list of entries replicated to every player, ordered by the host or between the peers.
  adapters/  In-memory directory and transport, localStorage persistence, browser page environment.
  shared/    Store, Emitter and other small building blocks.
```

The core reaches servers only through the ports. To use a different backend or signaling service, write an adapter; the core does not change. The in-memory room directory enforces every rule of the contract and doubles as a reference for adapter authors.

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
