# Nova Engine — Architecture

Direction (Gustavo, 2026-12-21): **one unified engine for all his apps** —
faster, smoother, better, **secure**, plus resilience, observability, signed
updates, licensing/protection hooks — and every app must work **outside his
network** (own domain, Cloudflare Tunnel, or any provider/reverse proxy).

**Explicitly excluded: Nexus Workspace / NovaNexus.** It has its own engine.
Do not integrate, do not touch.

## Shape

- Own repo, versioned package `@cyverax/nova-engine` (private, proprietary —
  see Licensing). TypeScript first: the first integrators (Eyeofhorus,
  NexusRMM) are TS. Zero runtime dependencies; Node ≥ 18.
- Host apps **pin an exact version** and upgrade deliberately. Engine never
  changes a host app's design, data model, or enforcement rules.
- Adapter pattern: each host writes a thin `nova-adapter` module that wires
  engine primitives to its own stores/config. Engine code stays host-agnostic;
  host specifics never leak into the engine.
- Native components (v0.2.0, `docs/NATIVE.md`): Rust crate + C ABI, C kernel,
  and Go module mirroring the CPU-bound interfaces (cache, rate limiter,
  anomaly, redaction, severity routing) where they make a measured
  difference (Gustavo's C/Rust/Go rule). I/O and policy primitives stay TS.

## Primitives (v0.1.0, all real + tested)

| Module | Provides |
|---|---|
| `pipeline` | `BoundedPipeline`: bounded queue, concurrency cap, backpressure (`reject`/`wait` with bounded `maxWaiters`, default = capacity), drain/close, stats + metrics. Replaces unbounded `Promise.all`/fire-and-forget. |
| `cache` | `NovaCache`: TTL + LRU, single-flight `getOrLoad`, tag/prefix invalidation, hit-rate stats. |
| `scheduler` | `NovaScheduler`: interval + 5-field cron, jitter, no-overlap, inspectable `list()` (runs/failures/last/next) instead of invisible timers. |
| `resilience` | `withRetry` (exp. backoff + jitter), `CircuitBreaker` (closed/open/half-open), `withFallback` graceful degradation with honest `degraded` flag. |
| `metrics` | `MetricsRegistry`: counters/gauges/histograms (p50/p95/p99), label support, bounded memory. `MetricsSink` interface for host exporters. |
| `health` | `HealthRegistry` (critical vs degraded checks, timeouts, honest status), structured JSON logger with secret redaction, tracer hook (`loggerTracer`, OTel-pluggable). |
| `security` | Per-key token-bucket `RateLimiter` (strictly bounded at `maxKeys`; only fully-refilled buckets evict, new keys fail-closed when full — eviction never resets quota), `validate` input helpers, `timingSafeEqual`, `redactSecrets`, `SecretValue` masking. |
| `network` | Public-network core — see below. |
| `updates` | Ed25519-signed update manifests, artifact SHA-256 verify, semver compare, deterministic staged-rollout buckets, `decideUpdate`. |
| `licensing` | Hooks only: `DeviceCapGuard` (15-device unlicensed default, expiry fallback), `verifyIntegrity` hash-manifest check. Enforcement stays compiled into host apps. |
| `smart` | `BaselineAnomaly` (EWMA + z-score), `DispositionLearner` (operator-outcome learning, Laplace-smoothed confidence), `SeverityRouter` (AI 1–6, human 7+, low-confidence escalates). Deterministic, explainable, no fake AI. |
| `media` (v0.3.0) | Nova Media Engine: BGRA frame scaling, AIMD adaptive bitrate, pacing/latest-frame slot, RTCStats loss math, encoder seam (libx264 named, hardwareEncode false), honest capabilities, TURN/signaling validation, audio/clipboard seams. See `docs/MEDIA-ENGINE.md`. |
| `security-engine` (v0.3.0) | Nova Security Engine: bounded fail-closed lockout, audit hash chain, auth/session token separation, IOC matching, hash/byte-pattern scanning, watermark HMAC. Feeds/YARA/signature DBs are host seams. See `docs/SECURITY-ENGINE.md`. |

## Public-network core (`network.ts`)

Standing requirement: no LAN-only assumptions anywhere.

- `resolvePublicOrigin(req, cfg)`: canonical `publicBaseUrl` config wins;
  else `X-Forwarded-Proto/Host` **only when `trustProxy` is explicitly on**
  (Cloudflare Tunnel / nginx / Caddy / Traefik that strip client-supplied
  forwarded headers), with an optional host allowlist; else direct socket
  facts. Spoofed forwarded headers from direct clients are ignored — trusting
  them unconditionally is an auth/redirect bypass.
- `clientIp`: `X-Forwarded-For` / `CF-Connecting-IP` only under trustProxy.
- `sessionCookieOptions`: `Secure` whenever the *public* origin is HTTPS
  (including TLS terminated at Cloudflare/proxy), still usable on LAN http /
  self-signed first-run. HttpOnly + SameSite=Lax always.
- `safeRedirectPath` (no open redirects), `absoluteUrl`, `websocketUrl`
  (ws/wss matched to public origin — tunnel/proxy friendly), `isAllowedOrigin`.

Per-app deployment patterns are in `docs/ROLLOUT.md`.

## Versioning

Semver. `0.x`: minor = new primitives/features, patch = fixes; breaking
interface changes bump minor and are called out in `CHANGELOG.md` with the
adapter migration. Hosts pin exact versions (`"@cyverax/nova-engine": "0.3.15"`,
no `^`) until 1.0. Each release: tag `vX.Y.Z`, changelog entry, benchmark run
recorded. Distribution until a private registry exists: vendored tarball /
git dependency on the private repo — host installers must keep working
one-click with no operator steps, so the engine ships *inside* each host's
build, never fetched at install time from a private source the operator
can't reach.

## Licensing / visibility (decided by Gustavo, 2026-12-21)

**Proprietary, not open source** — Nova Engine, Eyeofhorus, and NexusRMM
(this supersedes the earlier NexusRMM GPL home-tier framing; older
assessment docs that flag a GPL conflict are historical). The repository is
**public by Gustavo's choice, license text only**: anyone can read it, and
the `LICENSE` grants no rights. Hosts bundle the engine inside their own
builds; installers never fetch it at install time.
