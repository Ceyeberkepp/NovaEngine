# Integrating Nova Engine into a host app

For the Horus / NexusRMM integration workers and every later app. Read
`ARCHITECTURE.md` first. Rules that do not bend:

- **Host design unchanged.** Engine adoption is plumbing, not a redesign.
- **No fake data/benchmarks.** Metrics and health report real values only.
- **15-device lock, code protection, rate limits in host apps stay as they
  are** — engine hooks (`DeviceCapGuard`, `RateLimiter`) may replace the
  mechanism only with identical-or-stricter behavior, verified by tests.
- **NovaNexus / Nexus Workspace: never.** It has its own engine.
- Pin the exact engine version. One adapter module per host
  (`src/nova-adapter.ts` or equivalent) — all engine imports go through it,
  so an engine upgrade touches one file.
- Coordinate version bumps: check the host's current version/release state
  before publishing; parallel workers must not race version numbers.

## Adapter skeleton (TypeScript host)

```ts
import { BoundedPipeline, NovaCache, NovaScheduler, MetricsRegistry,
  HealthRegistry, RateLimiter, SeverityRouter, resolvePublicOrigin,
  sessionCookieOptions, NOVA_ENGINE_VERSION } from "@cyverax/nova-engine";

export const metrics = new MetricsRegistry();
export const health = new HealthRegistry();
export const scheduler = new NovaScheduler({ metrics });
// public-network config from env, safe defaults:
export const proxyConfig = {
  trustProxy: process.env.TRUST_PROXY === "true",       // on behind Cloudflare Tunnel / reverse proxy
  publicBaseUrl: process.env.PUBLIC_BASE_URL || undefined, // e.g. https://horus.cyverax.com
  allowedHosts: (process.env.ALLOWED_HOSTS || "").split(",").filter(Boolean),
};
```

## Eyeofhorus (first integrator)

- Alert/event ingestion → `BoundedPipeline` (reject backpressure + metrics;
  queue depth on the health endpoint).
- Detection smart layer → `BaselineAnomaly` per host/metric,
  `DispositionLearner` per alert signature, `SeverityRouter` enforcing
  AI 1–6 / human 7+ with confidence escalation.
- Scheduled scans/reports → `NovaScheduler` (visible in admin/health).
- Tenant/config lookups → `NovaCache` with tag invalidation on config change.
- Public access: `network` primitives for console origin/cookies/redirects;
  deployment per ROLLOUT.md. Agent enrollment keeps cert-pinning; engine
  rate limiter guards enrollment/login surfaces (same-or-stricter).

## NexusRMM (first integrator)

- Agent job dispatch / check-in processing → `BoundedPipeline` per job class.
- Fleet/device lookups → `NovaCache` (invalidate on enroll/delete).
- Automation/backup schedules → `NovaScheduler`.
- SmartCore → `BaselineAnomaly` + `DispositionLearner` + `SeverityRouter`.
- Console public access via `network` primitives; agent channel unchanged
  (signed jobs, consent rules untouched).
- ⚠️ Licensing decision in ARCHITECTURE.md must land before a public
  GPL-tier build bundles the engine.

## Pinning v0.3.15

Full manifest, handshake contract, re-pin order and source checksums:
`docs/PIN-MANIFEST.md`; machine-readable form `pin-manifest.json` at the
repo root, validated fail-closed by `validatePinManifest` (TS) /
`ValidatePinManifest` (Go) — a range pin, `media.audio`/`media.clipboard`
required, an excluded app, or a missing/invalid checksum is refused;
`verifyVendoredSources` / `VerifyVendoredSources` (v0.3.5) then prove
the vendored files match `sourceChecksums` (subset allowed, extras
refused) before the pin is trusted.
Apps are still **not re-pinned** to 0.3.15; NexusRMM media swap is first. Summary:

- TypeScript: `"@cyverax/nova-engine": "0.3.15"` exact, via the one adapter.
- Go (`github.com/Ceyeberkepp/NovaEngine/native/go`): vendored copy at the
  v0.3.15 merge commit, or a module require — which needs the subdirectory
  tag `native/go/v0.3.15` for semver (a plain repo tag does not version the
  submodule); until it exists use the commit pseudo-version and verify
  `go mod download`. NexusRMM media mapping: `docs/RMM-MEDIA-SWAP.md`.
- Rust: crate by git rev / path at the same commit. C: vendor
  `native/c/nova_kernel.{c,h}` at the same commit.
- No tag/release object exists yet (connector has no tag tool) — pin by
  exact version string + commit, not by release asset.
- The adapter verifies the exact pin at startup first (v0.3.15
  `verifyExactPin("0.3.15")` / Go `VerifyExactPin` / Rust
  `verify_exact_pin` / C `nova_verify_exact_pin` — stale or
  newer-but-unpinned refuses `pin_mismatch`, a range/non-canonical pin
  refuses `invalid_pin_request`), then negotiates the handshake with
  `minVersion: "0.3.15"` and the capabilities it actually requires, logs
  the engine hello verbatim, and refuses to start on any non-`ok` reason.
  Requiring `media.audio`/`media.clipboard` fails
  `capability_not_implemented` — they are seams, not features. Asking
  for them as `optionalCapabilities` (v0.3.3) keeps the handshake ok
  and reports them in `unavailableOptionalCapabilities` — surface
  that verbatim, never upgrade it to a claim.

## Verification bar for an integration PR

1. Host test suite green, plus adapter tests for each primitive adopted,
   including a handshake test (ok at 0.3.15, refusal on a stale/wrong pin).
2. Before/after benchmark on the same host for the hot path replaced
   (throughput/latency), recorded in the PR — honest numbers, no cherry-pick.
3. Health endpoint shows engine metrics (pipeline depth, cache hit rate,
   scheduler state, breaker state) with real values.
4. Public-network check: app works via a public hostname behind a proxy/
   tunnel (correct origin, Secure cookies, redirects, websockets) AND still
   works on LAN IP first-run.
5. Version bump + changelog in the host app; engine version pinned exactly.
