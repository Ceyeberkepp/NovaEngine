// Nova Engine handshake / capability negotiation (v0.5.0; handshake
// introduced v0.3.2, optional capabilities v0.3.3).
//
// Why: apps re-pin the engine deliberately, one at a time. Before a host
// adapter trusts a pinned copy it must prove the copy is the version and
// capability set it was built against — a stale vendored copy or a wrong
// pin must fail closed at startup, never silently degrade (e.g. a host
// believing audio exists when the engine reports audio_not_implemented).
//
// Semantics are identical in TypeScript, Go (native/go/handshake.go),
// Rust (native/rust/src/handshake.rs) and C (native/c nova_handshake_*),
// and are pinned by conformance/vectors.json, asserted in all four test
// suites. Proprietary; see LICENSE. Not for Nexus Workspace/NovaNexus —
// it has its own engine and must not integrate this package.

/** Engine version this build reports. Kept in lockstep with
 *  NOVA_ENGINE_VERSION (src/index.ts) and the Go/Rust/C constants;
 *  the conformance fixture asserts all four agree. */
export const ENGINE_VERSION = "0.5.1";

/** Capabilities this engine actually implements. A host may require any
 *  of these; negotiation succeeds only if every required capability is
 *  in this list. Order is canonical: negotiated sets are reported in
 *  this order regardless of request order. */
export const ENGINE_CAPABILITIES = [
  "core.pipeline",
  "core.cache",
  "core.scheduler",
  "core.resilience",
  "core.observability",
  "core.network",
  "core.updates",
  "core.licensing",
  "core.smart",
  "core.rate_limit",
  "media.video",
  "media.adaptive_bitrate",
  "media.frame_pacing",
  "media.turn_credentials",
  "media.signaling_validation",
  "media.sfu",
  "media.nova_signaling",
  "media.nova_relay",
  "media.data_channel",
  "security.lockout",
  "security.audit_chain",
  "security.tokens",
  "security.ioc_matcher",
  "security.scanners",
  "security.watermark",
  "security.redaction",
  "ai.agentic_core",
  "ai.automation",
  "ai.hardware_tiering",
  "ai.disk_spill",
] as const;
export type EngineCapability = (typeof ENGINE_CAPABILITIES)[number];

/** Known capability names the engine does NOT implement. Requiring one
 *  fails negotiation with capability_not_implemented (distinct from an
 *  unknown name, which fails with unknown_required_capability) so a host
 *  can tell "engine too old / feature not built" from "typo". Audio and
 *  clipboard stay here until implemented and proven on a real machine;
 *  their request shapes are validated (src/media.ts) but the channels
 *  report audio_not_implemented / clipboard_not_implemented. Threat-intel
 *  feeds, a YARA engine, and signature databases are host-loaded seams,
 *  not engine capabilities, and are listed so no host mistakes the seam
 *  for a shipped feature. */
export const ENGINE_NOT_IMPLEMENTED_CAPABILITIES = [
  "media.audio",
  "media.clipboard",
  "media.hardware_encode",
  "security.threat_intel_feeds",
  "security.yara",
  "security.signature_databases",
  "ai.bundled_model",
  "ai.speculative_decoding",
] as const;

/** Bound on a handshake request: more required capabilities than this is
 *  refused fail-closed (the real set above is far smaller). Required +
 *  optional combined are bound by the same limit. */
export const MAX_REQUIRED_CAPABILITIES = 64;
export const MAX_OPTIONAL_CAPABILITIES = 64;

export interface HandshakeRequest {
  /** Minimum engine version the host was built against, "MAJOR.MINOR.PATCH".
   *  Major must match the engine major exactly; the minimum must not be
   *  newer than the engine. Omit to accept any version of this major. */
  minVersion?: string;
  /** Capabilities the host requires. Every one must be implemented. */
  requiredCapabilities?: readonly string[];
  /** Capabilities the host would use if present (v0.3.3). Implemented
   *  ones are granted; known-but-not-implemented (media.audio,
   *  media.clipboard, ...) and unknown ones are reported in
   *  unavailableOptionalCapabilities with a reason and never granted —
   *  they do not fail the handshake. This is how a host re-pins
   *  honestly: require media.video, ask optionally for audio/clipboard,
   *  surface "unavailable" verbatim instead of claiming them. */
  optionalCapabilities?: readonly string[];
}

export interface UnavailableOptionalCapability {
  /** The name asked for, or null when it was not a string. */
  capability: string | null;
  reason: "capability_not_implemented" | "unknown_optional_capability";
}

export type HandshakeReason =
  | "ok"
  | "invalid_version_request"
  | "version_major_mismatch"
  | "engine_too_old"
  | "too_many_required_capabilities"
  | "unknown_required_capability"
  | "capability_not_implemented"
  | "unknown_optional_capability";

export interface HandshakeResult {
  ok: boolean;
  reason: HandshakeReason;
  /** Version this engine reports, always present (even on failure) so a
   *  host can log exactly which pin it actually loaded. */
  engineVersion: string;
  /** Required + granted optional capabilities, in canonical
   *  ENGINE_CAPABILITIES order, de-duplicated. Empty unless ok. */
  negotiatedCapabilities: string[];
  /** Optional capabilities NOT granted, each with its reason, in
   *  first-request order, de-duplicated. Empty on failure (negotiation
   *  never happened) and when every optional was granted. */
  unavailableOptionalCapabilities: UnavailableOptionalCapability[];
  /** The offending capability name on capability failures, else null. */
  offendingCapability: string | null;
}

