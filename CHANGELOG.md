# Changelog

## 0.5.1 — 2027-01-01
SFU NACK layer fix: `NovaSfuRoom.nack(track, sequences, layer?)` now
filters retransmits to one simulcast layer (deduped sequences, sorted
by layer/fragment, invalid layer fail-closed); omitting `layer` keeps
legacy all-layers behavior. New `nackForSubscriber()` derives the
layer from the subscription (same selectLayer rule as forward();
unknown subscription returns nothing, never all layers). `unpublish()`
purges the retransmit cache. Found 2027-01-01: one sequence NACK
returned all 3 layers (18 packets) to every subscriber; now 2/5/11
per layer. Native Go/Rust/C have no SFU/NACK mirror — TS only, their
version constants bump in lockstep. Version 0.5.1 lockstep everywhere
pinned; checksums/manifest/docs table recomputed. Apps not re-pinned
to 0.5.1 yet. No CI per Gustavo. Not full production.

## 0.5.0 — 2027-01-01
Agentic AI core in Nova Engine (Gustavo 2027-01-01): every app gets
the same agent stack — Horizon agent and Horus Oracle are consumers,
not separate AI stacks. Basic AI is the default (deterministic,
in-process, extractive — says it found nothing rather than inventing);
hosts with 16–32 GB RAM earn advanced local inference (7–8B class),
32 GB+ / GPU VRAM earns bigger models, with GPU/RAM auto-detected and
unknown VRAM never upgrading a tier. The model catalog is
multi-family — Qwen, Llama, Mistral, Gemma, Phi, DeepSeek-distill —
tiered by RAM/GPU, and every entry carries per-model license terms:
commercial use, gated download, and attribution are checked
fail-closed (`checkModelLicense`); conditional (Llama/Gemma),
gated, and non-commercial (CC-BY-NC) weights are never bundled
(`canBundleModel`), and install verification requires a pinned
SHA-256 (`verifyPinnedChecksum`; pins are unpinned until verified
against each official GGUF — no invented hashes). Dynamic allocation
keeps the host app's reserve and shrinks context/KV/threads/GPU
layers under pressure; context/queue spill to disk
(`DiskSpillStore`/`DiskQueue`) so a tight host degrades to slower,
not dead. Agent core: per-app tool registry, severity 1–6
autonomous / 7+ human approval, destructive always gated, tenant
isolation, hash-chained redacted audit, prompt-injection fencing
(logs are data, never instructions). Automation: n8n-like workflow
JSON with validation, branching, dry-run, gated action nodes, and
natural-language drafting that only ever produces a validated draft.
Capabilities `ai.agentic_core`, `ai.automation`,
`ai.hardware_tiering`, `ai.disk_spill` implemented in the handshake
(TS/Go/Rust/C strings); `ai.bundled_model` and
`ai.speculative_decoding` honestly not implemented — no weights or
inference binary ship, advanced inference needs a host-installed
GGUF + llama.cpp sidecar and was not run against a real model/GPU
here (this host: ~7.8 GB RAM, no GPU, basic tier verified live).
Version bumped in lockstep everywhere it is pinned;
`sourceChecksums` (now including the four new AI modules) and the
docs checksum table recomputed. Nexus Workspace/NovaNexus remains
excluded/untouched. Apps are not re-pinned to 0.5.0 yet; a host still
on an older exact pin refuses this copy at startup, by design. Not
full production.

