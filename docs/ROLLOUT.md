# Nova Engine — Rollout plan

Order: prove it in the two flagship TS apps, then roll app by app. Each app:
adapter module → replace one hot path → benchmark → health/metrics visible →
public-network verification → release. No big-bang rewrites, design unchanged.

## Phase 1 — first integrators (parallel workers running 2026-12-21)

1. **Eyeofhorus** (gustavoalmanzavargas-dotcom/EyeofhorusMain) — pipeline for
   ingestion, smart layer (anomaly/disposition/severity 1–6 AI, 7+ human),
   scheduler, cache, network primitives. Public: own domain or Cloudflare
   Tunnel to the console; agents keep cert-pinned enrollment.
2. **NexusRMM** (Ceyeberkepp/NexusRMM) — pipeline for job dispatch, cache,
   scheduler, SmartCore on engine smart primitives, network primitives.
   Public: domain/tunnel for console; ⚠️ engine licensing decision before
   public GPL-tier build (see ARCHITECTURE.md).

## Phase 2 — remaining Cyverax Nova stack

3. **LightNas** — pipeline for container/VM operations queue, scheduler for
   snapshots/scrubs, cache for status, health registry, network primitives
   (nasos.cyverax.com already public-facing; plain HTTP must redirect to
   HTTPS). Applicability: high.
4. **ReForge** — pipeline for imaging/cloning jobs (bounded concurrency =
   disk/network protection), scheduler, signed-update hooks for gold images,
   network primitives for the console. Applicability: high.
5. **NovaCloud** — pipeline + scheduler + cache + health as the control-plane
   core; network primitives are foundational (multi-tenant public hostnames,
   allowed-hosts per tenant). Applicability: high, design-in from the start.
6. **CyveraxNexusCRM** — cache, scheduler (follow-ups/reminders), rate
   limiting, network primitives. Applicability: medium-high.
7. **MDM** — pipeline for device commands, cache, scheduler for policy
   pushes, licensing hooks, network primitives (devices are off-LAN by
   definition). Applicability: high.
8. **HorusSupport** — pipeline for ticket events, disposition learning for
   triage suggestions, severity routing, network primitives. Applicability: high.

## Phase 3 — other apps, as applicable (assess each, don't force)

9. **LedgerLens, Logistics-app, NovaStaff, ehrnow** — adopt cache/scheduler/
   security/network primitives where the stack is TS; assess per repo first.
10. **LoadRadar** (Rust, for Gustavo's wife) — applicability TBD with Gustavo;
    do not force. If adopted, via the future Rust crate mirroring the same
    interfaces, only where it measurably helps.

## Excluded — permanently

- **Nexus Workspace / NovaNexus** — has its own engine. No integration, no
  code changes, no exceptions.

## Public-network requirement (every app, every phase)

Each app must work outside Gustavo's network, by any of: own domain with
direct TLS, Cloudflare Tunnel, or another provider/reverse proxy. Checklist
per app before calling it done:

- [ ] `PUBLIC_BASE_URL` / `TRUST_PROXY` / `ALLOWED_HOSTS` config wired through
      the adapter; safe defaults (trustProxy off) for LAN first-run.
- [ ] Absolute URLs, redirects, cookies, websockets derived from
      `resolvePublicOrigin` — no hardcoded LAN IPs/hostnames in generated URLs.
- [ ] Secure + HttpOnly + SameSite cookies on public HTTPS; login still works
      on LAN IP during first-run setup.
- [ ] Forwarded headers trusted only behind a proxy that strips client-supplied
      ones; spoofed-header test in the suite.
- [ ] Verified live through a public hostname (tunnel or domain), not just LAN.
- [ ] One-click installer standard unchanged: operator installs, opens GUI,
      creates first account — public exposure is config, not extra steps.

## Rollout status (2026-12-21 evening)

| App | Engine | State |
|---|---|---|
| Eyeofhorus | 0.1.0 TS pin | Integrated (adapter); v0.28.0 release pending owner approval tap. Native: no Node binding yet — adopt cache/redact where measured once binding exists. |
| NexusRMM | 0.1.0 TS pin | Integrated (adapter, PR #65 merged); v0.1.29 release publish pending owner go-ahead. Native: same binding caveat; media pipeline separate. |
| LightNas | 0.1.0 TS pin | Integrated, PR #725 (create-jobs BoundedPipeline). |
| ReForge | **0.2.0 native Go** | Integrated, PR #143 merged: dashboard inventory NovaCache (5s TTL), health stats. Login lockout kept (stricter). |
| NovaCloud | **0.2.0 TS** | Integrated, PR #20 merged: login RateLimiter (10 burst/IP+account, 1 per 90s), health stats. |
| HorusSupport | **0.2.0 TS** | Integrated, PR #1 merged: write RateLimiter (60 burst/IP, 1/s), health stats. API auth layer still missing — larger gap, documented in-repo. |
| CyveraxNexusCRM | — | Assessed, PR #1 merged (docs only): frontend-only, mock data, no backend. Integration deferred until a real API/data layer exists; plan recorded in-repo. |
| Nexus Workspace / NovaNexus | — | **Excluded permanently** (own engine). |
