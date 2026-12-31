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
//! scheduler, resilience, network origin, signed updates, licensing hooks)
//! stay in TypeScript — porting them would add surface without a measured win.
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
pub use media::{report_media_capabilities, scale_bgra, scaled_geometry, validate_audio_channel_request, validate_clipboard_sync_request, AudioChannelRequest, BitrateController, ClipboardSyncRequest, FramePacer, Geometry, LatestFrameSlot, MediaCapabilities, MAX_CLIPBOARD_BYTES, MAX_FRAME_BYTES, MAX_FRAME_DIMENSION};
pub use security_engine::{verify_audit_chain, AuditHashChain, BytePatternScanner, HashSignatureScanner, IndicatorType, IocMatcher, LockoutGuard, LockoutOptions, LockoutState, MAX_SCAN_BYTES};
pub use smart::{BaselineAnomaly, DispositionLearner, Observation, Route, SeverityDecision, SeverityRouter};

pub const NOVA_ENGINE_VERSION: &str = "0.3.12";
pub use handshake::{engine_hello, negotiate_handshake, verify_exact_pin, EngineHello, ExactPinResult, HandshakeRequest, HandshakeResult, UnavailableOptionalCapability, ENGINE_CAPABILITIES, ENGINE_NOT_IMPLEMENTED_CAPABILITIES, MAX_OPTIONAL_CAPABILITIES, MAX_REQUIRED_CAPABILITIES};
