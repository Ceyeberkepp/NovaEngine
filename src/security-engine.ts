// Nova Security Engine — the security module of Nova Engine (Gustavo
// 2026-12-29: Nova Engine "should be a media engine a security engine does
// all"). Consolidates the directed security primitives every Nova app needs
// into the one engine, instead of each app re-implementing them differently:
//
//   REAL here (implemented + tested):
//   - LockoutGuard: bounded, fail-closed login/enrollment lockout with
//     exponential backoff; eviction can never reset an attacker's failures.
//   - AuditHashChain: append-only tamper-evident audit log (SHA-256 chain),
//     bounded retention with an anchor hash so verification survives trim.
//   - Opaque token primitives + auth/session token separation checks
//     (guidance reels 2026-12-29: an auth token proves identity to OBTAIN a
//     session; a session token is the session — never interchangeable).
//   - IocMatcher: threat-intel indicator matching (hash/domain/IP/URL/email),
//     normalized, bounded, subdomain-aware for domains.
//   - HashSignatureScanner + BytePatternScanner: real signature scanning
//     seams with working hash and literal-pattern implementations.
//   - Watermark HMAC create/verify (license/integrity hook companion).
//   - Reused from the core: RateLimiter, redactSecrets, timingSafeEqual,
//     signed-update verification (updates.ts), licensing/integrity hooks
//     (licensing.ts), SeverityRouter AI 1-6 / Gustavo 7+ (smart.ts).
//
//   SEAMS (host/feed provides; engine defines the shape, never fakes data):
//   - Threat-intel FEEDS: the engine matches indicators; fetching/subscribing
//     to feeds (and any feed needing a key) is the host's, with honest
//     configured/not-configured status in the host.
//   - YARA rules: BytePatternScanner is literal patterns only — it is NOT a
//     YARA engine (no rule language/conditions). A host with a real YARA
//     library implements SignatureScanner; the engine aggregates honestly,
//     including scanner errors (an errored scanner is never "clean").
//   - Signature DATABASES: hosts load real hash/pattern sets (e.g. Horus
//     signature sources); the engine ships no invented signatures.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { RateLimiter, redactSecrets, timingSafeEqual } from "./security.js";
import { SeverityRouter } from "./smart.js";

// ---------------------------------------------------------------- lockout

export interface LockoutOptions {
  maxFailures?: number;      // failures before lock (default 5)
  baseLockMs?: number;       // first lock duration (default 60_000)
  maxLockMs?: number;        // lock duration cap (default 3_600_000)
  failureWindowMs?: number;  // failures older than this reset (default 900_000)
  maxKeys?: number;          // strictly bounded key table (default 100_000)
}
export interface LockoutState { locked: boolean; retryAfterMs: number; failures: number; }

/** Bounded, fail-closed lockout. When the key table is full, only entries
 *  whose failures have aged out of the window AND that are not locked may be
 *  evicted (evicting them resets nothing an attacker could exploit — their
 *  count would reset on next failure anyway). If none is evictable, a NEW
 *  key's failure is recorded as locked (fail-closed) rather than evicting a
 *  victim's failure count. Existing keys are never denied by the bound.
 *  Same semantics in the Go/Rust ports; C kernel exposes the stateless step. */
