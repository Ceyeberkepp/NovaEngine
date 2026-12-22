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

## Develop

```sh
npm install   # dev-only: typescript
npm test      # build + node:test suite
npm run bench # same-host throughput/latency/memory numbers
```

## Docs

- `docs/ARCHITECTURE.md` — primitives, public-network core, versioning, licensing
- `docs/INTEGRATION.md` — adapter pattern + per-app integration + verification bar
- `docs/ROLLOUT.md` — rollout order, applicability, public-network checklist
- `CHANGELOG.md`

Private, proprietary. See `LICENSE`.