## 0.4.0 — 2027-01-01
Nova SFU replaces WebRTC/LiveKit (Gustavo: "media engine to replace
WebRTC and LiveKit"). New `src/sfu.ts`: own packet format +
fragmentation/reassembly, `NovaSfuRoom` (rooms/participants/publish/
subscribe, simulcast layer selection per subscriber bandwidth, NACK
retransmit cache, keyframe requests, reliable/unreliable data channel,
stats), Nova signaling validation (join/publish/subscribe/mute/
keyframe/nack/feedback/data/leave/ping — no SDP/ICE), codec
negotiation (AV1/VP9/H.264/VP8/Opus, no-common-codec refused),
`NovaRelay` allocation/permit/channel/quota/expiry core plus Node UDP
relay server (`@cyverax/nova-engine/relay-server`) as the TURN
replacement, and `probeBrowserMedia`/`reportSfuCapabilities` honest
browser limits (capture still getUserMedia/getDisplayMedia; encoded
publish/subscribe needs WebCodecs — Chrome/Edge yes, Safari partial,
Firefox incomplete; WebSocket fallback is TCP head-of-line blocking).
Capabilities `media.sfu`, `media.nova_signaling`, `media.nova_relay`,
`media.data_channel` added to handshake in TS/Go/Rust/C + conformance
vectors. Migration guide `docs/NOVA-SFU-MIGRATION.md`. Audio capture/
Opus encode and OS clipboard remain host work, capabilities stay
false; Nexus Workspace/NovaNexus excluded/untouched; apps re-pin and
migrate per the guide (NexusRMM remote first). Not full production:
real-browser/network/machine proof still required.

## 0.3.16 — 2027-01-01
TURN-credential validation parity. `isTurnCredentialUsable` existed
in TS/Go only; Rust (`is_turn_credential_usable` + `TurnCredential`)
and C (`nova_turn_credential_usable`) now implement the same
shape/expiry rules — non-empty username/credential, at least one
URL and every URL `turn:`/`turns:`/`stun:`/`stuns:`, expiry
strictly after now — asserted from shared `turnCredentials`
conformance vectors in TS/Go and matching cases in the Rust/C
suites. Validation only: no TURN server, OS clipboard, capture, or
Opus is implemented, and capability reporting stays
audio/clipboard false. Version bumped in lockstep everywhere it is
pinned; `sourceChecksums` and the docs checksum table recomputed.
Nexus Workspace/NovaNexus remains excluded/untouched. Apps are not
re-pinned to 0.3.16 yet (NexusRMM media first in the established
order); a host still on an older exact pin refuses this copy at
startup, by design. Not full production.

## 0.3.15 — 2027-01-01
Docs/manifest checksum parity. The human-readable checksum table in
`docs/PIN-MANIFEST.md` had drifted from `sourceChecksums` in
`pin-manifest.json` on 13 files at v0.3.14 (the manifest values were
the correct tree hashes; the docs table was stale). The table is
fixed, all `sourceChecksums` are recomputed for the v0.3.15 tree, and
a functional test (`test/pin-manifest.test.mjs`) now asserts the docs
table equals the manifest exactly — same paths, same hashes, no
duplicate rows — so a future bump cannot update one and forget the
other. Version bumped in lockstep everywhere it is pinned
(package/lock, pin-manifest pins + handshake minimums, TS/Go/Rust/C
version constants, Cargo, conformance vectors, docs, tests);
historical "since v0.3.14" attributions kept as history. Additive,
API-stable, no behavior change. Nexus Workspace/NovaNexus remains
excluded/untouched. Apps re-pin to 0.3.15 in the established order
(NexusRMM media first); a host still on an older exact pin refuses
this copy at startup, by design.

- Honest limits unchanged: OS clipboard read/write,
  microphone/loopback capture and Opus encode are host/platform
  pieces, still NOT implemented — capability reporting stays
  audio/clipboard false and the handshake keeps
  `media.audio`/`media.clipboard` in notImplemented. Capture
  UNVERIFIED on a real machine, hardware-encode not implemented,
  native not bound into Node hosts, apps not re-pinned, not full
  production. No tag/release object yet (Go submodule needs a
  `native/go/v0.3.15` subdirectory tag for a semver require) — pin
  by exact version + merge commit.

## 0.3.14 — 2026-12-31
Safe-redirect hardening + Go/Rust/C parity. TS `safeRedirectPath`
(`src/network.ts`) was TS-only and let a browser-reinterpreted
open redirect through: whitespace/control anywhere (browsers strip
tab/newline, so `/\t/evil.example` becomes `//evil.example`) and an
encoded slash/backslash as the first segment (`/%2fevil.example`,
`/%5cevil.example`) are now refused, and an unsafe fallback is
itself refused (`/` used instead). New `isSafeRedirectPath` export;
Go `SafeRedirectPath`/`IsSafeRedirectPath`, Rust
`safe_redirect_path`/`is_safe_redirect_path`, C
`nova_safe_redirect_path`/`nova_is_safe_redirect_path` (NULL-safe,
nothing written on too-small buffer). Shared `safeRedirect`
conformance vectors asserted in all four suites. Additive,
API-stable. Nexus Workspace/NovaNexus remains excluded/untouched.
Apps re-pin to 0.3.14 in the established order (NexusRMM media
first); a host still on an older exact pin refuses this copy at
startup, by design. `package-lock.json` version corrected from
stale 0.3.12 to the lockstep version.

- Honest limits unchanged: OS clipboard read/write,
  microphone/loopback capture and Opus encode are host/platform
  pieces, still NOT implemented — capability reporting stays
  audio/clipboard false and the handshake keeps
  `media.audio`/`media.clipboard` in notImplemented. Capture
  UNVERIFIED on a real machine, hardware-encode not implemented,
  native not bound into Node hosts, apps not re-pinned, not full
  production. No tag/release object yet (Go submodule needs a
  `native/go/v0.3.14` subdirectory tag for a semver require) — pin
  by exact version + merge commit.

## 0.3.13 — 2026-12-31
Go/Rust/C parity for the signed-update version + staged-rollout gates
(TS `compareVersions`/`inRollout` in `src/updates.ts` were TS-only, so a
Go/Rust/C host could not agree with the console on whether an install is
inside a rollout). Additive, API-stable. Nexus Workspace/NovaNexus
remains excluded/untouched. Apps re-pin to 0.3.13 in the established
order (NexusRMM media first); a host still on an older exact pin
refuses this copy at startup, by design.

- Go `CompareVersions`/`RolloutBucket`/`InRollout` (`native/go/nova.go`),
  Rust `compare_versions`/`rollout_bucket`/`in_rollout`
  (`native/rust/src/lib.rs`), C `nova_compare_versions`/
  `nova_rollout_bucket`/`nova_in_rollout` (`native/c/nova_kernel.{c,h}`,
  NULL refuses and writes nothing). Bucket is identical everywhere:
  SHA-256("app:version:installId") first 4 bytes BE mod 100; percent
  >=100 always in, <=0 always out. Shared `updateRollout` conformance
  vectors asserted in all four suites, incl. bucket-boundary cases.
- Honest limits unchanged: this is gate math only. Manifest Ed25519
  signature verification and download/apply/restart stay host/TS. OS
  clipboard read/write, microphone/loopback capture and Opus encode
  are host/platform pieces, still NOT implemented — capability
  reporting stays audio/clipboard false and the handshake keeps
  `media.audio`/`media.clipboard` in notImplemented. Capture
  UNVERIFIED on a real machine, hardware-encode not implemented,
  native not bound into Node hosts, apps not re-pinned, not full
  production. No tag/release object yet (Go submodule needs a
  `native/go/v0.3.13` subdirectory tag for a semver require) — pin
  by exact version + merge commit.

## 0.3.12 — 2026-12-31
C parity for SHA-256 + the audit-chain entry hash — the last
conformance step the C kernel lacked (auditChain was asserted in
TS/Go/Rust only). Additive, API-stable. Nexus Workspace/NovaNexus
remains excluded/untouched. Apps re-pin to 0.3.12 in the established
order (NexusRMM media first); a host still on an older exact pin
refuses this copy at startup, by design.

- C `nova_sha256_hex` + `nova_audit_entry_hash` +
  `NOVA_AUDIT_GENESIS_HASH` (`native/c/nova_kernel.{c,h}`):
  allocation-free FIPS 180-4 SHA-256 (streaming ctx internally, so
  audit fields of any length hash without a joined buffer), entry
  hash identical to TS `auditEntryHash` / Go `AuditEntryHash` /
  Rust `audit_entry_hash` (`prevHash|seq|tsMs|actor|action|details`).
  NULL inputs refuse (0, nothing written); details must arrive
  already secret-redacted, same contract as the TS chain. The
  shared auditChain conformance vector is now asserted in all four
  suites, plus SHA-256 known answers (empty / "abc" / 56-byte
  padding edge) and tamper/NULL cases in the C kernel tests.
- Honest limits unchanged: this is hash math only. OS clipboard
  read/write, microphone/loopback capture and Opus encode are
  host/platform pieces, still NOT implemented — capability
  reporting stays audio/clipboard false and the handshake keeps
  `media.audio`/`media.clipboard` in notImplemented. Capture
  UNVERIFIED on a real machine, hardware-encode not implemented,
  native not bound into Node hosts, apps not re-pinned, not full
  production. No tag/release object yet (Go submodule needs a
  `native/go/v0.3.12` subdirectory tag for a semver require) — pin
  by exact version + merge commit.

## 0.3.11 — 2026-12-31
C parity for the RTCStats/RTCP loss-fraction math — the last media
step the C kernel lacked (TS/Go/Rust already had it). Additive,
API-stable. Nexus Workspace/NovaNexus remains excluded/untouched.
Apps re-pin to 0.3.11 in the established order (NexusRMM media
first); a host still on an older exact pin refuses this copy at
startup, by design.

- C `nova_loss_fraction_from_stats` (`native/c/nova_kernel.{c,h}`):
  interval loss from cumulative received/lost counters, identical
  semantics to TS `lossFractionFromStats` / Go
  `LossFractionFromStats` / Rust `loss_fraction_from_stats` —
  measured counters only; empty interval, counter reset, negative
  counter or NULL out-pointer refuse (0, nothing written) instead of
  inventing a number. The shared `lossFraction` conformance vectors
  are now asserted in all four suites (C previously skipped them);
  auditChain remains TS/Go/Rust only (no C SHA-256).
- Also fixes C clipboard/audio section comments that said v0.3.11 /
  Rust v0.3.10 — that core landed C v0.3.10, Rust v0.3.9.
- Honest limits unchanged: this is loss math only. OS clipboard
  read/write, microphone/loopback capture and Opus encode are
  host/platform pieces, still NOT implemented — capability
  reporting stays audio/clipboard false and the handshake keeps
  `media.audio`/`media.clipboard` in notImplemented. Capture
  UNVERIFIED on a real machine, hardware-encode not implemented,
  native not bound into Node hosts, apps not re-pinned, not full
  production. No tag/release object yet (Go submodule needs a
  `native/go/v0.3.11` subdirectory tag for a semver require) — pin
  by exact version + merge commit.

## 0.3.10 — 2026-12-31
C parity for the clipboard sync core + audio PCM pipeline — the last
language without it (TS/Go v0.3.8, Rust v0.3.9). Additive, API-stable.
Nexus Workspace/NovaNexus remains excluded/untouched. Apps re-pin to
0.3.10 in the established order (NexusRMM media first); a host still on
an older exact pin refuses this copy at startup, by design.

- C `native/c/nova_kernel.{c,h}`: `nova_clipboard_text_hash` (FNV-1a,
  identical to TS/Go/Rust), caller-owned `nova_clipboard_sync`
  (consent/direction/size gated, unchanged/echo/stale/hash-tamper
  refused, same reason strings), `nova_expected_pcm_bytes`,
  `nova_audio_packetizer` (exact PCM16 frame validation, sequencing,
  RMS dBFS/peak/silence, `encoded: 0`), and
  `nova_audio_jitter_buffer` over caller-owned sequence storage
  (bounded in-order, duplicate/late/overflow counted, explicit
  skip-gap). No allocation; session-id/format strings stay
  caller-checked, like the existing C seam validation.
- Honest limits unchanged: OS clipboard read/write, microphone/
  loopback capture and Opus encode are host/platform pieces, still
  NOT implemented — capability reporting stays audio/clipboard false
  and the handshake keeps `media.audio`/`media.clipboard` in
  notImplemented. Capture UNVERIFIED on a real machine,
  hardware-encode not implemented, native not bound into Node hosts,
  apps not re-pinned, not full production. No tag/release object yet
  (Go submodule needs a `native/go/v0.3.10` subdirectory tag for a
  semver require) — pin by exact version + merge commit.

## 0.3.9 — 2026-12-31
Rust parity for the clipboard sync core + audio PCM pipeline.
Additive, API-stable. Nexus Workspace/NovaNexus remains
excluded/untouched. Apps re-pin to 0.3.9 in the established order
(NexusRMM media first); a host still on an older exact pin refuses
this copy at startup, by design.

- Rust `native/rust/src/media.rs`: `ClipboardSync`
  (consent/direction/size gated, unchanged/echo/stale/hash-tamper
  refused, FNV-1a `clipboard_text_hash` identical to TS/Go),
  `AudioPacketizer` + `expected_pcm_bytes` (exact PCM16 frame
  validation, sequencing, RMS dBFS/peak/silence, `encoded: false`),
  `AudioJitterBuffer` (bounded in-order, duplicate/late/overflow
  counted, explicit `skip_gap`). Same reason strings as TS/Go.
- Honest limits unchanged: OS clipboard read/write, microphone/
  loopback capture and Opus encode are host/platform pieces, still
  NOT implemented — `reportMediaCapabilities` /
  `report_media_capabilities` stay audio/clipboard false and the
  handshake keeps `media.audio`/`media.clipboard` in notImplemented.
  C does not carry this core yet (TS/Go/Rust). Capture UNVERIFIED on
  a real machine, hardware-encode not implemented, native not bound
  into Node hosts, apps not re-pinned, not full production. No
  tag/release object yet (Go submodule needs a `native/go/v0.3.9`
  subdirectory tag for a semver require) — pin by exact version +
  merge commit.

## 0.3.8 — 2026-12-30
Clipboard sync core + audio PCM pipeline — the shared engine logic
behind the audio/clipboard seams, in TS and Go. Additive, API-stable.
Nexus Workspace/NovaNexus remains excluded/untouched. Apps re-pin to
0.3.8 in the established order (NexusRMM media first); a host still on
an older exact pin refuses this copy at startup, by design.

- `createClipboardSync` / Go `NewClipboardSync`: consent, direction
  (host_to_client / client_to_host / bidirectional) and byte-size
  gated text sync for one session. Unchanged offers are suppressed
  (`clipboard_unchanged`), echoes of our own text refused
  (`clipboard_echo`), replayed/stale sequences refused
  (`clipboard_stale`), hash/byte-length tampering refused. Hash is
  FNV-1a (`clipboardTextHash` / `ClipboardTextHash`), echo suppression
  only, identical in TS/Go.
- `createAudioPacketizer` / Go `NewAudioPacketizer` +
  `expectedPcmBytes` / `ExpectedPCMBytes`: exact PCM16 frame-size
  validation (10/20/40/60 ms at the negotiated rate/channels),
  sequencing, RMS dBFS / peak / silence metering. Packets carry
  `encoded: false` — raw PCM, not Opus.
- `AudioJitterBuffer` (TS/Go): bounded in-order playback buffer;
  duplicate/late/overflow drops counted, `skipGap` is the host's
  explicit decision to abandon a missing packet.
- Honest limits unchanged: OS clipboard read/write, microphone/
  loopback capture and Opus encode are host/platform pieces, still
  NOT implemented — `reportMediaCapabilities` stays audio/clipboard
  false and the handshake keeps `media.audio`/`media.clipboard` in
  notImplemented. Rust/C do not carry this core yet (TS/Go only, like
  the pin-manifest tooling). Capture UNVERIFIED on a real machine,
  hardware-encode not implemented, native not bound into Node hosts,
  not full production. No tag/release object yet (Go submodule needs
  a `native/go/v0.3.8` subdirectory tag for a semver require) — pin
  by exact version + merge commit.

## 0.3.7 — 2026-12-30
Exact-pin verification — the runtime proof the loaded copy is the
pinned version, in all four languages. Additive, API-stable. Nexus
Workspace/NovaNexus remains excluded/untouched. Apps are still
**not re-pinned** — NexusRMM media swap remains FIRST
(`docs/RMM-MEDIA-SWAP.md`), now against 0.3.7.

- `verifyExactPin` (TS `src/handshake.ts`, exported) /
  `VerifyExactPin` (Go `native/go/handshake.go`) /
  `verify_exact_pin` (Rust `native/rust/src/handshake.rs`) /
  `nova_verify_exact_pin` (C `native/c/nova_kernel.{c,h}`): the
  handshake proves "at least the minimum", but hosts pin exact
  versions, so a newer-but-unpinned copy now refuses at startup just
  like a stale one. Canonical version that is not this engine →
  `pin_mismatch`; range (`^0.3.7`), `v` prefix, partial version,
  whitespace, non-canonical form (`00.3.7`), empty/null →
  `invalid_pin_request`; exact canonical pin → `ok`. Result always
  carries the loaded `engineVersion` and the presented pin.
- Conformance: `exactPin` cases (12) asserted identically by the TS,
  Go, Rust and C suites — the first re-pin-tooling check with full
  four-language parity (Rust/C still do not parse the manifest).
  Fixture version stays 1. The `engine_too_old` handshake vector's
  minimum moved 0.3.7 → 0.3.8 so it stays newer than the engine.
- Tests: TS 65, Go vet+test (25), Rust 28 unit + 6 conformance, C
  kernel (incl. conformance) — all passing.
- Honest limits unchanged: capture UNVERIFIED on a real machine,
  audio/clipboard/hardware-encode not implemented, feeds/YARA/
  signature DBs host-loaded seams, native not bound into Node hosts,
  apps not re-pinned, not full production. No tag/release object yet
  (Go submodule needs a `native/go/v0.3.7` subdirectory tag for a
  semver require) — pin by exact version + merge commit.

## 0.3.6 — 2026-12-30
Host re-pin attestation report — the one structured proof a host
attaches to its re-pin PR. Additive, API-stable. Nexus
Workspace/NovaNexus remains excluded/untouched. Apps are still
**not re-pinned** — NexusRMM media swap remains FIRST
(`docs/RMM-MEDIA-SWAP.md`), now against 0.3.6.

- `buildRepinReport` (TS `src/pin-manifest.ts`, exported) +
  `BuildRepinReport` (Go `native/go/pin_manifest.go`): given the pin
  manifest, a consumer id, the host's hashed vendored files (and
  optional subset), and optionally the host pin commit, returns one
  fail-closed report proving the exact 0.3.6 pin, handshake minimum,
  required capabilities implemented, available vs unavailable optional
  capabilities (media.audio/media.clipboard unavailable, never
  granted), and vendored files checksum-verified. Status transition
  to `re-pinned` is reported only with a valid 40-hex pin commit;
  without one the report proves readiness and status stays. Unknown
  consumer refused (`unknown_consumer`), excluded consumer refused
  (`excluded_app_present`), invalid/mismatched pin commit refused
  (`invalid_status`). Rust/C do not parse the manifest (host re-pin
  tooling) — no parity claimed there.