export class LockoutGuard {
  private entries = new Map<string, { failures: number; lockedUntilMs: number; lastFailureMs: number; lockEpisodes: number }>();
  private readonly maxFailures: number;
  private readonly baseLockMs: number;
  private readonly maxLockMs: number;
  private readonly failureWindowMs: number;
  private readonly maxKeys: number;
  constructor(opts: LockoutOptions = {}) {
    this.maxFailures = finitePos(opts.maxFailures, 5);
    this.baseLockMs = finitePos(opts.baseLockMs, 60_000);
    this.maxLockMs = Math.max(this.baseLockMs, finitePos(opts.maxLockMs, 3_600_000));
    this.failureWindowMs = finitePos(opts.failureWindowMs, 900_000);
    this.maxKeys = Number.isFinite(opts.maxKeys) ? Math.max(1, Math.floor(opts.maxKeys!)) : 100_000;
  }
  /** Check BEFORE attempting auth. Unknown key = allowed (no failures yet). */
  check(key: string, nowMs: number): LockoutState {
    const e = this.entries.get(key);
    if (!e) return { locked: false, retryAfterMs: 0, failures: 0 };
    if (e.lockedUntilMs > nowMs) return { locked: true, retryAfterMs: e.lockedUntilMs - nowMs, failures: e.failures };
    return { locked: false, retryAfterMs: 0, failures: this.effectiveFailures(e, nowMs) };
  }
  /** Record a failed attempt; returns the resulting state. */
  recordFailure(key: string, nowMs: number): LockoutState {
    let e = this.entries.get(key);
    if (!e) {
      if (this.entries.size >= this.maxKeys && !this.evictAgedOut(nowMs)) {
        // Fail closed: do not evict a live failure count to make room.
        return { locked: true, retryAfterMs: this.baseLockMs, failures: this.maxFailures };
      }
      e = { failures: 0, lockedUntilMs: 0, lastFailureMs: 0, lockEpisodes: 0 };
      this.entries.set(key, e);
    }
    if (e.lockedUntilMs > nowMs) return { locked: true, retryAfterMs: e.lockedUntilMs - nowMs, failures: e.failures };
    e.failures = this.effectiveFailures(e, nowMs) + 1;
    e.lastFailureMs = nowMs;
    if (e.failures >= this.maxFailures) {
      const lockMs = Math.min(this.maxLockMs, this.baseLockMs * 2 ** e.lockEpisodes);
      e.lockedUntilMs = nowMs + lockMs;
      e.lockEpisodes++;
      return { locked: true, retryAfterMs: lockMs, failures: e.failures };
    }
    return { locked: false, retryAfterMs: 0, failures: e.failures };
  }
  /** Successful auth clears the key entirely (failures + lock episodes). */
  recordSuccess(key: string): void { this.entries.delete(key); }
  get size(): number { return this.entries.size; }
  private effectiveFailures(e: { failures: number; lastFailureMs: number; lockedUntilMs: number }, nowMs: number): number {
    if (e.lockedUntilMs > nowMs) return e.failures;
    return nowMs - e.lastFailureMs > this.failureWindowMs ? 0 : e.failures;
  }
  private evictAgedOut(nowMs: number): boolean {
    for (const [k, e] of this.entries) {
      if (e.lockedUntilMs <= nowMs && nowMs - e.lastFailureMs > this.failureWindowMs) {
        this.entries.delete(k); return true;
      }
    }
    return false;
  }
}
function finitePos(v: number | undefined, dflt: number): number {
  return Number.isFinite(v) && (v as number) > 0 ? Math.floor(v as number) : dflt;
}

// ------------------------------------------------------------- audit chain

export interface AuditEntry {
  seq: number; tsMs: number; actor: string; action: string; details: string;
  prevHash: string; hash: string;
}
export const AUDIT_GENESIS_HASH = "0".repeat(64);
export function auditEntryHash(seq: number, tsMs: number, actor: string, action: string, details: string, prevHash: string): string {
  return createHash("sha256").update(`${prevHash}|${seq}|${tsMs}|${actor}|${action}|${details}`, "utf8").digest("hex");
}
/** Verify a chain segment starting at anchorHash (genesis for a full chain,
 *  or the retained anchor after trim). Any edit/reorder/gap fails. */
export function verifyAuditChain(entries: readonly AuditEntry[], anchorHash = AUDIT_GENESIS_HASH): boolean {
  let prev = anchorHash;
  let lastSeq: number | null = null;
  for (const e of entries) {
    if (e.prevHash !== prev) return false;
    if (lastSeq !== null && e.seq !== lastSeq + 1) return false;
    if (auditEntryHash(e.seq, e.tsMs, e.actor, e.action, e.details, e.prevHash) !== e.hash) return false;
    prev = e.hash; lastSeq = e.seq;
  }
  return true;
}
/** Append-only tamper-evident audit chain. Details are secret-redacted before
 *  hashing/storage. Retention is bounded: trimming keeps the last trimmed
 *  hash as the anchor so the retained segment still verifies. The host
 *  persists entries; the engine guarantees the chain math. */
