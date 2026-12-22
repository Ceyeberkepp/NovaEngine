# Nova Engine

Shared core engine for Cyverax Nova apps — faster, smoother, better, secure.
One versioned package (`@cyverax/nova-engine`) providing the pipeline, cache,
scheduler, resilience, observability, security, public-network, signed-update,
licensing-hook, and smart primitives every app needs, so each app stops
re-inventing them differently.

**First integrators:** Eyeofhorus, NexusRMM. **Then:** LightNas, ReForge,
NovaCloud, CRM, MDM, HorusSupport, and others as applicable
(see `docs/ROLLOUT.md`).

**Excluded: Nexus Workspace / NovaNexus** — it has its own engine; do not
integrate this package there.

Every app using the engine must work **outside the LAN** — own domain,
Cloudflare Tunnel, or any reverse proxy/provider (`src/network.ts`,
`docs/ROLLOUT.md` checklist).

## Use

```ts
import { BoundedPipeline, NovaCache, NovaScheduler, SeverityRouter } from "@cyverax/nova-engine";
```

Host apps pin an exact version and wire everything through one adapter module
(`docs/INTEGRATION.md`). Zero runtime dependencies, Node ≥ 18, TypeScript.

## Native components (v0.2.0)

CPU-bound hot paths also ship natively, where C/Rust/Go make a measured
difference (`docs/NATIVE.md` for numbers and honest limits):

- `native/rust/` — Rust crate (zero dependencies): keyed anomaly, rate
  limiter, TTL/LRU cache, secret redaction, severity routing, disposition
  learning, constant-time compare + C ABI (`nova_engine_ffi.h`).
- `native/c/` — C kernel: EWMA step, token bucket, timing-safe compare,
  severity routing, redaction for pre-resolved series/buckets.
- `native/go/` — Go module mirroring the same interfaces (stdlib only).

I/O and policy primitives stay in TypeScript. Same exclusion: no Nexus
Workspace / NovaNexus.

## Develop

```sh
npm install   # dev-only: typescript + @types/node
npm test      # build + node:test suite
npm run bench # same-host throughput/latency/memory numbers
```

## Docs

- `docs/ARCHITECTURE.md` — primitives, public-network core, versioning, licensing
- `docs/INTEGRATION.md` — adapter pattern + per-app integration + verification bar
- `docs/ROLLOUT.md` — rollout order, applicability, public-network checklist
- `docs/NATIVE.md` — native Rust/C/Go components, measured results, limits
- `docs/BENCHMARKS.md` — benchmark runs
- `CHANGELOG.md`

Proprietary, not open source. See `LICENSE`.
