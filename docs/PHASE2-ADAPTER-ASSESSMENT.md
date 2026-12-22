# Nova Engine — Phase 2 adapter assessment (LightNas / ReForge)

Read-only assessment, 2026-12-21. No host repo was modified. Sequencing:
after Eyeofhorus + NexusRMM first integration proves the adapter pattern;
do not race Horus releases or NexusRMM E2E. Nexus Workspace / NovaNexus
remains excluded permanently.

## LightNas (Ceyeberkepp/LightNas, main ac760a7) — applicability: HIGH, direct fit

Verified stack: JavaScript, ESM (`"type": "module"`), `node src/server.mjs`,
package `lightweight-ai-nas-os` v0.12.0, `node --test`. Native Rust crates
(`native/lds-mount`, `native/lds-parity`) and a Go `cluster/` module sit
beside the Node control plane — engine adoption touches the Node tier only;
Rust/Go parts keep their own interfaces (future mirrored crate/module only
where measured).

Adapter shape: one `src/nova-adapter.mjs` importing the vendored/pinned
`@cyverax/nova-engine` ESM `dist/` — no TypeScript build step needed in the
host. First hot path (one, measured before/after): container/VM operations
queue → `BoundedPipeline` (bounded concurrency protects host CPU/disk during
bulk ops). Then, in order: `NovaScheduler` for snapshots/scrubs (inspectable
instead of invisible timers), `NovaCache` for status lookups with tag
invalidation on state change, `HealthRegistry`/`MetricsRegistry` on the
existing health surface, `RateLimiter` on login/enrollment-equivalent
surfaces (same-or-stricter), network primitives for the public hostname
(nasos.cyverax.com; plain HTTP must redirect to HTTPS — verify live through
the public name, not just LAN).

Verification bar: host `node --test` green + adapter tests, same-host
before/after benchmark recorded in the PR (honest numbers), health endpoint
shows real pipeline/cache/scheduler values, public-network checklist in
ROLLOUT.md, exact engine version pinned, design unchanged.

## ReForge (Ceyeberkepp/ReForge, main e8aed5a) — applicability: HIGH, but split

Verified stack: Go primary — `apps/api-go`, `apps/worker-go`,
`agents/endpoint` (separate `go.mod` each); web tier at `apps/web`
(`package.json`). The TypeScript engine therefore does NOT drop into the
imaging core. Two honest routes, in order:

1. Web/console tier now: adapter in `apps/web` for network primitives
   (public origin/cookies/redirects), rate limiting, cache, health/metrics
   shaping — same pattern as Horus/NexusRMM consoles.
2. Go core later: a Go module mirroring the engine interfaces
   (pipeline/cache/scheduler/rate-limiter/severity) for imaging/cloning job
   concurrency (bounded = disk/network protection) and signed gold-image
   update manifests. This is new code with its own tests/benchmarks, not a
   port-by-copy; build only when ReForge integration is actually scheduled,
   and measure against Go's native goroutine/channel baseline first — if the
   native pattern is already bounded and observable, adopt only the missing
   pieces (metrics/health/signed-update), do not force the whole surface.

Do not add a Node sidecar to the Go worker just to consume the TS package;
that adds a runtime to the imaging path for no measured gain.

## Licensing flag — NexusRMM GPL tier (documented, decision = Gustavo)

Engine is proprietary (`LICENSE`, `private: true`, UNLICENSED in
package.json). NexusRMM is dual-licensed: GPL home use ≤15 devices,
commercial beyond. Bundling proprietary engine code into a GPL-distributed
NexusRMM build can conflict with GPL terms for recipients. Options already
recorded in ARCHITECTURE.md: (a) dual-license the engine per host terms,
(b) proprietary engine excluded from the GPL tier (risky), (c) GPL-compatible
engine license. Until Gustavo decides: engine may integrate into NexusRMM's
private/commercial builds; no public GPL-tier build containing the engine
ships. Horus (proprietary) and LightNas/ReForge (private) have no such
conflict on current terms — re-check if either changes licensing.

## Repo status

`Ceyeberkepp/NovaEngine` did not exist / was not accessible on 2026-12-21
(GitHub API 404; search `user:Ceyeberkepp NovaEngine` = 0). Snapshot ready
locally at `~/workspace/nova-engine` (src, test, bench, docs, README,
CHANGELOG, LICENSE, package.json, tsconfig, .gitignore). The
`cyverax-nova-engine-0.1.0.tgz` tarball is a build artifact — exclude from
the repo snapshot; attach to a release instead if wanted.
