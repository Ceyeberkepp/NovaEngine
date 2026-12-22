# Changelog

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
