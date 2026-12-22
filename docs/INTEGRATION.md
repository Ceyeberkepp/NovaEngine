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

## Verification bar for an integration PR

1. Host test suite green, plus adapter tests for each primitive adopted.
2. Before/after benchmark on the same host for the hot path replaced
   (throughput/latency), recorded in the PR — honest numbers, no cherry-pick.
3. Health endpoint shows engine metrics (pipeline depth, cache hit rate,
   scheduler state, breaker state) with real values.
4. Public-network check: app works via a public hostname behind a proxy/
   tunnel (correct origin, Secure cookies, redirects, websockets) AND still
   works on LAN IP first-run.
5. Version bump + changelog in the host app; engine version pinned exactly.