export class AuditHashChain {
  private retained: AuditEntry[] = [];
  private nextSeq = 1;
  private anchorHash = AUDIT_GENESIS_HASH;
  private lastHash = AUDIT_GENESIS_HASH;
  constructor(private opts: { maxEntries?: number } = {}) {}
  append(actor: string, action: string, details: string, tsMs: number): AuditEntry {
    const clean = redactSecrets(String(details ?? ""));
    const entry: AuditEntry = {
      seq: this.nextSeq, tsMs, actor: String(actor), action: String(action), details: clean,
      prevHash: this.lastHash,
      hash: auditEntryHash(this.nextSeq, tsMs, String(actor), String(action), clean, this.lastHash),
    };
    this.nextSeq++; this.lastHash = entry.hash;
    this.retained.push(entry);
    const max = finitePos(this.opts.maxEntries, 10_000);
    while (this.retained.length > max) {
      const dropped = this.retained.shift()!;
      this.anchorHash = dropped.hash;
    }
    return entry;
  }
  entries(): AuditEntry[] { return [...this.retained]; }
  get anchor(): string { return this.anchorHash; }
  get headHash(): string { return this.lastHash; }
  verify(): boolean { return verifyAuditChain(this.retained, this.anchorHash); }
}

// ------------------------------------------------------------------ tokens

/** Auth vs session tokens are different credentials (2026-12-29 guidance):
 *  an AUTH token proves identity once to obtain a session (short-lived,
 *  single purpose); a SESSION token IS the ongoing session (revocable,
 *  idle+absolute expiry). Presenting one where the other is required fails. */
export type TokenKind = "auth" | "session" | "api" | "enrollment";
export interface TokenClaims { kind: TokenKind; purpose: string; issuedAtMs: number; expiresAtMs: number; }
export function validateTokenClaims(
  claims: TokenClaims | null | undefined, expectedKind: TokenKind, expectedPurpose: string, nowMs: number,
): { ok: boolean; reason: string } {
  if (!claims) return { ok: false, reason: "no token" };
  if (claims.kind !== expectedKind) return { ok: false, reason: `token kind ${claims.kind} is not ${expectedKind}` };
  if (claims.purpose !== expectedPurpose) return { ok: false, reason: "token purpose mismatch" };
  if (!Number.isFinite(claims.issuedAtMs) || !Number.isFinite(claims.expiresAtMs) || claims.expiresAtMs <= claims.issuedAtMs)
    return { ok: false, reason: "token times invalid" };
  if (nowMs >= claims.expiresAtMs) return { ok: false, reason: "token expired" };
  if (nowMs < claims.issuedAtMs) return { ok: false, reason: "token not yet valid" };
  return { ok: true, reason: "ok" };
}
/** Session idle+absolute expiry: both must hold; activity slides idle only. */
export function sessionStillValid(s: { createdAtMs: number; lastSeenAtMs: number }, nowMs: number,
  opts: { idleMs?: number; absoluteMs?: number } = {}): boolean {
  const idle = finitePos(opts.idleMs, 30 * 60_000);
  const absolute = finitePos(opts.absoluteMs, 12 * 3_600_000);
  return nowMs - s.lastSeenAtMs <= idle && nowMs - s.createdAtMs <= absolute && nowMs >= s.createdAtMs;
}
/** Generate an opaque token. Store only hashOpaqueToken(token), never the
 *  token itself; compare with verifyOpaqueToken (timing-safe). */
export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(Math.max(16, Math.min(64, Math.floor(bytes) || 32))).toString("base64url");
}
export function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(String(token), "utf8").digest("hex");
}
export function verifyOpaqueToken(token: string, storedHashHex: string): boolean {
  if (!token || !/^[0-9a-f]{64}$/i.test(storedHashHex ?? "")) return false;
  return timingSafeEqual(hashOpaqueToken(token), storedHashHex.toLowerCase());
}

// --------------------------------------------------------------------- IOC