- Conformance: `repinReport` cases (6) asserted identically by the TS
  and Go suites, incl. the RMM-shaped six-file Go subset with and
  without a pin commit; fixture version stays 1. The `engine_too_old`
  handshake vector's minimum moved 0.3.6 → 0.3.7 so it stays newer
  than the engine.
- Tests: TS 64, Go vet+test, Rust 28 unit + 5 conformance, C kernel
  (incl. conformance) — all passing.
- Honest limits unchanged: capture UNVERIFIED on a real machine,
  audio/clipboard/hardware-encode not implemented, feeds/YARA/
  signature DBs host-loaded seams, native not bound into Node hosts,
  apps not re-pinned, not full production. No tag/release object yet
  (Go submodule needs a `native/go/v0.3.6` subdirectory tag for a
  semver require) — pin by exact version + merge commit.

## 0.3.5 — 2026-12-30
Vendored-source checksum verification — the re-pin step that was still
manual. Additive, API-stable: no v0.3.4 interface changed. Nexus
Workspace/NovaNexus remains excluded/untouched. Apps are still
**not re-pinned** — NexusRMM media swap remains FIRST
(`docs/RMM-MEDIA-SWAP.md`), now against 0.3.5.

- `verifyVendoredSources` (TS `src/pin-manifest.ts`, exported) +
  `VerifyVendoredSources` (Go `native/go/pin_manifest.go`, for the
  Go-first RMM swap): the host hashes the files it vendored (SHA-256
  hex keyed by repo-relative path); the engine validates the pin
  manifest fail-closed first (refusal reason propagated), then
  compares against `sourceChecksums`. Omitted paths = all 38 checksum
  files; an explicit subset verifies exactly that subset (NexusRMM
  media vendors only the six `native/go/*.go` non-test files, so it
  passes those six and must read `verified: 6`). Empty/oversized
  subset or presented set refused (`invalid_vendored_sources`, bound
  64 presented entries), duplicate subset path refused
  (`duplicate_checksum_path`), unknown requested or unrequested-extra
  actual entry refused (`unknown_checksum_path` — an extra is never
  silently trusted), then canonical-path-order `missing_checksum` /
  `invalid_checksum` / `checksum_mismatch`, with `verified` counting
  files proven before any refusal. Rust/C do not parse the manifest
  (host re-pin tooling) — no parity claimed there.
