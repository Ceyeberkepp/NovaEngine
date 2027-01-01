# Nova Engine

Unified engine for Cyverax Nova apps — core + media + security, faster,
smoother, better, secure (Gustavo 2026-12-29: Nova Engine does all).
One versioned package (`@cyverax/nova-engine`) providing the pipeline, cache,
scheduler, resilience, observability, media engine, security engine, agentic AI core,
public-network, signed-update, licensing-hook, and smart primitives every
app needs, so each app stops re-inventing them differently.
See `docs/UNIFIED-ENGINE.md`.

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
(`docs/INTEGRATION.md`, pin manifest `docs/PIN-MANIFEST.md`). At startup the
adapter verifies the exact pin (v0.5.0: `verifyExactPin` / Go
`VerifyExactPin` / Rust `verify_exact_pin` / C `nova_verify_exact_pin`
— a newer-but-unpinned copy refuses with `pin_mismatch`, a range or
non-canonical pin with `invalid_pin_request`) and negotiates the
handshake (v0.3.2, optional capabilities v0.3.3) (`negotiateHandshake` / Go
`NegotiateHandshake` / Rust `negotiate_handshake` / C
`nova_negotiate_handshake`): major version must match, the host minimum must
not be newer than the engine, and every required capability must be
implemented — `media.audio` / `media.clipboard` / `media.hardware_encode`
refuse with `capability_not_implemented` when required, and are
reported unavailable (never granted) when asked for optionally. Cross-language
parity is pinned by `conformance/vectors.json`, asserted in all four suites.
Zero runtime dependencies, Node ≥ 18, TypeScript.

## Agentic AI (v0.5.0)

Basic AI is the default; hosts with ≥16 GB RAM earn advanced local
inference from a multi-family model catalog — Qwen, Llama, Mistral,
Gemma, Phi, DeepSeek-distill — tiered by measured RAM/GPU, dynamically
allocated beside the host app, with disk spill for context/queues.
Every catalog model carries its license terms: commercial use, gated
download, and attribution are checked per model (`checkModelLicense`),
conditional/gated/non-commercial weights are never bundled, and
install verification requires a pinned SHA-256
(`verifyPinnedChecksum`). The engine ships no model weights; Horizon
agent and Horus Oracle consume this core. See `docs/AGENTIC-AI.md`.

## Native components (v0.5.0)

CPU-bound hot paths also ship natively, where C/Rust/Go make a measured
difference (`docs/NATIVE.md` for numbers and honest limits):

- `native/rust/` — Rust crate (zero dependencies): keyed anomaly, rate
  limiter, TTL/LRU cache, secret redaction, severity routing, disposition
  learning, constant-time compare, media pipeline/AIMD, lockout/audit
  chain/IOC/scanners + C ABI (`nova_engine_ffi.h`).
- `native/c/` — C kernel: EWMA step, token bucket, timing-safe compare,
  severity routing, redaction, media geometry/BGRA scale/AIMD step,
  clipboard-sync/audio-PCM core (v0.3.10), RTCStats loss fraction
  (v0.3.11), SHA-256 + audit-entry hash (v0.5.0), lockout step, pattern search for pre-resolved series/buckets/state.
- `native/go/` — Go module mirroring the same interfaces (stdlib only),
  including the media engine NexusRMM remote consumes first.

I/O and policy primitives stay in TypeScript. Same exclusion: no Nexus
Workspace / NovaNexus.

## Develop

```sh
npm install   # dev-only: typescript + @types/node
npm test      # build + node:test suite
npm run bench # same-host throughput/latency/memory numbers
```

## Docs

- `docs/UNIFIED-ENGINE.md` — core+media+security module map, consumption/pinning
- `docs/PIN-MANIFEST.md` — v0.5.0 exact pins, handshake, re-pin order (NexusRMM media swap first), source checksums
- `pin-manifest.json` — the same re-pin contract as data (v0.5.0): exact pins,
  required/optional capabilities, honest per-app status, source checksums;
  `validatePinManifest` (TS) / `ValidatePinManifest` (Go) fail closed on a
  range pin, a required not-implemented capability, or a missing checksum;
  `verifyVendoredSources` (TS) / `VerifyVendoredSources` (Go, v0.3.5)
  prove a host's vendored copy matches those checksums — all files or an
  explicit subset (NexusRMM media: the six `native/go/*.go` files);
  `buildRepinReport` (TS) / `BuildRepinReport` (Go, v0.3.6) fold pin,
  handshake, capabilities, unavailable-optional audio/clipboard and
  vendored verification into one attestation report — status becomes
  re-pinned only with the host pin commit
- `docs/AGENTIC-AI.md` — agentic AI core: tiers, multi-family license-checked model catalog, allocation, disk spill, agent gates, automation
- `docs/MEDIA-ENGINE.md` — media module, codec boundary, honest limits
- `docs/RMM-MEDIA-SWAP.md` — NexusRMM in-tree → pinned Go module swap + pinning
- `docs/SECURITY-ENGINE.md` — security module, real vs seam
- `docs/ARCHITECTURE.md` — primitives, public-network core, versioning, licensing
- `docs/INTEGRATION.md` — adapter pattern + per-app integration + verification bar
- `docs/ROLLOUT.md` — rollout order, applicability, public-network checklist
- `docs/NATIVE.md` — native Rust/C/Go components, measured results, limits
- `docs/BENCHMARKS.md` — benchmark runs
- `CHANGELOG.md`

Proprietary, not open source. See `LICENSE`.