export type IndicatorType = "sha256" | "sha1" | "md5" | "domain" | "ip" | "url" | "email";
export interface Indicator { type: IndicatorType; value: string; source?: string; }
/** Normalize an indicator, or null if it is not a valid value of that type.
 *  Normalization is what makes matching honest: case, trailing dots,
 *  defanged [.] and scheme noise never create a silent miss or false hit. */
export function normalizeIndicator(type: IndicatorType, raw: string): string | null {
  if (typeof raw !== "string") return null;
  let v = raw.trim().toLowerCase().replace(/\[\.\]/g, ".").replace(/\(dot\)/g, ".");
  switch (type) {
    case "sha256": return /^[0-9a-f]{64}$/.test(v) ? v : null;
    case "sha1": return /^[0-9a-f]{40}$/.test(v) ? v : null;
    case "md5": return /^[0-9a-f]{32}$/.test(v) ? v : null;
    case "domain": {
      v = v.replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/\.$/, "");
      return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(v) ? v : null;
    }
    case "ip": {
      if (/^(\d{1,3}\.){3}\d{1,3}$/.test(v)) return v.split(".").every(p => Number(p) <= 255 && String(Number(p)) === p) ? v : null;
      return /^[0-9a-f:]+$/.test(v) && v.includes(":") ? v : null;
    }
    case "url": {
      try {
        const u = new URL(v.includes("://") ? v : `http://${v}`);
        return `${u.hostname.replace(/\.$/, "")}${u.pathname === "/" ? "" : u.pathname}`;
      } catch { return null; }
    }
    case "email": return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
  }
}
/** Bounded IOC matcher. Domain indicators also match their subdomains
 *  (evil.example matches a listed example's subdomain only when the listed
 *  domain is a parent — never the reverse). Invalid indicators are refused
 *  at add() and never match at match(). The engine ships NO indicators:
 *  hosts load real feeds and report feed status honestly. */
export class IocMatcher {
  private sets = new Map<IndicatorType, Map<string, Indicator>>();
  private total = 0;
  constructor(private opts: { maxIndicators?: number } = {}) {}
  add(type: IndicatorType, value: string, source?: string): boolean {
    const norm = normalizeIndicator(type, value);
    if (!norm) return false;
    let set = this.sets.get(type);
    if (!set) { set = new Map(); this.sets.set(type, set); }
    if (set.has(norm)) return true;
    const max = finitePos(this.opts.maxIndicators, 1_000_000);
    if (this.total >= max) return false; // bounded; host must size/rotate feeds
    set.set(norm, { type, value: norm, source });
    this.total++;
    return true;
  }
  match(type: IndicatorType, value: string): Indicator | null {
    const norm = normalizeIndicator(type, value);
    if (!norm) return null;
    const set = this.sets.get(type);
    const exact = set?.get(norm);
    if (exact) return exact;
    if (!set && type !== "url") return null;
    if (type === "domain") {
      const parts = norm.split(".");
      for (let i = 1; i < parts.length - 1; i++) {
        const parent = set?.get(parts.slice(i).join("."));
        if (parent) return parent;
      }
    }
    if (type === "url") {
      const host = norm.split("/")[0];
      const byHost = this.match("domain", host);
      if (byHost) return byHost;
    }
    return null;
  }
  get size(): number { return this.total; }
  clear(): void { this.sets.clear(); this.total = 0; }
}

// ---------------------------------------------------------------- scanners

export interface ScanHit { scanner: string; signatureId: string; detail: string; }
export interface SignatureScanner {
  name: string;
  scan(data: Buffer): Promise<ScanHit[]> | ScanHit[];
}
/** Default scan-size bound (v0.3.1): data larger than this is an ERROR,
 *  never a silent "clean" and never an unbounded scan. Hosts scanning
 *  larger artifacts raise it explicitly or chunk with overlap. */
