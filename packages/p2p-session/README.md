# @ningelschlingel/p2p-session

> **Experimental (alpha).** The API will change between releases. The PeerJS transport and audio/video have not yet been tested across browsers and devices.

The core of the p2p suite: browser sessions without a game server. Rooms, seats, one host, host change, presence, recovery after a reload, a command/update bus, sync channels and large messages in parts.

It reaches servers only through two ports, which you supply as adapters:

- `RoomDirectory`: your backend, which keeps rooms and seats and rejects illegal changes.
- `Transport`: how browsers connect, for example `@ningelschlingel/p2p-transport-peerjs`.

In-memory adapters for both are included, for tests and demos. See the repository README for usage.