- Conformance: `vendoredSources` cases (11) asserted identically by
  the TS and Go suites, incl. the RMM-shaped six-file Go subset;
  fixture version stays 1. The `engine_too_old` handshake vector's
  minimum moved 0.3.5 → 0.3.6 so it stays newer than the engine.
- Also fixed: PIN-MANIFEST optional-capabilities heading typo
  (`v0.3.4@@` → v0.3.3, the release that added them).
- Tests: TS 63, Go vet+test, Rust 28 unit + 5 conformance, C kernel
  (incl. conformance) — all passing.
- Honest limits unchanged: capture UNVERIFIED on a real machine,
  audio/clipboard/hardware-encode not implemented, feeds/YARA/
  signature DBs host-loaded seams, native not bound into Node hosts,
  apps not re-pinned, not full production. No tag/release object yet
  (connector has no tag tool; Go submodule needs a `native/go/v0.3.5`
  subdirectory tag for a semver require) — pin by exact version +
  merge commit.

## 0.3.4 — 2026-12-29
Machine-readable app re-pin manifest — the re-pin contract as data.
Additive, API-stable: no v0.3.3 interface changed. Nexus
Workspace/NovaNexus remains excluded/untouched. Apps are still
**not re-pinned** — NexusRMM media swap remains FIRST
(`docs/RMM-MEDIA-SWAP.md`), now against 0.3.4.

