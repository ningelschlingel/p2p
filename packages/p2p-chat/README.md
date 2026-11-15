# @ningelschlingel/p2p-chat

> **Experimental (alpha).** The API will change between releases. The PeerJS transport and audio/video have not yet been tested across browsers and devices.

Chat for a p2p-session room: text, attachments, or both, with history for players who join late. Ordered between the peers by default (no host involved), or by the host.

```ts
const chat = createChat(session, { isAttachment: isFileRef }); // attachments are optional
chat.send('hello');
chat.messages.subscribe(render);
```
