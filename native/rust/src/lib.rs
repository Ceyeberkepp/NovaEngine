//! Nova Engine — native hot paths (Rust).
//!
//! Proprietary. See `../../LICENSE`. Not for Nexus Workspace / NovaNexus
//! (it has its own engine).
//!
//! This crate ports only the CPU-bound primitives of `@cyverax/nova-engine`
//! where native code makes a measured difference (see `docs/NATIVE.md` for
//! same-host numbers): EWMA anomaly detection, token-bucket rate limiting,
//! secret redaction, TTL/LRU cache, severity routing, disposition learning,
//! and constant-time comparison. I/O and policy primitives (pipeline,
//! scheduler, resilience, network origin, licensing hooks)
//! stay in TypeScript; signed-update version/rollout gates are pure math
//! and ported (v0.3.16), manifest signature verification stays host/TS — porting them would add surface without a measured win.
//!
//! Semantics mirror the TypeScript implementations, including defaults
//! (alpha 0.1, warmup 20, z-threshold 3; AI severity 1–6, human 7+), except
//! where noted: the rate limiter is strictly bounded at max_keys and
//! fail-closed for new keys when full (only fully-refilled buckets evict).

pub mod cache;
pub mod media;
pub mod security_engine;
pub mod ffi;
pub mod handshake;
pub mod security;
pub mod smart;

pub use cache::{CacheStats, NovaCache};
pub use security::{redact_secrets, timing_safe_equal, RateLimiter};
pub use media::{is_turn_credential_usable, report_media_capabilities, scale_bgra, scaled_geometry, validate_audio_channel_request, validate_clipboard_sync_request, AudioChannelRequest, BitrateController, ClipboardSyncRequest, FramePacer, TurnCredential, Geometry, LatestFrameSlot, MediaCapabilities, MAX_CLIPBOARD_BYTES, MAX_FRAME_BYTES, MAX_FRAME_DIMENSION};
pub use security_engine::{verify_audit_chain, AuditHashChain, BytePatternScanner, HashSignatureScanner, IndicatorType, IocMatcher, LockoutGuard, LockoutOptions, LockoutState, MAX_SCAN_BYTES};
pub use smart::{BaselineAnomaly, DispositionLearner, Observation, Route, SeverityDecision, SeverityRouter};

pub const NOVA_ENGINE_VERSION: &str = "0.3.16";
pub use handshake::{engine_hello, negotiate_handshake, verify_exact_pin, EngineHello, ExactPinResult, HandshakeRequest, HandshakeResult, UnavailableOptionalCapability, ENGINE_CAPABILITIES, ENGINE_NOT_IMPLEMENTED_CAPABILITIES, MAX_OPTIONAL_CAPABILITIES, MAX_REQUIRED_CAPABILITIES};

/// Compare semver-ish versions (mirrors TS `compareVersions`): >0 if a>b,
/// <0 if a<b, 0 if equal. Leading `v` stripped; segments split on `.`/`-`;
/// non-numeric segments count as 0.
pub fn compare_versions(a: &str, b: &str) -> i64 {
    fn parts(v: &str) -> Vec<i64> {
        v.strip_prefix('v').unwrap_or(v)
            .split(|c| c == '.' || c == '-')
            .map(|x| x.parse::<i64>().unwrap_or(0))
            .collect()
    }
    let (pa, pb) = (parts(a), parts(b));
    for i in 0..pa.len().max(pb.len()) {
        let d = pa.get(i).copied().unwrap_or(0) - pb.get(i).copied().unwrap_or(0);
        if d != 0 { return d; }
    }
    0
}

/// Deterministic staged-rollout bucket 0-99 (mirrors TS `inRollout`):
/// SHA-256("app:version:install_id") first 4 bytes BE mod 100.
pub fn rollout_bucket(install_id: &str, app: &str, version: &str) -> u32 {
    let h = security_engine::sha256(format!("{app}:{version}:{install_id}").as_bytes());
    u32::from_be_bytes([h[0], h[1], h[2], h[3]]) % 100
}

/// Whether the install is inside the rollout percent (0-100).
pub fn in_rollout(install_id: &str, app: &str, version: &str, rollout_percent: i64) -> bool {
    if rollout_percent >= 100 { return true; }
    if rollout_percent <= 0 { return false; }
    (rollout_bucket(install_id, app, version) as i64) < rollout_percent
}

/// True only for a same-origin absolute path a browser cannot
/// reinterpret as protocol-relative/off-origin (mirrors TS
/// `isSafeRedirectPath`): rejects //host, backslash anywhere,
/// whitespace/control anywhere, encoded slash/backslash/control
/// as the first segment.
pub fn is_safe_redirect_path(input: &str) -> bool {
    let b = input.as_bytes();
    if b.is_empty() || b.len() > 8192 || b[0] != b'/' { return false; }
    if b.len() > 1 && b[1] == b'/' { return false; }
    if b.iter().any(|&c| c == b'\\' || c <= 0x20 || c == 0x7f) { return false; }
    if b.len() >= 4 && b[1] == b'%' {
        let enc = input[2..4].to_ascii_lowercase();
        if ["2f", "5c", "09", "0a", "0d", "20"].contains(&enc.as_str()) { return false; }
    }
    true
}

/// Safe post-login redirect (mirrors TS `safeRedirectPath`); an
/// unsafe fallback is itself refused and "/" is used instead.
pub fn safe_redirect_path(input: Option<&str>, fallback: &str) -> String {
    if let Some(s) = input { if is_safe_redirect_path(s) { return s.to_string(); } }
    if is_safe_redirect_path(fallback) { fallback.to_string() } else { "/".to_string() }
}

#[cfg(test)]
mod update_rollout_tests {
    use super::{compare_versions, in_rollout, rollout_bucket};
    #[test]
    fn conformance_update_rollout() {
        assert!(compare_versions("0.10.0", "0.9.9") > 0);
        assert_eq!(compare_versions("v1.2.3", "1.2.3"), 0);
        assert_eq!(compare_versions("1.0.0-beta", "1.0.0"), 0);
        assert!(compare_versions("0.3.12", "0.3.16") < 0);
        assert_eq!(rollout_bucket("i1", "app", "1.0.0"), 48);
        assert_eq!(rollout_bucket("install-1", "NexusRMM", "0.1.67"), 4);
        assert_eq!(rollout_bucket("install-42", "HorusSupport", "0.50.0"), 41);
        assert!(!in_rollout("i1", "app", "1.0.0", 48));
        assert!(in_rollout("i1", "app", "1.0.0", 49));
        assert!(!in_rollout("i1", "app", "1.0.0", 0));
        assert!(in_rollout("i1", "app", "1.0.0", 100));
    }
    #[test]
    fn conformance_safe_redirect() {
        use super::{is_safe_redirect_path, safe_redirect_path};
        assert!(is_safe_redirect_path("/dashboard?next=%2Fhome"));
        assert!(!is_safe_redirect_path("//evil.example"));
        assert!(!is_safe_redirect_path("/\\evil.example"));
        assert!(!is_safe_redirect_path("/\t/evil.example"));
        assert!(!is_safe_redirect_path("/%2fevil.example"));
        assert!(!is_safe_redirect_path("/%5Cevil.example"));
        assert_eq!(safe_redirect_path(Some("//evil.example"), "/home"), "/home");
        assert_eq!(safe_redirect_path(None, "//evil.example"), "/");
        assert_eq!(safe_redirect_path(Some("/ok"), "/home"), "/ok");
    }
}

