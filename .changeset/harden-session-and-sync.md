---
'@ningelschlingel/p2p-session': minor
'@ningelschlingel/p2p-chat': minor
'@ningelschlingel/p2p-transfer': minor
'@ningelschlingel/p2p-audio-video': minor
'@ningelschlingel/p2p-transport-peerjs': minor
---

Breaking:

- `SessionProblem` has a new value, `'kicked'`.
- `RoomDirectory` has a new method, `transferHost`. The new `RuleDirectory` implements the whole contract on top of a small `RoomStore`.
- `createRoom()` and `joinRoom()` throw an `AttemptSupersededError` when a newer create, join, leave or dispose took their place.
- `joinRoom()` and `createRoom()` leave the current room only once the new seat is certain.
- `append()` of a sync channel throws a `RangeError` for values of more than 1,000,000 characters.
- `leave()` of a call also turns off a camera that was only a preview.

New:

- `p2p-session/testing`: contract tests for room directories.
- `session.kick()`, `session.transferHost()` and `session.signaling`.
- PeerJS transport: `iceServers` may be a function, for short-lived TURN credentials; `iceTransportPolicy`.
- Calls: `setMicrophoneDevice()`, `setCameraDevice()`, `retryMicrophone()`, and capture constraints as options.

Fixed:

- Overlapping create, join, leave, restore and dispose no longer end in the wrong room, or leave seats behind.
- Sync channels, chats and calls opened after the players connected get the history and state.
- Entries sent around a host change no longer stay pending forever, and long histories reach late joiners.
- One entry from the far future can no longer make a channel unusable, and players can no longer bypass `authorize` at any time.
- File transfer: chunks are taken only from players who were asked, and wrong ones no longer end the download.
- Calls: leaving while the microphone prompt is open no longer joins afterwards, the camera goes off with the room, and a denied device can be tried again.