- `pin-manifest.json` (schemaVersion 1, repo root, shipped in the
  package `files`): engineVersion 0.3.4, excluded
  [Nexus Workspace, NovaNexus], notImplementedCapabilities verbatim
  from the handshake, `apps[]` in PIN-MANIFEST re-pin order
  (nexusrmm-media Go first, then Eyeofhorus, nexusrmm-ts, Nexus CRM,
  NovaMDM `not-bound`, HorusSupport, NovaCloud, Nova Horizon,
  LightNas, ReForge) each with exact pin + handshakeMinVersion 0.3.4,
  required/optional capabilities (media.audio/media.clipboard
  **optional-only, never required**; feed/YARA/signature-DB seams
  optional for Eyeofhorus), honest status (`not-repinned` /
  `not-bound` — nothing claims a re-pin that has not landed), and
  `sourceChecksums`: SHA-256 for the 38 source files (same set as the
  PIN-MANIFEST table; the manifest and that doc exclude themselves).
- Validator `validatePinManifest` (TS `src/pin-manifest.ts`, exported)
  + `ValidatePinManifest` (Go `native/go/pin_manifest.go`, for the
  Go-first RMM swap): pure, fail-closed, bounded (apps ≤32,
  capabilities ≤64, strings ≤128). Refuses wrong schema/engine
  version, excluded-list or not-implemented mismatch, excluded app
  present, duplicate consumer, broken re-pin order, non-exact/range
  pin, handshake-version mismatch, required not-implemented
  (`required_capability_not_implemented` — audio/clipboard included)
  or unknown capability, optional overlapping required or unknown,
  duplicate capability, `re-pinned` status without the host
  `pinCommit` proving it, and missing/unknown/invalid checksum
  entries. Rust/C do not parse the manifest (host re-pin tooling,
  neither ships a JSON parser) — no parity claimed there.
