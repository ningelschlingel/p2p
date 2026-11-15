# @ningelschlingel/p2p-chat

Chat for a p2p-session room: text, attachments, or both, with history for players who join late. Ordered between the peers by default (no host involved), or by the host.

```ts
const chat = createChat(session, { isAttachment: isFileRef }); // attachments are optional
chat.send('hello');
chat.messages.subscribe(render);
```
