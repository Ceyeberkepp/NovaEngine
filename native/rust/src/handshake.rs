//! Nova Engine handshake / capability negotiation (v0.5.0; handshake
//! introduced v0.3.2, optional capabilities v0.3.3) — Rust mirror
//! of `src/handshake.ts`. Semantics identical in TS/Go/Rust/C and pinned
//! by `conformance/vectors.json`, asserted in all four test suites.
//!
//! A host adapter negotiates before trusting a pinned engine copy: major
//! version must match, the host minimum must not be newer than the
//! engine, and every required capability must be implemented. Unknown
//! names and known-but-not-implemented names (`media.audio`,
//! `media.clipboard`, `media.hardware_encode`, feed/YARA/signature-DB
//! seams) fail closed with distinct reasons. Proprietary; see
//! `../../LICENSE`. Not for Nexus Workspace/NovaNexus.

use crate::NOVA_ENGINE_VERSION;

/// Canonical implemented capability set, in canonical order: negotiated
/// sets are reported in this order.
pub const ENGINE_CAPABILITIES: &[&str] = &[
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
];

/// Known capability names the engine does NOT implement. Requiring one
/// fails with `capability_not_implemented`. Audio/clipboard stay here
/// until implemented and proven on a real machine; feeds/YARA/signature
/// databases are host-loaded seams, not engine capabilities.
pub const ENGINE_NOT_IMPLEMENTED_CAPABILITIES: &[&str] = &[
    "media.audio",
    "media.clipboard",
    "media.hardware_encode",
    "security.threat_intel_feeds",
    "security.yara",
    "security.signature_databases",
    "ai.bundled_model",
    "ai.speculative_decoding",
];

/// Bound on a handshake request, fail-closed. Required + optional
/// combined are bound by the same limit.
pub const MAX_REQUIRED_CAPABILITIES: usize = 64;
pub const MAX_OPTIONAL_CAPABILITIES: usize = 64;

#[derive(Debug, Clone, Default)]
pub struct HandshakeRequest {
    /// "MAJOR.MINOR.PATCH"; `None` accepts any version of the engine
    /// major. Major must match exactly; minimum must not be newer.
    pub min_version: Option<String>,
    pub required_capabilities: Vec<String>,
    /// Granted when implemented; not-implemented (`media.audio`,
    /// `media.clipboard`, ...) and unknown names are reported
    /// unavailable with a reason, never granted, and do not fail the
    /// handshake (v0.3.3).
    pub optional_capabilities: Vec<String>,
}

/// One optional capability that was not granted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnavailableOptionalCapability {
    pub capability: String,
    pub reason: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandshakeResult {
    pub ok: bool,
    pub reason: &'static str,
    /// Version actually loaded, present even on failure.
    pub engine_version: &'static str,
    /// Granted capabilities, canonical order, de-duplicated. Empty
    /// unless `ok`.
    pub negotiated_capabilities: Vec<&'static str>,
    /// Optional names not granted, first-request order, de-duplicated.
    /// Empty on failure.
    pub unavailable_optional_capabilities: Vec<UnavailableOptionalCapability>,
    pub offending_capability: Option<String>,
}

fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let mut parts = [0u64; 3];
    let mut split = v.split('.');
    for slot in parts.iter_mut() {
        let p = split.next()?;
        if p.is_empty() || p.len() > 9 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *slot = p.parse().ok()?;
    }
    if split.next().is_some() {
        return None;
    }
    Some((parts[0], parts[1], parts[2]))
}

