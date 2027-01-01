# Nova Security Engine (Nova Engine module, v0.3.13)

Gustavo's direction (2026-12-29): Nova Engine "should be a media engine
a security engine does all". This module consolidates the directed
security primitives into the one engine so every Nova app (except Nexus
Workspace, own engine) enforces them the same way instead of
re-implementing them differently.

## Real (implemented + tested, TS/Go/Rust/C parity where noted)

| Primitive | Where | Notes |
|---|---|---|
| Rate limiting | `security.ts` + native | Per-key token bucket, strictly bounded, eviction never resets quota, new keys fail-closed |
| Login lockout | `security-engine.ts` `LockoutGuard` + Go/Rust/C step | Exponential backoff, probation relock, bounded table, eviction never resets failures, new keys fail-closed when full |
| Secret handling | `security.ts` | `redactSecrets`, `SecretValue`, timing-safe compare |
| Audit hash chain | `AuditHashChain` + Go/Rust/C (`nova_audit_entry_hash`, v0.3.13) | SHA-256 chain, redacted details, bounded retention with anchor hash, tamper/reorder/gap detection |
| Auth/session tokens | `validateTokenClaims`, `sessionStillValid`, opaque token hash/verify | Auth token ≠ session token (kind+purpose checked); idle+absolute session expiry; store token hashes only |
| IOC matching | `IocMatcher` + Go/Rust | Hash/domain/IP/URL/email, normalization (defang, case, trailing dot), domain→subdomain matching, bounded |
| Signature scanning | `HashSignatureScanner`, `BytePatternScanner` + Go/Rust/C pattern step | Real hash-set and literal-pattern scanning, bounded; errored scanner is never "clean" (`scanWithScanners`). v0.3.1: blank ids refused, duplicate idempotent / conflicting re-attribution refused, patterns copied, 64 MiB default scan bound — oversize errors, never clean |
| Signed updates | `updates.ts` | Ed25519 manifest verify, artifact hashes, staged rollout (vendor key offline, never in repo) |
| Licensing/integrity | `licensing.ts`, watermark HMAC | Device-cap guard hook, integrity manifest verify, watermark create/verify |
| Severity routing | `smart.ts` `SeverityRouter` | AI 1–6, Gustavo 7+, low confidence escalates |

Rust is zero-dependency, so its SHA-256 is implemented in-crate
(FIPS 180-4, standard test vectors in the test suite) — same audit-chain
canonical string as TS/Go, so chains verify across languages.

## Seams (host/feed provides; engine defines shape, never fakes data)

- **Threat-intel feeds**: the engine matches indicators; fetching and
  subscribing to feeds — including any source needing a key — is the
  host's, with honest configured/not-configured status and real counts
  in the host (e.g. Horus signature sources). The engine ships **no**
  indicators.
- **YARA**: `BytePatternScanner` is literal patterns only — it is **not**
  a YARA engine (no rule language/conditions/regex). A host with a real
  YARA library implements `SignatureScanner`; aggregation reports
  scanner errors explicitly.
- **Signature databases**: host-loaded real hash/pattern sets; the
  engine ships no invented signatures.
- **Identity**: hosts own auth/RBAC/session storage and enforcement
  (compiled-in caps, signed licenses). The engine provides primitives
  and hooks; enforcement rules stay the host's.

## Honest limits

- Lockout/rate-limit tables are in-process; multi-instance hosts must
  share state or accept per-instance limits (documented in adapters).
- Integrity/watermark hooks detect tampering; nothing shipped to a
  customer machine is fully copy-proof.
- Not full production; consuming apps carry their own signing/hosting
  gaps. Proprietary, not open source (`LICENSE`).
- **Handshake (v0.3.2):** `security.threat_intel_feeds`,
  `security.yara` and `security.signature_databases` are
  known-but-not-implemented capabilities — requiring one fails
  negotiation with `capability_not_implemented`, so no host mistakes a
  seam for a shipped feature. Implemented security capabilities:
  `security.lockout`, `security.audit_chain`, `security.tokens`,
  `security.ioc_matcher`, `security.scanners`, `security.watermark`,
  `security.redaction` (`docs/PIN-MANIFEST.md`).