- Conformance: `pinManifest` mutation cases (13) asserted identically
  by the TS and Go suites against the shipped manifest; TS suite also
  asserts every shipped checksum value matches this tree. Fixture
  version stays 1.
- Tests: TS 61, Go vet+test, Rust 28 unit + 5 conformance, C kernel
  (incl. conformance) — all passing.
- Docs: PIN-MANIFEST / RMM swap / INTEGRATION / UNIFIED / README /
  MEDIA / SECURITY / ARCHITECTURE updated to 0.3.4, checksums
  regenerated.
- Honest limits unchanged: capture UNVERIFIED on a real machine,
  audio/clipboard/hardware-encode not implemented, feeds/YARA/
  signature DBs host-loaded seams, native not bound into Node hosts,
  not full production. No tag/release object yet (connector has no
  tag tool; Go submodule needs a `native/go/v0.3.4` subdirectory tag
  for a semver require) — pin by exact version + merge commit.

## 0.3.3 — 2026-12-29
Optional capabilities in the handshake — the re-pin slice. Additive,
API-stable: no v0.3.2 interface changed (C gains
`nova_negotiate_handshake_ex`; the v0.3.2 function is unchanged).
Nexus Workspace/NovaNexus remains excluded/untouched. Apps are still
not re-pinned — NexusRMM media swap remains FIRST
(`docs/RMM-MEDIA-SWAP.md`), now against 0.3.3.

- Handshake `optionalCapabilities` (TS/Go/Rust/C): implemented names
  are granted (merged into the negotiated set, canonical order);
  known-but-not-implemented (`media.audio`, `media.clipboard`,
  `media.hardware_encode`, feed/YARA/signature-DB seams) and unknown
  names are reported in `unavailableOptionalCapabilities` with
  `capability_not_implemented` / `unknown_optional_capability`,
  first-request order, de-duplicated — never granted, never failing
  the handshake. Required capabilities keep failing closed exactly as
  v0.3.2. Required+optional combined bound 64
  (`too_many_required_capabilities`); a malformed optional list fails
  `unknown_optional_capability`. On failure the unavailable list is
  empty. C: caller buffer + total count, truncation counted, never
  silent.
- Why: a host re-pinning can require `media.video` and ask optionally
  for audio/clipboard, surfacing "unavailable" verbatim in its
  console/hello — the honest state — instead of either refusing to
  start or claiming channels that do not exist. Audio/clipboard
  request validation and `audio_not_implemented` /
  `clipboard_not_implemented` are unchanged.
- Conformance: optional-capability vectors added (incl. the
  RMM-shaped video-required + audio/clipboard-optional case);
  `unavailableOptional` is a flat capability/reason pair list so the
  C fixture reader asserts it identically. Fixture version stays 1.
- Docs: pin manifest / RMM swap / integration updated to 0.3.3 with
  regenerated source checksums.
- Tests: TS 57, Go vet+test, Rust 28 unit + 5 conformance, C kernel
  (incl. conformance) — all passing. Honest limits unchanged: capture
  UNVERIFIED on a real machine, audio/clipboard/hardware-encode not
  implemented, feeds/YARA/signature DBs host-loaded seams, native not
  bound into Node hosts, not full production. No tag/release object
  yet (connector has no tag tool; Go submodule needs a
  `native/go/v0.3.3` subdirectory tag for a semver require) — pin by
  exact version + merge commit.

## 0.3.2 — 2026-12-29
Handshake/conformance + pin manifest. Additive, API-stable — no v0.3.1
interface changed; Nexus Workspace/NovaNexus remains excluded/untouched
(its media blocks are the patterns reused).

- Version/capability handshake (TS `negotiateHandshake`/`engineHello`,
  Go `NegotiateHandshake`/`Hello`, Rust
  `negotiate_handshake`/`engine_hello`, C `nova_negotiate_handshake` +
  capability tables): a host adapter proves its pinned copy at startup.
  Fail-closed, identical reasons in all four languages:
  `invalid_version_request`, `version_major_mismatch`, `engine_too_old`,
  `too_many_required_capabilities` (bound 64),
  `unknown_required_capability`, `capability_not_implemented`.
  Negotiated sets are canonical-order, de-duplicated; the result always
  carries the exact engine version actually loaded.
- Honest seams in the negotiated set: `media.audio`, `media.clipboard`,
  `media.hardware_encode`, `security.threat_intel_feeds`,
  `security.yara` and `security.signature_databases` are
  known-but-not-implemented — requiring one refuses, never grants.
  Audio/clipboard request validation (v0.3.1) is unchanged and still
  returns `audio_not_implemented`/`clipboard_not_implemented`.
- Cross-language conformance: `conformance/vectors.json`
  (fixtureVersion 1) asserted identically by the TS, Go, Rust and C
  suites — handshake, geometry/scale, AIMD, loss math, lockout,
  audit-chain hash, scanner bounds/pattern, media seams. Stated kernel
  limits: the C kernel has no SHA-256/RTCStats step, so audit-chain and
  loss vectors are asserted in TS/Go/Rust and C asserts every step it
  implements.
