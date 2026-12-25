# @ningelschlingel/p2p-audio-video

> **Experimental (alpha).** The API will change between releases. The PeerJS transport and audio/video have not yet been tested across browsers and devices.

Voice and video calls among the players of a p2p-session room. Gives state and streams; the application renders them. Capture settings: the `microphone` and `camera` options. Experimental: not yet tested across browsers and devices.

```ts
const call = createAudioVideo(session);
await call.join();                    // from a click
await call.setCameraEnabled(true);
call.members.subscribe(render);       // who is in the call, muted, speaking, and their streams
await call.setMicrophoneDevice(id);   // from navigator.mediaDevices.enumerateDevices()
```
