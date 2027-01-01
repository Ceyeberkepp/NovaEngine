# Nova Media Engine (Nova Engine module, v0.4.0)

Gustavo's direction (2026-12-29): build the media engine from scratch,
all of it; reuse the building blocks from Nexus Workspace/NovaNexus media
where they fit; the engine is part of Nova Engine (the unified core),
consumed by NexusRMM remote first; Nova Engine "should be a media engine
a security engine does all". Nexus Workspace itself is not broken or
reworked: its blocks (Pion WebRTC peer shape, own TURN relay with
session-scoped ephemeral credentials, opaque signaling relay,
data-channel control, measured RTCStats in the console) are the proven
patterns this engine is built on.

Extracted from the in-tree Go module first built in NexusRMM
(`agent/internal/mediaengine`, phase 58, `docs/nova-media-engine.md`
there). This repo is now the canonical home; NexusRMM pins the Go module
here instead of keeping its own copy.

## Architecture (ours)

```
capture ──► frame pipeline ──► encoder backend ──► transport
  │         (this module)        (interface)        │
  │                                                 ▼
  └─ input injection ◄── data channel ◄── console (browser decode)
consent/audit wrap every stage (host session helper + server audit)
```

- **Frame pipeline** (`src/media.ts`, `native/go/media.go`,
  `native/rust/src/media.rs`, C kernel steps): BGRA box-downscale to
  ≤1920 wide, even dimensions, never upscale; frame pacing (max fps,
  drop+count, never queue); latest-frame slot (capacity 1, stale frames
  overwritten+counted).
- **Adaptive bitrate**: AIMD controller driven by RTCP/RTCStats loss
  fraction (`lossFractionFromStats` TS/Go/Rust, C
  `nova_loss_fraction_from_stats` since v0.3.14 — measured counters
  only, reset-safe; loss math only, audio/clipboard still false),
  bounded 300–8000 kbps, cooldown-damped; material change (>20%) signals
  the host to restart the encoder at the new target.
- **Encoder backend** (interface seam): current backend is **libx264 via
  the bundled ffmpeg binary — a third-party codec, named honestly** in
  capability reporting (`encoder: "libx264 (bundled ffmpeg, software)"`,
  `hardwareEncode: false`). A hand-rolled H.264 encoder is not shipped
  unproven; the seam is where a native OS encoder (Windows Media
  Foundation, VideoToolbox, VAAPI) lands without changing capture,
  pipeline, transport, or consent.
- **Transport seams**: ephemeral TURN credential shape/expiry validation
  and opaque signaling-message validation (known types, bounded payload)
  are shared here; the Pion peer, own TURN relay, signaling relay, and
  data channel are host code built on the Workspace blocks. Credentials
  are issued only after consent and revoked on every terminal transition
  by the host.
- **Capture/input**: platform host code (Windows DXGI/GDI session helper,
  Linux X11/Wayland portal, macOS ScreenCaptureKit; SendInput/XTest/
  CGEvent), consent-gated. Not in this module — and not claimed here.

## Honest limits

- **Audio: not implemented** (`audio_not_implemented` in capabilities).
  The seam (`AudioChannel`) exists; WASAPI loopback + Opus needs native
  capture, consent UX, and real-machine proof. v0.3.1 fixes the request
  shape + validation (`AudioChannelRequest`: explicit consent, Opus,
  8–48 kHz, 1–2 ch, 16–256 kbps) in TS/Go/Rust/C so hosts consent-gate
  now; a valid request still returns not-implemented. v0.3.8 adds the
  shared PCM pipeline core (TS/Go; Rust parity v0.3.9; C parity v0.3.10): `createAudioPacketizer` validates
  exact PCM16 frame sizes (10/20/40/60 ms), sequences and meters frames
  (RMS dBFS/peak/silence, `encoded: false` — not Opus), and
  `AudioJitterBuffer` holds in-order playback with duplicate/late/
  overflow drops counted and explicit gap-skip. Capture + Opus encode
  remain host work; capability stays false.
- **Clipboard: not implemented** (`clipboard_not_implemented`); file
  transfer is its own signed, consent-gated host feature, not a media
  channel. v0.3.1 request shape: text/plain only, ≤256 KiB, explicit
  consent (`ClipboardSyncRequest`). v0.3.8 adds the shared sync core
  (TS/Go; Rust parity v0.3.9; C parity v0.3.10): `createClipboardSync` consent/direction/size-gates text,
  suppresses unchanged offers and echoes, and refuses stale/replayed
  sequences and hash mismatches. Reading/writing an OS clipboard
  remains host work; capability stays false.
- **Frame bounds (v0.3.1):** dimensions >16384 or frames >256 MiB are
  refused in all four languages instead of forcing giant allocations.
- **Hardware encode: not claimed** (`hardwareEncode: false`) until a
  native encoder is proven on a real machine.
- **Capture is UNVERIFIED** in the first consumer until a real Windows
  session shows the screen (NexusRMM phase 58). This module's pipeline
  math is unit-tested in TS/Go/Rust/C; that is not a screen proof.
- Not full production. Agents unsigned/un-notarized in consuming apps;
  own CA is internal trust only.
- **Handshake (v0.3.2):** `media.audio`, `media.clipboard` and
  `media.hardware_encode` are known-but-not-implemented capabilities —
  a host requiring any of them fails negotiation with
  `capability_not_implemented` in TS/Go/Rust/C. Implemented media
  capabilities are `media.video`, `media.adaptive_bitrate`,
  `media.frame_pacing`, `media.turn_credentials` and
  `media.signaling_validation` (`docs/PIN-MANIFEST.md`). Since v0.3.3
  a host may ask for audio/clipboard as optional capabilities: the
  handshake stays ok and reports them unavailable with
  `capability_not_implemented` — still not implemented, still never
  claimed.

## Nova SFU replaces WebRTC/LiveKit (v0.4.0)

See `docs/NOVA-SFU-MIGRATION.md`: own SFU/signaling/relay/packet/data
channel in `src/sfu.ts`, no RTCPeerConnection/SDP/ICE/LiveKit in Nova
apps, honest WebCodecs browser limits via `probeBrowserMedia()`.
