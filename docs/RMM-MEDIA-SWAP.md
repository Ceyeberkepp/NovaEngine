# NexusRMM media swap — in-tree copy → pinned Nova Engine Go module

For the NexusRMM worker. NexusRMM remote is the first media consumer
(Gustavo 2026-12-29). The engine media module was extracted from RMM's
in-tree `agent/internal/mediaengine` (phase 58), so this is a swap of
identical semantics, not a redesign. Host design, consent, audit, capture,
transport, and input injection stay RMM's. **Nexus Workspace/NovaNexus is
not touched** — its media blocks are the patterns reused, nothing more.

## Pin (v0.3.15 — first re-pin; see `docs/PIN-MANIFEST.md`)

Go module path: `github.com/Ceyeberkepp/NovaEngine/native/go`
(`native/go/go.mod`). Two honest pinning routes, pick one in the RMM PR:

1. **Vendored copy (current distribution model):** copy `native/go/*.go`
   (not `*_test.go`) at the exact v0.3.15 merge commit into the RMM tree
   under its vendor/adapter path, record `nova-engine 0.3.15 <commit>`
   beside it and verify sources against `docs/PIN-MANIFEST.md` checksums.
   Installers never fetch the engine at install time.
2. **Go module require:** `require github.com/Ceyeberkepp/NovaEngine/native/go …`
   A module in a repo subdirectory needs a **subdirectory tag**
   (`native/go/v0.3.15`) for a semver require; a plain repo tag `v0.3.15`
   does not version the submodule. Until that tag exists, a require must
   use the commit pseudo-version. Do not write `v0.3.15` in `go.mod` and
   assume it resolves — verify with `go mod download` in the RMM PR.

TypeScript hosts pin `"@cyverax/nova-engine": "0.3.15"` exactly through
their one adapter module (`docs/INTEGRATION.md`); Rust hosts pin the
crate by git rev / path at the same commit. One engine version per app,
upgraded deliberately, adapter-only diffs.

## Interface mapping (in-tree → engine `native/go/media.go`)

| Concern | Engine symbol | Notes |
|---|---|---|
| Geometry | `ScaledGeometry(w, h, maxWidth) Geometry` | Even dims, never upscale; v0.3.1 refuses dims > `MaxFrameDimension` (16384) |
| Frame scale | `ScaleBGRA(src, srcW, srcH, dst) ([]byte, error)` | Box downscale; same-size returns input as-is; bad/oversize frames error, never encode |
| Adaptive bitrate | `NewBitrateController(start, min, max)`, `OnLossFraction(loss, now)`, `Target()`, `MaterialChange(cur)` | AIMD 300–8000 kbps default bounds, cooldown-damped; restart encoder only on material change (>20%) |
| Loss math | `LossFractionFromStats(prev, cur RtpStatsSample) (float64, bool)` | Measured RTCStats/RTCP counters only; `ok=false` on empty interval / counter reset — do not adapt on invented numbers |
| Pacing | `NewFramePacer(maxFps)`, `ShouldAccept(now)` | Too-fast frames dropped+counted, never queued |
| Latest frame | `LatestFrameSlot[T]`, `Put`/`Take`, `Overwritten` | Capacity exactly 1; stale frame overwritten+counted |
| Encoder seam | `EncoderBackend` (`Name()`, `Hardware()`), `SoftwareX264Backend` | libx264 via bundled ffmpeg is a **third-party codec, named as such**; `Hardware()` false until a native OS encoder is proven on a real machine |
| Capabilities | `ReportMediaCapabilities(backend) MediaCapabilities` | `audio:false/audio_not_implemented`, `clipboard:false/clipboard_not_implemented`, `hardwareEncode:false` — surface verbatim in console/hello, never upgrade a claim locally |
| TURN | `TurnCredential`, `IsTurnCredentialUsable(c, nowMs)` | Ephemeral, session-scoped; issued only after consent, revoked by host on every terminal transition |
| Signaling | `SignalingMessage`, `ValidateSignalingMessage(m, maxPayloadBytes)` | Opaque relay shape; relay never interprets SDP/ICE beyond this |
| Audio seam | `AudioChannelRequest`, `ValidateAudioChannelRequest(r)` | v0.3.1: validate + consent-gate now (Opus shape fixed); **not implemented** — a valid request still gets `audio_not_implemented` |
| Clipboard seam | `ClipboardSyncRequest`, `ValidateClipboardSyncRequest(r)` | v0.3.1: text/plain only, ≤ `MaxClipboardBytes` (256 KiB), explicit consent; **not implemented**; file transfer stays its own signed host feature |

At startup the agent verifies the exact pin (`VerifyExactPin("0.3.15")`,
v0.3.15 — stale or newer-but-unpinned refuses `pin_mismatch`) and then
negotiates the handshake
(`NegotiateHandshake`, `MinVersion: "0.3.15"`, requiring e.g.
`media.video`, `media.adaptive_bitrate`, `media.frame_pacing`,
`media.turn_credentials`, `media.signaling_validation`, and asking
optionally — v0.3.3 `OptionalCapabilities` — for `media.audio` and
`media.clipboard`) and logs `Hello()` verbatim; any non-`ok` reason
refuses the media path rather than degrading silently. The optional
audio/clipboard come back in `UnavailableOptionalCapabilities` with
`capability_not_implemented` — surface that in the console/hello
exactly as `audio:false` / `clipboard:false`; requiring them still
fails the handshake by design.

Before the swap, hash the six vendored `native/go/*.go` non-test
files (SHA-256 hex, keyed by their repo-relative paths) and call the
engine's own `VerifyVendoredSources` (Go, v0.3.5) with that map and
the six paths as the subset — it validates `pin-manifest.json`
fail-closed first, then refuses any missing/malformed/mismatched/
extra file (`verified` must read 6). The `nexusrmm-media` entry (order 1,
status `not-repinned` until this swap lands with its commit recorded)
is this consumer's contract. Audio/clipboard stay optional-only there.

Delete the in-tree copy only after the RMM test suite passes against the
pinned module with the same capability strings. Keep RMM's own tests for
capture/transport/consent — the engine does not cover them.

## Honest limits carried into RMM

- **Capture UNVERIFIED** until a real Windows session shows the screen;
  engine unit tests are pipeline math, not a screen proof.
- Audio, clipboard, hardware encode: not implemented / not claimed.
- Agents unsigned/un-notarized; own CA is internal trust only.
- Not full production.