/// Negotiate a host handshake. Fails closed on a malformed version
/// request, major mismatch, a minimum newer than the engine, an
/// oversized requirement list, an unknown required capability, or a
/// not-implemented one. Never grants an unimplemented capability.
pub fn negotiate_handshake(request: &HandshakeRequest) -> HandshakeResult {
    let fail = |reason: &'static str, offending: Option<String>| HandshakeResult {
        ok: false,
        reason,
        engine_version: NOVA_ENGINE_VERSION,
        negotiated_capabilities: Vec::new(),
        unavailable_optional_capabilities: Vec::new(),
        offending_capability: offending,
    };
    let engine = parse_version(NOVA_ENGINE_VERSION).expect("engine version constant parses");
    if let Some(min) = &request.min_version {
        let min = match parse_version(min) {
            Some(m) => m,
            None => return fail("invalid_version_request", None),
        };
        if min.0 != engine.0 {
            return fail("version_major_mismatch", None);
        }
        if min.1 > engine.1 || (min.1 == engine.1 && min.2 > engine.2) {
            return fail("engine_too_old", None);
        }
    }
    if request.required_capabilities.len() > MAX_REQUIRED_CAPABILITIES
        || request.optional_capabilities.len() > MAX_OPTIONAL_CAPABILITIES
        || request.required_capabilities.len() + request.optional_capabilities.len()
            > MAX_REQUIRED_CAPABILITIES
    {
        return fail("too_many_required_capabilities", None);
    }
    let mut granted: Vec<&'static str> = Vec::new();
    for cap in &request.required_capabilities {
        if cap.is_empty() || cap.len() > 128 {
            return fail("unknown_required_capability", Some(cap.clone()));
        }
        if ENGINE_NOT_IMPLEMENTED_CAPABILITIES.contains(&cap.as_str()) {
            return fail("capability_not_implemented", Some(cap.clone()));
        }
        match ENGINE_CAPABILITIES.iter().find(|c| **c == cap.as_str()) {
            Some(c) => {
                if !granted.contains(c) {
                    granted.push(c);
                }
            }
            None => return fail("unknown_required_capability", Some(cap.clone())),
        }
    }
    let mut unavailable: Vec<UnavailableOptionalCapability> = Vec::new();
    for cap in &request.optional_capabilities {
        if granted.iter().any(|c| *c == cap.as_str()) {
            continue;
        }
        if let Some(c) = ENGINE_CAPABILITIES.iter().find(|c| **c == cap.as_str()) {
            granted.push(c);
            continue;
        }
        if unavailable.iter().any(|u| &u.capability == cap) {
            continue;
        }
        let reason = if !cap.is_empty()
            && cap.len() <= 128
            && ENGINE_NOT_IMPLEMENTED_CAPABILITIES.contains(&cap.as_str())
        {
            "capability_not_implemented"
        } else {
            "unknown_optional_capability"
        };
        unavailable.push(UnavailableOptionalCapability {
            capability: cap.clone(),
            reason,
        });
    }
    granted.sort_by_key(|c| ENGINE_CAPABILITIES.iter().position(|x| x == c).unwrap_or(usize::MAX));
    HandshakeResult {
        ok: true,
        reason: "ok",
        engine_version: NOVA_ENGINE_VERSION,
        negotiated_capabilities: granted,
        unavailable_optional_capabilities: unavailable,
        offending_capability: None,
    }
}

/// Startup hello a host logs/surfaces verbatim. Audio/clipboard appear
/// only under `not_implemented`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineHello {
    pub engine: &'static str,
    pub version: &'static str,
    pub capabilities: &'static [&'static str],
    pub not_implemented: &'static [&'static str],
}

pub fn engine_hello() -> EngineHello {
    EngineHello {
        engine: "nova-engine",
        version: NOVA_ENGINE_VERSION,
        capabilities: ENGINE_CAPABILITIES,
        not_implemented: ENGINE_NOT_IMPLEMENTED_CAPABILITIES,
    }
}

/// Exact-pin verification outcome (v0.5.0).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExactPinResult {
    pub ok: bool,
    pub reason: &'static str,
    /// Version actually loaded, present even on failure.
    pub engine_version: &'static str,
    pub expected_version: String,
}

/// Verify the loaded engine is EXACTLY the pinned version (v0.5.0).
/// The handshake proves "at least the minimum"; hosts pin exact
/// versions (`docs/PIN-MANIFEST.md`), so a newer-but-unpinned copy is
/// just as wrong as a stale one and must refuse at startup.
/// Fail-closed: a range ("^0.5.0"), a "v" prefix, a partial version,
/// surrounding whitespace, or a non-canonical form ("00.5.0") is
/// `invalid_pin_request`; a canonical version that is not this engine
/// is `pin_mismatch`. Identical in TS/Go/C, pinned by conformance
/// exactPin cases.
pub fn verify_exact_pin(expected_version: &str) -> ExactPinResult {
    let canonical = parse_version(expected_version)
        .map(|(major, minor, patch)| format!("{major}.{minor}.{patch}"));
    if canonical.as_deref() != Some(expected_version) {
        return ExactPinResult {
            ok: false,
            reason: "invalid_pin_request",
            engine_version: NOVA_ENGINE_VERSION,
            expected_version: expected_version.to_string(),
        };
    }
    if expected_version != NOVA_ENGINE_VERSION {
        return ExactPinResult {
            ok: false,
            reason: "pin_mismatch",
            engine_version: NOVA_ENGINE_VERSION,
            expected_version: expected_version.to_string(),
        };
    }
    ExactPinResult {
        ok: true,
        reason: "ok",
        engine_version: NOVA_ENGINE_VERSION,
        expected_version: expected_version.to_string(),
    }
}
