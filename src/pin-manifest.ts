// Nova Engine machine-readable app re-pin manifest (v0.3.4).
//
// Why: docs/PIN-MANIFEST.md states the re-pin contract in prose; hosts
// and workers kept having to re-read it by eye. pin-manifest.json at the
// repo root is the same contract as data — exact pin, handshake minimum,
// required/optional capabilities, honest re-pin status per consumer, the
// not-implemented set, and SHA-256 source checksums — and this validator
// fails closed on any manifest that would let a host claim more than the
// engine implements (a range pin, media.audio/media.clipboard required,
// an excluded app present, a missing/invalid checksum, a "re-pinned"
// status with no commit proving it).
//
// Semantics mirror native/go/pin_manifest.go (NexusRMM media swap is the
// first re-pin and it is Go); conformance/vectors.json pinManifest cases
// are asserted identically by the TS and Go suites. Rust/C do not parse
// the manifest — it is host re-pin tooling, not a hot path, and neither
// ships a JSON parser. Proprietary; see LICENSE. Not for Nexus
// Workspace/NovaNexus — it has its own engine and must never appear as
// a consumer here.
import {
  ENGINE_VERSION,
  ENGINE_CAPABILITIES,
  ENGINE_NOT_IMPLEMENTED_CAPABILITIES,
} from "./handshake.js";

export const PIN_MANIFEST_SCHEMA_VERSION = 1;
export const MAX_PIN_MANIFEST_APPS = 32;
export const MAX_PIN_MANIFEST_CAPABILITIES = 64;

/** Consumers that must never appear: own engine, permanently excluded. */
export const PIN_MANIFEST_EXCLUDED = ["Nexus Workspace", "NovaNexus"] as const;

/** Source files whose SHA-256 the manifest must carry, so a vendored
 *  copy can be verified before it is trusted. pin-manifest.json itself
 *  and docs/PIN-MANIFEST.md are excluded (a file cannot checksum
 *  itself); test files are excluded. */
export const PIN_MANIFEST_CHECKSUM_PATHS = [
  "LICENSE",
  "conformance/vectors.json",
  "native/c/nova_kernel.c",
  "native/c/nova_kernel.h",
  "native/go/handshake.go",
  "native/go/media.go",
  "native/go/nova.go",
  "native/go/pin_manifest.go",
  "native/go/redact.go",
  "native/go/security_engine.go",
  "native/rust/Cargo.toml",
  "native/rust/nova_engine_ffi.h",
  "native/rust/src/bin/nova-bench.rs",
  "native/rust/src/cache.rs",
  "native/rust/src/ffi.rs",
  "native/rust/src/handshake.rs",
  "native/rust/src/lib.rs",
  "native/rust/src/media.rs",
  "native/rust/src/security.rs",
  "native/rust/src/security_engine.rs",
  "native/rust/src/smart.rs",
  "package.json",
  "src/cache.ts",
  "src/handshake.ts",
  "src/health.ts",
  "src/index.ts",
  "src/licensing.ts",
  "src/media.ts",
  "src/metrics.ts",
  "src/network.ts",
  "src/pin-manifest.ts",
  "src/pipeline.ts",
  "src/resilience.ts",
  "src/scheduler.ts",
  "src/security-engine.ts",
  "src/security.ts",
  "src/smart.ts",
  "src/updates.ts",
] as const;

export type PinManifestStatus = "not-repinned" | "not-bound" | "re-pinned";

export interface PinManifestApp {
  /** Unique consumer id, e.g. "nexusrmm-media" vs "nexusrmm-ts". */
  consumer: string;
  app: string;
  language: "typescript" | "go" | "rust" | "c";
  /** Re-pin order, 1-based and strictly increasing. NexusRMM media = 1. */
  order: number;
  /** Exact engine version pin. Ranges (^, ~, >=, *) are refused. */
  pin: string;
  handshakeMinVersion: string;
  requiredCapabilities: string[];
  /** May name not-implemented capabilities (media.audio/clipboard):
   *  asked optionally they are reported unavailable, never granted. */
  optionalCapabilities: string[];
  status: PinManifestStatus;
  /** Required iff status is "re-pinned": the host merge commit that
   *  landed the pin. No commit, no claim. */
  pinCommit?: string;
}

export interface PinManifest {
  schemaVersion: number;
  engineVersion: string;
  excluded: string[];
  notImplementedCapabilities: string[];
  apps: PinManifestApp[];
  sourceChecksums: Record<string, string>;
}

export type PinManifestReason =
  | "ok"
  | "invalid_manifest"
  | "unsupported_schema_version"
  | "engine_version_mismatch"
  | "excluded_list_mismatch"
  | "not_implemented_mismatch"
  | "too_many_apps"
  | "invalid_app_entry"
  | "excluded_app_present"
  | "duplicate_app"
  | "invalid_repin_order"
  | "non_exact_pin"
  | "handshake_version_mismatch"
  | "too_many_capabilities"
  | "duplicate_capability"
  | "required_capability_not_implemented"
  | "unknown_required_capability"
  | "unknown_optional_capability"
  | "optional_overlaps_required"
  | "invalid_status"
  | "missing_checksum"
  | "unknown_checksum_path"
  | "invalid_checksum";

export interface PinManifestResult {
  ok: boolean;
  reason: PinManifestReason;
  /** Offending consumer / capability / path, when one can be named. */
  offending: string | null;
}