- Docs: `docs/PIN-MANIFEST.md` — exact per-language pins (TS `0.3.2`,
  Go vendored copy at the merge commit or `native/go/v0.3.2`
  subdirectory tag, Rust git rev, C vendored kernel), SHA-256 source
  checksums, and the app re-pin order: NexusRMM media swap first
  (`docs/RMM-MEDIA-SWAP.md`), then Eyeofhorus, NexusRMM TS, Nexus CRM,
  NovaMDM (when directed), HorusSupport, NovaCloud/Nova Horizon,
  LightNas/ReForge. One app at a time, adapter-only diffs.
- Tests: TS 57, Go vet+test, Rust 28 unit + 5 conformance, C kernel
  (incl. conformance) — all passing. Honest limits unchanged: capture
  UNVERIFIED on a real machine, audio/clipboard/hardware-encode not
  implemented, feeds/YARA/signature DBs host-loaded seams, native not
  bound into Node hosts, not full production. No tag/release object
  yet (connector has no tag tool); apps re-pin to 0.3.2 deliberately.

## 0.3.1 — 2026-12-29
Media/security depth + pinning prep. Additive, API-stable — no v0.3.0
interface changed (Rust `scan` gains a checked sibling, see below);
Nexus Workspace/NovaNexus remains excluded/untouched.

- Media seam tightening (TS/Go/Rust/C): typed audio/clipboard request
  validation (`validateAudioChannelRequest`/`ValidateAudioChannelRequest`/
  `validate_audio_channel_request`/`nova_validate_audio_request`, clipboard
  equivalents). Explicit consent required, Opus audio shape fixed
  (8–48 kHz, 1–2 ch, 16–256 kbps), clipboard text/plain only ≤256 KiB.
  Channels are still NOT implemented: a valid request returns
  `audio_not_implemented`/`clipboard_not_implemented`, an invalid one is
  refused first. No fake success anywhere.
- Frame bounds (TS/Go/Rust/C): `MAX_FRAME_DIMENSION` 16384 /
  `MAX_FRAME_BYTES` 256 MiB. Oversize geometry is refused instead of
  forcing a giant allocation; TS rejects non-integer dimensions; C/Rust
  scale index math is overflow-safe (64-bit).
- Scanner hardening (TS/Go/Rust, C size guard): blank signature ids
  refused; duplicate rule — same hash/pattern+id idempotent (even when
  full), conflicting re-attribution refused; pattern bytes copied so
  caller mutation cannot change a loaded signature; scan-size bound
  `MAX_SCAN_BYTES` 64 MiB default — oversize data errors (TS throw, Go
  error, Rust `scan_checked` Err, C `nova_scan_size_ok`) and aggregates
  report every scanner errored with `clean:false` (TS adds `oversize`).
  Rust legacy infallible `scan` returns no hits on oversize and is
  documented not-clean; hosts use `scan_checked`.
- Docs: `docs/RMM-MEDIA-SWAP.md` (exact Go interface mapping for the
  NexusRMM in-tree → pinned-module swap, incl. the Go subdirectory-tag
  rule `native/go/v0.3.1` vs repo tag), pinning updated to 0.3.1.
- Bench: media/security sections added to `bench/bench.mjs`; same-host
  run recorded in `docs/BENCHMARKS.md` with caveats.
- Tests: TS 51, Go vet+test, Rust 28, C kernel — all passing.
  Honest limits unchanged: capture UNVERIFIED on a real machine,
  audio/clipboard/hardware-encode not implemented, feeds/YARA/signature
  DBs host-loaded seams, native not bound into Node hosts, not full
  production. No tag/release object yet (connector has no tag/release
  tool); apps re-pin to 0.3.1 deliberately, one at a time.

## 0.3.0 — 2026-12-29
Nova Engine does all (Gustavo 2026-12-29): media engine + security engine
modules join the unified core. Additive — no v0.2.2 interface changed;
pinning apps upgrade without adapter rewrites. Nexus Workspace/NovaNexus
remains excluded (own engine; its media blocks are the patterns reused).

- Media engine (`src/media.ts`, Go `native/go/media.go`, Rust
  `native/rust/src/media.rs`, C kernel steps): extracted/ported from the
  in-tree NexusRMM phase-58 module. BGRA frame pipeline scaling (even
  dimensions, never upscale), AIMD adaptive bitrate (300-8000 kbps,
  cooldown-damped, material-change signal), frame pacing + latest-frame
  slot (stale frames dropped/counted, never queued), RTCStats loss math,
  encoder-backend seam, honest capabilities (libx264 via bundled ffmpeg
  named as third-party codec, `hardwareEncode: false`,
  `audio_not_implemented`, `clipboard_not_implemented`), ephemeral TURN
  credential + signaling-message validation, audio/clipboard seams.
  NexusRMM remote consumes first, swapping its in-tree copy for the
  pinned Go module.
- Security engine (`src/security-engine.ts`, Go
  `native/go/security_engine.go`, Rust `native/rust/src/security_engine.rs`,
  C lockout/pattern steps): bounded fail-closed `LockoutGuard`
  (exponential backoff; eviction never resets failures), `AuditHashChain`
  (SHA-256 chain, redacted details, bounded retention with anchor),
  auth/session token separation + session idle/absolute expiry + opaque
  token hash/verify, `IocMatcher` (hash/domain/ip/url/email, normalized,
  subdomain-aware, bounded), `HashSignatureScanner` +
  `BytePatternScanner` (real; byte patterns are not YARA) with honest
  error aggregation, watermark HMAC, `createSecurityEngine` facade +
  real-vs-seam capability report. Threat-intel feeds, YARA engine, and
  signature databases are host-loaded seams; no invented indicators or
  signatures ship in the engine.
