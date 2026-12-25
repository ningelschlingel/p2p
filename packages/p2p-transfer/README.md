# @ningelschlingel/p2p-transfer

> **Experimental (alpha).** The API will change between releases. The PeerJS transport and audio/video have not yet been tested across browsers and devices.

Peer-to-peer file transfer on top of p2p-session: files of any kind, fetched from whoever has them.

```ts
const transfer = createFileTransfer(session);
const ref = await transfer.share(file);   // a small FileRef: put it into a chat message or game state
transfer.fetch(ref);                      // on the other side
transfer.files.subscribe((files) => render(files[ref.id])); // fetching, ready, missing or evicted
```

Files are held in memory, by default up to 100 MiB each. They are gone once everyone who has them left the room or reloaded.