export const MAX_SCAN_BYTES = 64 * 1024 * 1024;
function validSignatureId(id: unknown): id is string {
  return typeof id === "string" && id.trim().length > 0 && id.length <= 256;
}
function scanBound(v: number | undefined): number {
  return Number.isFinite(v) && (v as number) > 0 ? Math.floor(v as number) : MAX_SCAN_BYTES;
}
/** Real hash-signature scanner over a host-loaded SHA-256 set (bounded).
 *  Duplicate rule (v0.3.1): re-adding the same hash+id is idempotent (true,
 *  even when full); the same hash under a DIFFERENT id is refused (false)
 *  so a feed reload can never silently re-attribute a signature. Blank ids
 *  are refused. Oversize data throws — scanWithScanners reports it errored. */
export class HashSignatureScanner implements SignatureScanner {
  readonly name = "nova-hash-signatures";
  private hashes = new Map<string, string>(); // sha256 -> signature id
  private readonly maxSignatures: number;
  readonly maxScanBytes: number;
  constructor(signatures: Iterable<{ sha256: string; id: string }> = [],
              opts: number | { maxSignatures?: number; maxScanBytes?: number } = {}) {
    this.maxSignatures = typeof opts === "number"
      ? finitePos(opts, 5_000_000) : finitePos(opts.maxSignatures, 5_000_000);
    this.maxScanBytes = typeof opts === "number" ? MAX_SCAN_BYTES : scanBound(opts.maxScanBytes);
    for (const s of signatures) this.add(s.sha256, s.id);
  }
  add(sha256: string, id: string): boolean {
    const norm = normalizeIndicator("sha256", sha256);
    if (!norm || !validSignatureId(id)) return false;
    const existing = this.hashes.get(norm);
    if (existing !== undefined) return existing === id;
    if (this.hashes.size >= this.maxSignatures) return false;
    this.hashes.set(norm, id); return true;
  }
  get size(): number { return this.hashes.size; }
  scan(data: Buffer): ScanHit[] {
    if (data.length > this.maxScanBytes)
      throw new RangeError(`nova-hash-signatures: ${data.length} bytes exceeds maxScanBytes ${this.maxScanBytes}`);
    const digest = createHash("sha256").update(data).digest("hex");
    const id = this.hashes.get(digest);
    return id ? [{ scanner: this.name, signatureId: id, detail: `sha256 ${digest}` }] : [];
  }
}
/** Real literal byte-pattern scanner. Honest limit: this is NOT YARA — no
 *  rule language, conditions, or regex. Hosts needing YARA plug a real YARA
 *  library in behind SignatureScanner. Bounded patterns/pattern size. */
export class BytePatternScanner implements SignatureScanner {
  readonly name = "nova-byte-patterns";
  private patterns: { id: string; bytes: Buffer }[] = [];
  private byId = new Map<string, Buffer>();
  private byBytes = new Set<string>(); // latin1 key: exact byte identity
  readonly maxScanBytes: number;
  constructor(patterns: Iterable<{ id: string; pattern: Buffer | string }> = [],
    private opts: { maxPatterns?: number; maxPatternBytes?: number; maxScanBytes?: number } = {}) {
    this.maxScanBytes = scanBound(opts.maxScanBytes);
    for (const p of patterns) this.add(p.id, p.pattern);
  }
  /** Duplicate rule mirrors HashSignatureScanner: same id+bytes idempotent,
   *  same id with different bytes (or same bytes under another id) refused.
   *  Pattern bytes are COPIED — later caller mutation cannot change a
   *  loaded signature. Blank ids refused. */
  add(id: string, pattern: Buffer | string): boolean {
    if (!validSignatureId(id)) return false;
    const bytes = Buffer.from(typeof pattern === "string" ? Buffer.from(pattern, "utf8") : pattern);
    const maxP = finitePos(this.opts.maxPatterns, 100_000);
    const maxB = finitePos(this.opts.maxPatternBytes, 4096);
    if (!bytes.length || bytes.length > maxB) return false;
    const existing = this.byId.get(id);
    if (existing !== undefined) return existing.equals(bytes);
    const key = bytes.toString("latin1");
    if (this.byBytes.has(key)) return false;
    if (this.patterns.length >= maxP) return false;
    this.patterns.push({ id, bytes });
    this.byId.set(id, bytes);
    this.byBytes.add(key);
    return true;
  }
  get size(): number { return this.patterns.length; }
  scan(data: Buffer): ScanHit[] {
    if (data.length > this.maxScanBytes)
      throw new RangeError(`nova-byte-patterns: ${data.length} bytes exceeds maxScanBytes ${this.maxScanBytes}`);
    const hits: ScanHit[] = [];
    for (const p of this.patterns) {
      const at = data.indexOf(p.bytes);
      if (at >= 0) hits.push({ scanner: this.name, signatureId: p.id, detail: `pattern at offset ${at}` });
    }
    return hits;
  }
}
/** Aggregate scanners honestly: a scanner that errors is reported in
 *  `errored`, and `clean` is true only when every scanner ran and found
 *  nothing — an error is never silently treated as clean. */
