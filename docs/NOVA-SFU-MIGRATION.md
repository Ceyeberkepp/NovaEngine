# Nova SFU — replacing WebRTC and LiveKit (v0.4.0)

Gustavo, 2027-01-01: "I want that media engine to replace WebRTC and
LiveKit." Nova Media now owns the whole path — no `RTCPeerConnection`,
no SDP, no ICE, no LiveKit server/SDK in Nova apps.

## What replaces what

| WebRTC / LiveKit piece | Nova replacement |
|---|---|
| LiveKit server (SFU) | `NovaSfuRoom` (`src/sfu.ts`): rooms, participants, publish/subscribe, simulcast layer selection per subscriber bandwidth, NACK retransmit cache, keyframe requests, stats |
| SDP offer/answer + ICE signaling | Nova signaling (`validateNovaSignal`): join/publish/subscribe/mute/keyframe/nack/feedback/data/leave/ping over the app's authenticated WebSocket |
| TURN server | Nova Relay (`NovaRelay` core + `@cyverax/nova-engine/relay-server` UDP server): ephemeral allocations, peer permissions, channel binding, quota, expiry |
| RTP/SRTP packets | Nova packet format (`encodeNovaPacket`/`decodeNovaPacket`, `fragmentFrame`, `NovaFrameReassembler`): kind/track/participant/sequence/timestamp/layer/keyframe/fragment header |
| Codec negotiation (SDP) | `negotiateCodec`: AV1/VP9/H.264/VP8 video+screen, Opus audio; no common codec = subscribe refused honestly |
| DataChannel | Nova data channel in `NovaSfuRoom.sendData`: reliable (deduped) or unreliable, bounded payload |
| LiveKit Room/Track SDK | App adapter over Nova signaling + packets; publish/subscribe/mute/data events map 1:1 (see below) |

## Transport

- Browser: encoded frames (WebCodecs) as Nova packets over WebTransport
  datagrams where available, else binary WebSocket. WebSocket is TCP —
  head-of-line blocking under loss is a real limit, stated in UI.
- Native agents/apps: Nova packets over UDP, via Nova Relay when direct
  UDP is blocked. Platform codecs (Media Foundation / VideoToolbox /
  VAAPI / libx264 named honestly) feed the same packet format.
- Congestion: receiver feedback (`feedback` signal + subscriber
  bandwidth) drives simulcast layer selection and the existing AIMD
  bitrate controller. Not a proven GCC/BBR equivalent yet.

## Honest browser limits

- Capture still needs `getUserMedia`/`getDisplayMedia` permission APIs —
  browsers offer no other device path. That is capture, not WebRTC.
- In-browser encode/decode needs WebCodecs + `MediaStreamTrackProcessor`.
  Chrome/Edge: yes. Safari: partial, version-dependent. Firefox:
  incomplete. `probeBrowserMedia()` feature-tests the real browser;
  `reportSfuCapabilities()` exposes `browserPublishEncoded` /
  `browserSubscribeEncoded` and a reason. Apps must show unavailable
  where the probe fails — never a fake connected state.
- Audio capture/Opus encode and OS clipboard remain host/platform work
  (`media.audio`/`media.clipboard` still not-implemented capabilities);
  the SFU forwards encoded Opus packets once a host produces them.
- Payload E2EE is a seam (host AES-GCM), not an audited design yet;
  confidentiality today is WSS/TLS + authenticated signaling + relay
  tokens. Own CA remains internal trust only.

## App migration

1. Remove LiveKit SDK/server and any `RTCPeerConnection` code.
2. Server: one `NovaSfuRoom` per room; authenticate participant on the
   app WebSocket, apply `validateNovaSignal` messages, forward
   `NovaDelivery[]` packets to subscriber sockets; run Nova Relay UDP
   for native/remote-desktop paths that need relaying.
3. Client: probe with `probeBrowserMedia()`; publish encoded tracks
   (camera/mic/screen) as fragmented Nova packets; subscribe and decode
   with WebCodecs; data via `sendData`.
4. NexusRMM remote: agent publishes screen track (existing frame
   pipeline + encoder backend), console subscribes; control/input on
   the data channel; relay replaces TURN credentials flow.
5. Nexus Workspace/NovaNexus is excluded from Nova Engine by Gustavo's
   direction and is NOT migrated by this change; it keeps its own stack
   until he directs otherwise.

Capabilities: `media.sfu`, `media.nova_signaling`, `media.nova_relay`,
`media.data_channel` (handshake, all languages). Not full production:
real-browser WebCodecs proof, real-network loss/NAT proof, and native
codec proof on real machines are still required per app.