function parseVersion(v: unknown): [number, number, number] | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(v);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Negotiate a host handshake against this engine. Fails closed on a
 *  malformed version request, a major-version mismatch, a minimum newer
 *  than the engine, an oversized requirement list, an unknown required
 *  capability, or a required capability that is not implemented
 *  (media.audio / media.clipboard included). Never grants a capability
 *  the engine does not implement. */
export function negotiateHandshake(request: HandshakeRequest = {}): HandshakeResult {
  const fail = (reason: HandshakeReason, offendingCapability: string | null = null): HandshakeResult =>
    ({ ok: false, reason, engineVersion: ENGINE_VERSION, negotiatedCapabilities: [],
       unavailableOptionalCapabilities: [], offendingCapability });

  const engine = parseVersion(ENGINE_VERSION)!;
  if (request.minVersion !== undefined) {
    const min = parseVersion(request.minVersion);
    if (!min) return fail("invalid_version_request");
    if (min[0] !== engine[0]) return fail("version_major_mismatch");
    if (min[1] > engine[1] || (min[1] === engine[1] && min[2] > engine[2]))
      return fail("engine_too_old");
  }

  const required = request.requiredCapabilities ?? [];
  if (!Array.isArray(required)) return fail("unknown_required_capability");
  const optional = request.optionalCapabilities ?? [];
  if (!Array.isArray(optional)) return fail("unknown_optional_capability");
  if (required.length > MAX_REQUIRED_CAPABILITIES
      || optional.length > MAX_OPTIONAL_CAPABILITIES
      || required.length + optional.length > MAX_REQUIRED_CAPABILITIES)
    return fail("too_many_required_capabilities");

  const implemented = new Set<string>(ENGINE_CAPABILITIES);
  const notImplemented = new Set<string>(ENGINE_NOT_IMPLEMENTED_CAPABILITIES);
  const granted = new Set<string>();
  for (const cap of required) {
    if (typeof cap !== "string" || cap.length === 0 || cap.length > 128)
      return fail("unknown_required_capability", typeof cap === "string" ? cap : null);
    if (notImplemented.has(cap)) return fail("capability_not_implemented", cap);
    if (!implemented.has(cap)) return fail("unknown_required_capability", cap);
    granted.add(cap);
  }

  const unavailable: UnavailableOptionalCapability[] = [];
  const unavailableSeen = new Set<string | null>();
  for (const cap of optional) {
    if (typeof cap === "string" && granted.has(cap)) continue;
    if (typeof cap === "string" && implemented.has(cap)) { granted.add(cap); continue; }
    const name = typeof cap === "string" ? cap : null;
    if (unavailableSeen.has(name)) continue;
    unavailableSeen.add(name);
    unavailable.push({
      capability: name,
      reason: typeof cap === "string" && cap.length > 0 && cap.length <= 128
          && notImplemented.has(cap)
        ? "capability_not_implemented" : "unknown_optional_capability",
    });
  }

  return {
    ok: true,
    reason: "ok",
    engineVersion: ENGINE_VERSION,
    negotiatedCapabilities: ENGINE_CAPABILITIES.filter((c) => granted.has(c)),
    unavailableOptionalCapabilities: unavailable,
    offendingCapability: null,
  };
}

/** The hello a host adapter logs/surfaces at startup: exact engine
 *  version plus the full implemented and not-implemented capability
 *  lists, verbatim. Audio/clipboard appear only under notImplemented. */
/** Exact-pin verification result (v0.5.0). */
export type ExactPinReason = "ok" | "invalid_pin_request" | "pin_mismatch";
export interface ExactPinResult {
  ok: boolean;
  reason: ExactPinReason;
  /** Version actually loaded, always present. */
  engineVersion: string;
  /** The expected pin as presented, or null when it was not a string. */
  expectedVersion: string | null;
}

/** Verify the loaded engine is EXACTLY the pinned version (v0.5.0).
 *  The handshake proves "at least the minimum"; hosts pin exact
 *  versions (docs/PIN-MANIFEST.md), so a newer-but-unpinned copy is
 *  just as wrong as a stale one and must refuse at startup instead of
 *  silently running unreviewed code. Fail-closed: a range ("^0.5.0"),
 *  a "v" prefix, a partial version, surrounding whitespace, or a
 *  non-canonical form ("00.5.0") is invalid_pin_request; a canonical
 *  version that is not this engine is pin_mismatch. Semantics are
 *  identical in Go (VerifyExactPin), Rust (verify_exact_pin) and C
 *  (nova_verify_exact_pin), pinned by conformance exactPin cases. */
export function verifyExactPin(expectedVersion: unknown): ExactPinResult {
  const presented = typeof expectedVersion === "string" ? expectedVersion : null;
  const parsed = parseVersion(expectedVersion);
  if (!parsed || presented !== parsed.join("."))
    return { ok: false, reason: "invalid_pin_request",
             engineVersion: ENGINE_VERSION, expectedVersion: presented };
  if (presented !== ENGINE_VERSION)
    return { ok: false, reason: "pin_mismatch",
             engineVersion: ENGINE_VERSION, expectedVersion: presented };
  return { ok: true, reason: "ok",
           engineVersion: ENGINE_VERSION, expectedVersion: presented };
}

export function engineHello(): {
  engine: string;
  version: string;
  capabilities: string[];
  notImplemented: string[];
} {
  return {
    engine: "nova-engine",
    version: ENGINE_VERSION,
    capabilities: [...ENGINE_CAPABILITIES],
    notImplemented: [...ENGINE_NOT_IMPLEMENTED_CAPABILITIES],
  };
}