const LANGUAGES = new Set(["typescript", "go", "rust", "c"]);
const STATUSES = new Set(["not-repinned", "not-bound", "re-pinned"]);
const EXACT_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT_HEX = /^[0-9a-f]{40}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isBoundedString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 128;
}
function normalizeName(v: string): string {
  return v.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Validate a parsed pin-manifest.json against this engine build.
 *  Pure and fail-closed: anything malformed, oversized, ranged,
 *  excluded, duplicated, capability-dishonest, or checksum-incomplete
 *  is refused with a named reason. It verifies the manifest's shape
 *  and honesty; verifying that checksum VALUES match a vendored tree
 *  is the host's step (hash the files, compare) — the shipped
 *  manifest's values are asserted against this tree in the test suite. */
export function validatePinManifest(input: unknown): PinManifestResult {
  const fail = (reason: PinManifestReason, offending: string | null = null): PinManifestResult =>
    ({ ok: false, reason, offending });

  if (!isRecord(input)) return fail("invalid_manifest");
  if (input.schemaVersion !== PIN_MANIFEST_SCHEMA_VERSION)
    return fail("unsupported_schema_version");
  if (input.engineVersion !== ENGINE_VERSION)
    return fail("engine_version_mismatch",
      typeof input.engineVersion === "string" ? input.engineVersion : null);

  const excluded = input.excluded;
  if (!Array.isArray(excluded)
      || excluded.length !== PIN_MANIFEST_EXCLUDED.length
      || !PIN_MANIFEST_EXCLUDED.every((name) => excluded.includes(name)))
    return fail("excluded_list_mismatch");

  const notImplemented = input.notImplementedCapabilities;
  if (!Array.isArray(notImplemented)
      || notImplemented.length !== ENGINE_NOT_IMPLEMENTED_CAPABILITIES.length
      || !ENGINE_NOT_IMPLEMENTED_CAPABILITIES.every((c) => notImplemented.includes(c)))
    return fail("not_implemented_mismatch");

  const apps = input.apps;
  if (!Array.isArray(apps) || apps.length === 0) return fail("invalid_manifest");
  if (apps.length > MAX_PIN_MANIFEST_APPS) return fail("too_many_apps");

  const implemented = new Set<string>(ENGINE_CAPABILITIES);
  const notImpl = new Set<string>(ENGINE_NOT_IMPLEMENTED_CAPABILITIES);
  const excludedNorm = new Set(PIN_MANIFEST_EXCLUDED.map(normalizeName));
  const seenConsumers = new Set<string>();
  const seenAppLanguage = new Set<string>();
  let expectedOrder = 1;

  for (const entry of apps) {
    if (!isRecord(entry)) return fail("invalid_app_entry");
    const { consumer, app, language, order, pin, handshakeMinVersion,
      requiredCapabilities, optionalCapabilities, status, pinCommit } = entry;
    if (!isBoundedString(consumer) || !isBoundedString(app)
        || typeof language !== "string" || !LANGUAGES.has(language))
      return fail("invalid_app_entry", isBoundedString(consumer) ? consumer : null);
    if (excludedNorm.has(normalizeName(app)) || excludedNorm.has(normalizeName(consumer)))
      return fail("excluded_app_present", consumer);
    if (seenConsumers.has(consumer) || seenAppLanguage.has(`${app}\0${language}`))
      return fail("duplicate_app", consumer);
    seenConsumers.add(consumer);
    seenAppLanguage.add(`${app}\0${language}`);
    if (order !== expectedOrder) return fail("invalid_repin_order", consumer);
    expectedOrder++;
    if (typeof pin !== "string" || !EXACT_VERSION.test(pin) || pin !== ENGINE_VERSION)
      return fail("non_exact_pin", consumer);
    if (handshakeMinVersion !== ENGINE_VERSION)
      return fail("handshake_version_mismatch", consumer);
    if (!Array.isArray(requiredCapabilities) || !Array.isArray(optionalCapabilities))
      return fail("invalid_app_entry", consumer);
    if (requiredCapabilities.length + optionalCapabilities.length
        > MAX_PIN_MANIFEST_CAPABILITIES)
      return fail("too_many_capabilities", consumer);
    const required = new Set<string>();
    for (const cap of requiredCapabilities) {
      if (!isBoundedString(cap)) return fail("unknown_required_capability", consumer);
      if (required.has(cap)) return fail("duplicate_capability", cap);
      required.add(cap);
      if (notImpl.has(cap)) return fail("required_capability_not_implemented", cap);
      if (!implemented.has(cap)) return fail("unknown_required_capability", cap);
    }
    const optional = new Set<string>();
    for (const cap of optionalCapabilities) {
      if (!isBoundedString(cap)) return fail("unknown_optional_capability", consumer);
      if (optional.has(cap)) return fail("duplicate_capability", cap);
      optional.add(cap);
      if (required.has(cap)) return fail("optional_overlaps_required", cap);
      if (!implemented.has(cap) && !notImpl.has(cap))
        return fail("unknown_optional_capability", cap);
    }
    if (typeof status !== "string" || !STATUSES.has(status))
      return fail("invalid_status", consumer);
    if (status === "re-pinned"
        && (typeof pinCommit !== "string" || !COMMIT_HEX.test(pinCommit)))
      return fail("invalid_status", consumer);
    if (status !== "re-pinned" && pinCommit !== undefined)
      return fail("invalid_status", consumer);
  }

  const checksums = input.sourceChecksums;
  if (!isRecord(checksums)) return fail("missing_checksum");
  const expectedPaths = new Set<string>(PIN_MANIFEST_CHECKSUM_PATHS);
  for (const path of Object.keys(checksums))
    if (!expectedPaths.has(path)) return fail("unknown_checksum_path", path);
  for (const path of PIN_MANIFEST_CHECKSUM_PATHS) {
    const value = checksums[path];
    if (value === undefined) return fail("missing_checksum", path);
    if (typeof value !== "string" || !SHA256_HEX.test(value))
      return fail("invalid_checksum", path);
  }

  return { ok: true, reason: "ok", offending: null };
}
