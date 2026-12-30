// @cyverax/nova-engine — shared core for Cyverax Nova apps.
// EXCLUDED by Gustavo's direction: Nexus Workspace / NovaNexus has its own
// engine and must not integrate this package.
export const NOVA_ENGINE_VERSION = "0.3.4";
export { BoundedPipeline, QueueFullError, PipelineClosedError, type PipelineOptions, type PipelineStats, type BackpressurePolicy } from "./pipeline.js";
export { NovaCache, type CacheOptions } from "./cache.js";
export { NovaScheduler, parseCron, nextCronRun, type ScheduledTask, type ScheduleOptions, type CronExpr } from "./scheduler.js";
export { withRetry, CircuitBreaker, CircuitOpenError, type RetryOptions, type BreakerOptions, type BreakerState } from "./resilience.js";
export { MetricsRegistry, noopMetrics, type MetricsSink, type HistogramSnapshot } from "./metrics.js";
export { BaselineAnomaly, DispositionLearner, SeverityRouter, type SeverityDecision } from "./smart.js";
export { RateLimiter, validate, ValidationError, timingSafeEqual, redactSecrets, SecretValue } from "./security.js";
export { jsonLogger, loggerTracer, noopTracer, HealthRegistry, withFallback, type Logger, type LogLevel, type Tracer, type Span, type HealthStatus, type HealthReport, type HealthCheckResult } from "./health.js";
export { verifyManifestSignature, canonicalManifestBytes, sha256Hex, verifyArtifactHash, compareVersions, inRollout, decideUpdate, type UpdateManifest, type UpdateDecision } from "./updates.js";
export { DeviceCapGuard, verifyIntegrity, type LicenseState, type LicenseProvider, type IntegrityManifest } from "./licensing.js";
export { resolvePublicOrigin, clientIp, sessionCookieOptions, serializeCookie, safeRedirectPath, absoluteUrl, websocketUrl, isAllowedOrigin, type ProxyConfig, type RequestLike, type PublicOrigin, type CookieOptions } from "./network.js";
export { scaledGeometry, scaleBGRA, BitrateController, lossFractionFromStats, FramePacer, LatestFrameSlot, softwareX264Backend, reportMediaCapabilities, isTurnCredentialUsable, validateSignalingMessage, unimplementedAudioChannel, unimplementedClipboardChannel, validateAudioChannelRequest, validateClipboardSyncRequest, createMediaEngine, MAX_FRAME_DIMENSION, MAX_FRAME_BYTES, MAX_CLIPBOARD_BYTES, type FrameGeometry, type RtpStatsSample, type EncoderBackend, type MediaCapabilities, type TurnCredential, type SignalingMessage, type SignalingMessageType, type AudioChannel, type ClipboardChannel, type MediaEngine, type MediaDirection, type AudioChannelRequest, type ClipboardSyncRequest, type MediaRequestValidation } from "./media.js";
export { LockoutGuard, AuditHashChain, verifyAuditChain, auditEntryHash, AUDIT_GENESIS_HASH, validateTokenClaims, sessionStillValid, generateOpaqueToken, hashOpaqueToken, verifyOpaqueToken, normalizeIndicator, IocMatcher, HashSignatureScanner, BytePatternScanner, scanWithScanners, MAX_SCAN_BYTES, createWatermark, verifyWatermark, securityCapabilities, createSecurityEngine, type LockoutOptions, type LockoutState, type AuditEntry, type TokenKind, type TokenClaims, type IndicatorType, type Indicator, type ScanHit, type SignatureScanner, type SecurityCapabilities, type SecurityEngine } from "./security-engine.js";
export { ENGINE_VERSION, ENGINE_CAPABILITIES, ENGINE_NOT_IMPLEMENTED_CAPABILITIES, MAX_REQUIRED_CAPABILITIES, MAX_OPTIONAL_CAPABILITIES, negotiateHandshake, engineHello, type EngineCapability, type HandshakeRequest, type HandshakeResult, type HandshakeReason, type UnavailableOptionalCapability } from "./handshake.js";
export { PIN_MANIFEST_SCHEMA_VERSION, MAX_PIN_MANIFEST_APPS, MAX_PIN_MANIFEST_CAPABILITIES, PIN_MANIFEST_EXCLUDED, PIN_MANIFEST_CHECKSUM_PATHS, validatePinManifest, type PinManifest, type PinManifestApp, type PinManifestStatus, type PinManifestReason, type PinManifestResult } from "./pin-manifest.js";