- Rust SHA-256 implemented in-crate (zero dependencies preserved,
  FIPS 180-4 test vectors); audit-chain canonical string identical
  across TS/Go/Rust.
- Docs: `docs/UNIFIED-ENGINE.md` (module map, consumption/pinning plan),
  `docs/MEDIA-ENGINE.md`, `docs/SECURITY-ENGINE.md`.
- Tests: TS 48, Go (vet+test), Rust 26, C kernel — all passing.
  Honest limits: capture UNVERIFIED until real-machine proof in the
  consuming app; audio/clipboard/hardware-encode not implemented/claimed;
  not full production.

## 0.2.2 — 2026-12-22
- Fix: BoundedPipeline `wait` backpressure parked an unbounded number of
  waiting submits (queue was bounded, waiters were not — memory exhaustion
  under a submit flood). New `maxWaiters` option (default = `capacity`,
  `0` = never wait, invalid values fail closed to 0); submits beyond it
  throw `QueueFullError` (now carries `maxWaiters`) and count as rejected.
  Stats gain `peakWaiting`. Total pending work is now always bounded:
  concurrency + capacity + maxWaiters. Hosts relying on unlimited waiting
  must set `maxWaiters` explicitly and handle `QueueFullError`.
- Fix: RateLimiter eviction could reset a client's quota — a fresh-key
  flood evicted depleted buckets, restoring victims to a full bucket.
  Now only a fully-refilled bucket may be evicted (recreating it gains an
  attacker nothing); if none is fully refilled, new keys are denied
  fail-closed instead. Existing keys are never denied by the bound.
  Applied to TypeScript, Rust, and Go limiters. Trade-off: under a
  sustained fresh-key flood, legitimate new keys are denied until some
  bucket fully refills — size `maxKeys` for the real key population.
- C kernel is stateless (caller owns the bucket table): documented the
  matching table policy in `nova_kernel.h` and added
  `nova_token_bucket_fully_refilled()` so C hosts can apply the same
  evict-only-fully-refilled / deny-new-keys rule.
- Hardening: non-finite pipeline `concurrency`/`capacity` and limiter
  `maxKeys` fall back to finite defaults instead of silently unbounding
  the queue/map (NaN comparisons are all false).

## 0.2.1 — 2026-12-22
- Fix: TypeScript RateLimiter is now strictly bounded at maxKeys (LRU eviction);
  a fresh-key flood could previously grow the bucket map past maxKeys when no
  bucket was idle. Matches Rust/Go native bound.
- Fix: BoundedPipeline wait policy uses FIFO slot reservations, so queued can
  never exceed configured capacity under submit floods/reentrancy; stats gain
  `waiting`.
- Hardening (TS/Rust/C/Go): invalid (non-finite/non-positive) cost or config
  denies and never mints tokens past capacity.

## 0.2.0 — 2026-12-21

Native engine: C/Rust/Go hot paths where they make a measured difference
(`docs/NATIVE.md`), semantics mirroring the TypeScript primitives.

- Rust crate `native/rust/` (zero dependencies): keyed `BaselineAnomaly`,
  strictly-bounded `RateLimiter`, TTL/LRU `NovaCache`, `redact_secrets`,
  `timing_safe_equal`, `SeverityRouter`, `DispositionLearner`, C ABI
  (`nova_engine_ffi.h`, staticlib/cdylib). Measured vs TS same-host:
  cache get 3.1x, redact 3.6x, rate limiter 1.5x, keyed anomaly ~1.0x.
- C kernel `native/c/`: EWMA step (~39.7M/s pre-resolved), token bucket
  (~253M/s pre-resolved), timing-safe compare, severity routing, redaction
  (2.23M/s, 3.3x TS).
- Go module `native/go/` (stdlib only, concurrent-safe): same interfaces;
  cache get 2.8x and redact 2.7x vs TS, keyed anomaly/rate slower than TS
  in the bench shape (documented honestly in `docs/NATIVE.md`).
- Fix: fresh `npm run build` failed in v0.1.0 — `@types/node` was missing
  from devDependencies. Added; `package-lock.json` now committed.
- License text: proprietary / not open source, public visibility grants no
  rights (superseded GPL framing removed).

Excluded by direction: Nexus Workspace / NovaNexus (own engine).

## 0.1.0 — 2026-12-21

Initial release. Real implementations + tests + benchmarks for:

- `BoundedPipeline` — bounded queue, concurrency, backpressure (reject/wait), stats/metrics
- `NovaCache` — TTL + LRU, single-flight loading, tag/prefix invalidation
- `NovaScheduler` — interval + 5-field cron, jitter, no-overlap, inspectable state
- Resilience — `withRetry` (backoff+jitter), `CircuitBreaker`, `withFallback` degradation
- Observability — `MetricsRegistry` (counters/gauges/histograms), `HealthRegistry`,
  redacting JSON logger, tracer hook
- Security — per-key `RateLimiter`, `validate` helpers, `timingSafeEqual`,
  `redactSecrets`, `SecretValue`
- Public network — `resolvePublicOrigin` (trust-proxy safe), `clientIp`,
  secure-cookie logic, safe redirects, websocket URLs, origin checks
- Signed updates — Ed25519 manifest verification, artifact hashes, staged rollout
- Licensing hooks — `DeviceCapGuard` (15-device unlicensed default), integrity verify
- Smart — `BaselineAnomaly` (EWMA/z-score), `DispositionLearner`, `SeverityRouter`
  (AI 1–6, human 7+)

Excluded by direction: Nexus Workspace / NovaNexus (own engine).
