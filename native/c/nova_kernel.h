/* Nova Engine — C kernel primitives.
 * Proprietary; see ../../LICENSE. Not for Nexus Workspace/NovaNexus.
 *
 * Kernel-level only: caller resolves keys to series/buckets (hash maps are
 * the Rust/Go layer's job). No allocation except nova_redact_secrets, which
 * uses two scratch buffers internally. Semantics mirror src/smart.ts and
 * src/security.ts (alpha/warmup/z defaults are caller's choice; Gustavo's
 * severity rule is AI 1-6, human 7+). */
#ifndef NOVA_KERNEL_H
#define NOVA_KERNEL_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    double mean;
    double variance;
    uint64_t count;
} nova_ewma;

/* Observe value; returns 1 if anomaly, 0 if not, -1 on NULL state.
 * Zero-initialize state; first call seeds mean. Verdict is computed before
 * folding the value into the baseline. z_score_out may be NULL. */
int nova_ewma_observe(nova_ewma *state, double value, double alpha,
                      uint64_t warmup, double z_threshold, double *z_score_out);

typedef struct {
    double tokens;
    int64_t updated_at_ms;
    int initialized;
} nova_token_bucket;

/* Token bucket step. Returns 1 if allowed (consumes cost), 0 if denied,
 * -1 on NULL bucket. First call initializes to full capacity.
 *
 * STATELESS / CALLER-OWNED STORAGE: this kernel keeps no key map and does
 * no eviction — the caller resolves each key to its bucket and owns the
 * table. That makes the table policy the caller's security responsibility,
 * and it must match the TS/Rust/Go limiters: bound the table (maxKeys);
 * when full, evict ONLY a bucket that has fully refilled by now (see
 * nova_token_bucket_fully_refilled) — recreating it later yields the same
 * full bucket, so eviction gains an attacker nothing. If no bucket is
 * fully refilled, DENY the new key (fail-closed). Never evict, zero, or
 * reinitialize a depleted bucket to make room: that resets that client's
 * spent quota to full, and a fresh-key flood could flush any victim. */
int nova_token_bucket_allow(nova_token_bucket *bucket, double capacity,
                            double refill_per_second, double cost, int64_t now_ms);

/* 1 if the bucket has fully refilled by now_ms (or is uninitialized, i.e.
 * still full) and is therefore safe to evict/reuse for a different key
 * without resetting anyone's quota; 0 if it still holds spent quota, or on
 * NULL/invalid config. Does not mutate the bucket. */
int nova_token_bucket_fully_refilled(const nova_token_bucket *bucket,
                                     double capacity,
                                     double refill_per_second, int64_t now_ms);

/* Constant-time compare; 1 = equal, 0 = not equal / NULL. Length mismatch
 * is the caller's check (same contract as TS/Rust/Go versions). */
int nova_timing_safe_equal(const unsigned char *a, const unsigned char *b, size_t len);

/* Severity routing; 1 = AI tier, 0 = human tier. */
int nova_severity_route_ai(double severity, double confidence,
                           double ai_max, double min_confidence);

/* Redact obvious secrets (Bearer tokens, password=/token=/api_key= style
 * assignments, sk-/ghp_/github_pat_/xox[baprs]- prefixed tokens) mirroring
 * the TypeScript redactSecrets patterns and pass order.
 * Writes NUL-terminated result to out; returns length, or -1 on NULL /
 * insufficient out_cap. */
long nova_redact_secrets(const char *in, char *out, size_t out_cap);

/* ---- Nova Media Engine kernel steps (v0.3.0, bounds v0.3.1) ---- */

/* Hard frame bounds, same constants as TS/Go/Rust. */
#define NOVA_MAX_FRAME_DIMENSION 16384
#define NOVA_MAX_FRAME_BYTES (256u * 1024u * 1024u)
#define NOVA_MAX_CLIPBOARD_BYTES 262144
#define NOVA_MAX_SCAN_BYTES (64u * 1024u * 1024u)

/* Fit (w,h) within max_width (<=0 => 1920), aspect preserved, even
 * dimensions, never upscale. Writes out_w/out_h; 0 on invalid input. */
int nova_scaled_geometry(int w, int h, int max_width, int *out_w, int *out_h);

/* Box-downscale packed BGRA src (src_w x src_h) into caller-owned dst
 * (dst_w x dst_h, dst_w*dst_h*4 bytes). Same-size copies. 0 ok, -1 bad. */
int nova_scale_bgra(const unsigned char *src, int src_w, int src_h,
                    unsigned char *dst, int dst_w, int dst_h);

/* AIMD adaptive-bitrate step: loss>0.10 cut 30%, >0.02 cut 15%,
 * <=0.001 probe +10%, else hold; clamped [min_kbps,max_kbps].
 * Stateless: caller owns cooldown (see TS/Go/Rust BitrateController). */
int nova_aimd_next_kbps(int target_kbps, double loss, int min_kbps, int max_kbps);

/* Audio/clipboard seam validation (v0.3.1): shapes fixed + consent-gated
 * now; channels themselves are NOT implemented. Direction: 0=host_to_client,
 * 1=client_to_host, 2=bidirectional (clipboard only). Audio codec is Opus
 * (caller-checked string in TS/Go/Rust; kernel takes the numeric fields).
 * Return 1 if the request is valid, 0 otherwise. Consent must be 1. */
