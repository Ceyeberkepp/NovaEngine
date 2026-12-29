# Changelog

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
