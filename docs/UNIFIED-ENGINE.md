# Nova Engine — unified engine (v0.5.0)

Direction (Gustavo, 2026-12-29): *"nova engine should do all i told also
should be a media engine a security engine does all"* — plus earlier the
same day: the media engine is built from scratch reusing Nexus Workspace
media building blocks, must be part of Nova Engine, and NexusRMM remote
uses it first. Standing direction since 2026-12-21: one unified engine
for all his apps — faster, smoother, better, secure; every app works
outside his network; Rust/C/Go where they measurably make a difference.

**Explicitly excluded: Nexus Workspace / NovaNexus.** It has its own
engine. Its media blocks (Pion peer shape, own TURN + ephemeral creds,
signaling relay, data-channel control, RTCStats) are the proven patterns
the media module is built on — Workspace itself is not integrated,
reworked, or broken by this.

## The engine does all — module map

| Layer | Module(s) | Real today |
|---|---|---|
| Core | `pipeline`, `cache`, `scheduler`, `resilience` | Bounded pipeline/backpressure (bounded waiters), TTL+LRU cache/single-flight, interval+cron scheduler, retry/circuit-breaker/fallback |
| Observability | `metrics`, `health` | Metrics registry, health registry, redacting JSON logger, tracer hook |
| Smart | `smart` | EWMA anomaly, disposition learning, SeverityRouter (AI 1–6, Gustavo 7+) |
| Public network | `network` | Trust-proxy-safe public origin, client IP, secure cookies, safe redirects, ws/wss URLs |
| **Media** | `media` (new v0.3.0) | BGRA frame pipeline scaling, AIMD adaptive bitrate, frame pacing/latest-frame slot, RTCStats loss math, encoder seam, honest capabilities, TURN/signaling validation, audio/clipboard seams — `docs/MEDIA-ENGINE.md` |
| **Agentic AI** | `ai-hardware`, `ai-spill`, `agent`, `automation` (new v0.5.0) | Hardware tiering (basic default; advanced local LLM at ≥16 GB), multi-family model catalog with per-model license gate + pinned-checksum verification, dynamic allocation, disk spill/queue, per-app tool registry with severity/approval/tenant/injection gates, n8n-like automation — `docs/AGENTIC-AI.md` |
| **Security** | `security`, `security-engine` (new v0.3.0), `updates`, `licensing` | Rate limiting + lockout (bounded, fail-closed), secret redaction, audit hash chain, auth/session token separation, IOC matching, hash/byte-pattern scanning, Ed25519 signed updates, licensing/integrity/watermark hooks — `docs/SECURITY-ENGINE.md` |

Native parity (same semantics, measured hot paths): TypeScript core +
Go module (`native/go`) + Rust crate (`native/rust`, zero deps) + C
kernel (`native/c`, stateless steps, caller-owned tables). Media and
security primitives landed in all four in v0.3.0.

## Consumption model

- Every Nova app **except Nexus Workspace** pins an exact Nova Engine
  version and wires it through one thin `nova-adapter` module
  (`docs/INTEGRATION.md`). Host design, data model, and enforcement
  rules stay the host's; the engine never changes them.
- Apps pinning older versions move to v0.5.0 deliberately, one app at a
  time, adapter-only diffs, in the order in `docs/PIN-MANIFEST.md`
  (NexusRMM media swap first, then Eyeofhorus, NexusRMM TS, Nexus CRM,
  NovaMDM when directed, HorusSupport, NovaCloud/Nova Horizon,
  LightNas/ReForge). v0.3.2 added the version/capability handshake
  (fail-closed), shared conformance fixture and pin manifest; v0.3.3
  adds optional capabilities to that handshake (audio/clipboard asked
  optionally are reported unavailable, never granted); v0.3.4 adds the
  machine-readable `pin-manifest.json` + fail-closed validator
  (`validatePinManifest` TS / `ValidatePinManifest` Go) so the re-pin
  contract is data a host can check, not only prose; v0.3.5 adds
  vendored-source checksum verification (`verifyVendoredSources` TS /
  `VerifyVendoredSources` Go) so a host proves its copied files match
  the manifest before trusting them; v0.3.6 adds the re-pin attestation
  report (`buildRepinReport` / `BuildRepinReport`); v0.3.7 adds
  exact-pin verification (`verifyExactPin` / `VerifyExactPin` /
  `verify_exact_pin` / `nova_verify_exact_pin`) so a newer-but-unpinned
  copy refuses at startup just like a stale one. All additive
  (`CHANGELOG.md`).
  NovaMDM was declared not bound — it adopts when its owner directs,
  same adapter pattern; nothing here forces it.
- NexusRMM remote is the first media consumer: its in-tree
  `agent/internal/mediaengine` (phase 58) is the source this module was
  extracted from, so RMM swaps the in-tree copy for the pinned Go module
  (`native/go` media) with identical semantics/capability reporting.
  Exact mapping + pinning routes: `docs/RMM-MEDIA-SWAP.md` (note the Go
  subdirectory-tag rule: `native/go/v0.5.0`, a plain repo tag does not
  version the submodule).
- Distribution unchanged: engine ships **inside** each host's build
  (vendored tarball / git dependency); installers stay one-click and
  never fetch the engine at install time.

## Versioning

Semver, `0.x`: minor = new primitives, patch = fixes; breaking changes
bump minor and are called out in `CHANGELOG.md` with the adapter
migration. v0.3.0–v0.5.0 are additive — pinning apps upgrade without
adapter rewrites (v0.3.2 adds the handshake adapters should wire at
startup; v0.3.3 adds its optional-capability list;
  v0.3.4 adds the pin manifest + validator;
  v0.3.5 adds vendored-source verification; v0.3.6 adds the re-pin
  report; v0.3.7 adds exact-pin verification; v0.3.8-v0.3.10 add the
  clipboard-sync/audio-PCM core in TS/Go, then Rust, then C;
  v0.3.14 adds C RTCStats loss-fraction parity; v0.3.15 adds the docs-table/manifest checksum parity test; v0.3.16 adds Rust/C TURN-credential validation parity; v0.4.0 adds the Nova SFU (own signaling/relay replacing WebRTC/LiveKit); v0.5.0 adds the agentic AI core — multi-family license-checked model catalog, hardware tiering, disk spill, agent gates, automation — see `docs/AGENTIC-AI.md`). Each release: tag `vX.Y.Z` (plus `native/go/vX.Y.Z`
for the Go submodule), changelog entry, tests in all four languages
green, conformance fixture updated. Tags are still outstanding — the
GitHub connector has no tag/release tool; they need a manual tag or a
future tool.

## Honest limits (not full production)

- Media: libx264 via bundled ffmpeg is a **third-party codec**, named in
  capability reporting; `hardwareEncode: false`; audio/clipboard **not
  implemented** (seams report reasons); capture/transport/input are
  host-platform code, proven only on real machines (RMM capture still
  UNVERIFIED until a real Windows session shows the screen).
- Security: threat-intel feeds, a YARA rule engine, and signature
  databases are host-loaded **seams** — the engine ships no invented
  indicators/signatures; byte-pattern scanning is not YARA. Hosts own
  auth/RBAC/session storage.
- Licensing/integrity/watermark hooks detect tampering; nothing shipped
  is fully copy-proof. Proprietary, not open source; repo public by
  Gustavo's choice, license text only (`LICENSE`).
