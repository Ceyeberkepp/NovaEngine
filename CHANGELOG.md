# Changelog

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