int nova_validate_audio_request(int consent, int direction, int sample_rate_hz,
                                int channels, int max_bitrate_kbps);
int nova_validate_clipboard_request(int consent, int direction, int max_bytes);

/* ---- Nova Security Engine kernel steps (v0.3.0) ---- */

typedef struct {
    int64_t failures;
    int64_t locked_until_ms;
    int64_t last_failure_ms;
    int64_t lock_episodes;
} nova_lockout;

/* Record one failure on caller-resolved state (zero-initialize). Returns
 * lock duration ms if this failure locks (or remaining ms if already
 * locked), 0 if not locked, -1 on NULL/invalid config. Caller owns the
 * bounded key table with the same eviction rule as the token bucket:
 * evict only aged-out unlocked entries, else deny new keys fail-closed. */
int64_t nova_lockout_record_failure(nova_lockout *state, int64_t max_failures,
                                    int64_t base_lock_ms, int64_t max_lock_ms,
                                    int64_t failure_window_ms, int64_t now_ms);

/* 1 if locked at now_ms (retry_after_ms_out may be NULL), else 0. */
int nova_lockout_is_locked(const nova_lockout *state, int64_t now_ms,
                           int64_t *retry_after_ms_out);

/* Literal byte-pattern search (signature scanning step; NOT YARA).
 * Returns offset of first match, -1 if absent/invalid. */
long nova_pattern_find(const unsigned char *data, size_t data_len,
                       const unsigned char *pattern, size_t pattern_len);

/* Scan-size guard (v0.3.1): 1 if data_len is within max_bytes (0 => the
 * NOVA_MAX_SCAN_BYTES default), else 0. Oversize must be reported as an
 * error by the caller, never as clean. */
int nova_scan_size_ok(size_t data_len, size_t max_bytes);

/* ---- Handshake / capability negotiation (v0.3.7; handshake v0.3.2,
 * optional capabilities v0.3.3) ----
 * Mirror of src/handshake.ts (identical TS/Go/Rust/C semantics, pinned
 * by conformance/vectors.json). A host negotiates before trusting a
 * pinned engine copy; every failure is fail-closed. Audio/clipboard are
 * known-but-not-implemented: requiring them refuses with
 * "capability_not_implemented", never a silent grant. */
#define NOVA_MAX_REQUIRED_CAPABILITIES 64
#define NOVA_MAX_OPTIONAL_CAPABILITIES 64
/* One optional capability that was not granted (v0.3.3). capability
 * points at the caller's string (NULL for a NULL entry); reason is a
 * static string: "capability_not_implemented" or
 * "unknown_optional_capability". */
typedef struct {
    const char *capability;
    const char *reason;
} nova_unavailable_capability;
size_t nova_capability_count(void);
const char *nova_capability_name(size_t index); /* NULL out of range */
size_t nova_not_implemented_capability_count(void);
const char *nova_not_implemented_capability_name(size_t index);
/* min_version: "MAJOR.MINOR.PATCH" or NULL for any version of this
 * major. required: array of capability name strings (may be NULL when
 * required_count is 0). Returns 1 on ok, 0 on refusal; reason_out (may
 * be NULL) receives the same reason string as TS/Go/Rust, and
 * *offending_out (may be NULL) the offending capability or NULL. */
int nova_negotiate_handshake(const char *min_version,
                             const char *const *required,
                             size_t required_count,
                             char *reason_out, size_t reason_out_cap,
                             const char **offending_out);
/* Extended handshake (v0.3.3): optional capabilities are granted when
 * implemented; not-implemented (media.audio / media.clipboard / ...)
 * and unknown names are reported in unavailable_out (caller buffer,
 * may be NULL when unavailable_cap is 0) in first-request order,
 * de-duplicated, never granted, and do not fail the handshake.
 * *unavailable_count_out (may be NULL) receives the TOTAL unavailable
 * count even when it exceeds unavailable_cap (only the first
 * unavailable_cap entries are written), so truncation is never silent.
 * On refusal the count is 0. Required + optional combined > 64 fails
 * "too_many_required_capabilities"; a NULL optional array with a
 * non-zero count fails "unknown_optional_capability". */
int nova_negotiate_handshake_ex(const char *min_version,
                                const char *const *required,
                                size_t required_count,
                                const char *const *optional,
                                size_t optional_count,
                                char *reason_out, size_t reason_out_cap,
                                const char **offending_out,
                                nova_unavailable_capability *unavailable_out,
                                size_t unavailable_cap,
                                size_t *unavailable_count_out);

/* Exact-pin verification (v0.3.7): 1 only when expected_version is the
 * canonical "MAJOR.MINOR.PATCH" string of exactly this engine. The
 * handshake proves "at least the minimum"; hosts pin exact versions,
 * so a newer-but-unpinned copy refuses just like a stale one.
 * reason_out (may be NULL) receives "ok", "invalid_pin_request"
 * (NULL, range, "v" prefix, partial, whitespace, non-canonical
 * "00.3.7") or "pin_mismatch" (canonical, but not this engine) --
 * identical to TS verifyExactPin / Go VerifyExactPin / Rust
 * verify_exact_pin, pinned by conformance exactPin cases. */
int nova_verify_exact_pin(const char *expected_version,
                          char *reason_out, size_t reason_out_cap);

const char *nova_kernel_version(void);

#ifdef __cplusplus
}
#endif
#endif