export async function scanWithScanners(scanners: readonly SignatureScanner[], data: Buffer,
  opts: { maxBytes?: number } = {}):
  Promise<{ hits: ScanHit[]; errored: string[]; clean: boolean; oversize: boolean }> {
  const maxBytes = scanBound(opts.maxBytes);
  if (data.length > maxBytes) {
    // Not scanned at all: every scanner is errored, clean is false. An
    // oversize artifact must never read as clean because nobody looked.
    return { hits: [], errored: scanners.map(s => s.name), clean: false, oversize: true };
  }
  const hits: ScanHit[] = [], errored: string[] = [];
  for (const s of scanners) {
    try { hits.push(...await s.scan(data)); }
    catch { errored.push(s.name); }
  }
  return { hits, errored, clean: hits.length === 0 && errored.length === 0, oversize: false };
}

// --------------------------------------------------------------- watermark

/** License/integrity watermark hook: HMAC-SHA256 over a payload (e.g.
 *  licensee + build id) with a host-held secret. Detects stripped/forged
 *  watermarks; honest limit — nothing shipped is fully copy-proof. */
export function createWatermark(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}
export function verifyWatermark(secret: string, payload: string, watermark: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(watermark ?? "")) return false;
  return timingSafeEqual(createWatermark(secret, payload), watermark.toLowerCase());
}

// ------------------------------------------------------------------ facade

export interface SecurityCapabilities {
  real: string[];
  seams: string[];
}
export function securityCapabilities(): SecurityCapabilities {
  return {
    real: [
      "rate-limiting (fail-closed, bounded)", "login lockout (exponential, fail-closed)",
      "secret redaction", "timing-safe compare", "audit hash chain",
      "auth/session token separation checks", "opaque token hash/verify",
      "IOC matching (hash/domain/ip/url/email)", "hash signature scanning",
      "literal byte-pattern scanning", "signed-update verification (Ed25519)",
      "licensing/integrity hooks", "watermark HMAC", "severity routing AI 1-6 / human 7+",
    ],
    seams: [
      "threat-intel feed fetching/subscription (host loads real feeds, honest status)",
      "YARA rule engine (host library behind SignatureScanner; byte patterns are not YARA)",
      "signature databases (host-loaded; engine ships no invented signatures)",
      "host auth/RBAC/session storage (engine provides primitives, host owns identity)",
    ],
  };
}
/** One-call security engine facade for host adapters. */
export function createSecurityEngine(opts: {
  rateLimit?: { capacity: number; refillPerSecond: number; maxKeys?: number };
  lockout?: LockoutOptions;
  auditMaxEntries?: number;
  maxIndicators?: number;
} = {}) {
  return {
    rateLimiter: new RateLimiter(opts.rateLimit ?? { capacity: 60, refillPerSecond: 1 }),
    lockout: new LockoutGuard(opts.lockout),
    audit: new AuditHashChain({ maxEntries: opts.auditMaxEntries }),
    ioc: new IocMatcher({ maxIndicators: opts.maxIndicators }),
    hashScanner: new HashSignatureScanner(),
    patternScanner: new BytePatternScanner(),
    severity: new SeverityRouter(),
    capabilities: securityCapabilities,
  };
}
export type SecurityEngine = ReturnType<typeof createSecurityEngine>;
