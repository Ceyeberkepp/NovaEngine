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

/* Interval loss fraction from cumulative RTCStats/RTCP counters
 * (v0.3.16 C parity; TS lossFractionFromStats / Go
 * LossFractionFromStats / Rust loss_fraction_from_stats). Measured
 * counters only, never invented numbers: returns 1 and writes
 * lost/(received+lost) for the interval to *loss_out, or 0 (writing
 * nothing) when the interval is empty, either counter went backwards
 * (reset), a counter is negative, or loss_out is NULL. This is loss
 * MATH only -- it does not capture audio/video or implement
 * media.audio/media.clipboard, which stay not-implemented/false. */
int nova_loss_fraction_from_stats(int64_t prev_received, int64_t prev_lost,
                                  int64_t cur_received, int64_t cur_lost,
                                  double *loss_out);

/* TURN credential shape/expiry validation (v0.3.16 C parity; TS
 * isTurnCredentialUsable / Go IsTurnCredentialUsable / Rust
 * is_turn_credential_usable). Returns 1 only when username and
 * credential are non-empty, at least one URL is present and every
 * URL starts turn:/turns:/stun:/stuns:, and expires_at_ms > now_ms.
 * Validation only -- no TURN server, capture, or Opus. */
int nova_turn_credential_usable(const char *username, const char *credential,
                                const char *const *urls, int url_count,
                                int64_t expires_at_ms, int64_t now_ms);

/* Audio/clipboard seam validation (v0.3.1): shapes fixed + consent-gated
 * now; channels themselves are NOT implemented. Direction: 0=host_to_client,
 * 1=client_to_host, 2=bidirectional (clipboard only). Audio codec is Opus
 * (caller-checked string in TS/Go/Rust; kernel takes the numeric fields).
 * Return 1 if the request is valid, 0 otherwise. Consent must be 1. */
int nova_validate_audio_request(int consent, int direction, int sample_rate_hz,
                                int channels, int max_bitrate_kbps);
int nova_validate_clipboard_request(int consent, int direction, int max_bytes);

/* Clipboard sync core + audio PCM pipeline (v0.3.16 C parity; TS/Go
 * v0.3.8, Rust v0.3.9). Real sync/packet logic, caller-owned state, no
 * allocation. This does NOT read/write an OS clipboard, capture a
 * microphone, or encode Opus -- host/platform pieces, still not
 * implemented, so media.audio/media.clipboard stay not-implemented in
 * the handshake and capability reporting stays false. Session id and
 * format strings are caller-checked (kernel takes numeric fields, same
 * as the seam validation above); every other gate and reason string
 * matches TS/Go/Rust. Origin: 0=host, 1=client. Direction as above. */

/* FNV-1a 32-bit over the bytes (echo suppression only, not a security
 * hash); identical to TS clipboardTextHash / Go / Rust. Writes the
 * 8-hex form + NUL to out_hex when non-NULL (needs 9 bytes). */
uint32_t nova_clipboard_text_hash(const unsigned char *data, size_t len,
                                  char *out_hex);

typedef struct {
    int direction;      /* 0 host_to_client, 1 client_to_host, 2 bidirectional */
    int local_origin;   /* 0 host, 1 client */
    int max_bytes;
    uint64_t seq;
    uint64_t last_remote_seq;
    uint32_t last_hash;
    int has_last_hash;
    int initialized;
} nova_clipboard_sync;

/* 1 on a valid consent/direction/size/origin gate, 0 otherwise
 * (reason_out, may be NULL, gets "invalid_clipboard_request"). */
int nova_clipboard_sync_init(nova_clipboard_sync *sync, int consent,
                             int direction, int max_bytes, int local_origin,
                             const char **reason_out);
/* Offer local text: 1 + seq/hash out on a new message; 0 with reason
 * clipboard_direction_denied / clipboard_too_large /
 * clipboard_unchanged / invalid_clipboard_text (NULL data, len>0). */
int nova_clipboard_offer_local(nova_clipboard_sync *sync,
                               const unsigned char *text, size_t len,
                               uint64_t *seq_out, char *hash_hex_out,
                               const char **reason_out);
/* Accept a peer message: 1 + seq out when the host may apply the text;
 * 0 with reason invalid_clipboard_message / clipboard_wrong_origin /
 * clipboard_direction_denied / clipboard_too_large (incl. byte_length
 * mismatch) / clipboard_hash_mismatch / clipboard_stale /
 * clipboard_echo. hash_hex is the message's claimed 8-hex hash. */
int nova_clipboard_accept_remote(nova_clipboard_sync *sync, int origin,
                                 uint64_t seq, const unsigned char *text,
                                 size_t len, size_t byte_length,
                                 const char *hash_hex,
                                 const char **reason_out);

/* Exact PCM16 byte count for one frame (10/20/40/60 ms), 0 unsupported. */
size_t nova_expected_pcm_bytes(int sample_rate_hz, int channels, int frame_ms);

typedef struct {
    int sample_rate_hz;
    int channels;
    uint64_t seq;
    int initialized;
} nova_audio_packetizer;

typedef struct {
    uint64_t seq;
    int64_t timestamp_ms;
    int frame_ms;
    int sample_rate_hz;
    int channels;
    int encoded; /* always 0: raw PCM16LE, NOT Opus */
    double rms_dbfs; /* -inf for digital silence */
    double peak;     /* 0..1 */
    int silence;     /* rms_dbfs < -60 */
} nova_audio_packet;

/* 1 on a valid audio request gate, 0 + "invalid_audio_request". */
int nova_audio_packetizer_init(nova_audio_packetizer *packetizer, int consent,
                               int direction, int sample_rate_hz, int channels,
                               int max_bitrate_kbps, const char **reason_out);
/* Validate + sequence one host-captured PCM16 frame and meter it.
 * 1 + packet out, or 0 + "invalid_audio_frame" (wrong byte count,
 * unsupported frame_ms, negative timestamp, NULL pcm). The caller owns
 * the PCM bytes; the kernel copies nothing. */
int nova_audio_packetizer_push(nova_audio_packetizer *packetizer,
                               const unsigned char *pcm, size_t len,
                               int frame_ms, int64_t timestamp_ms,
                               nova_audio_packet *packet_out,
                               const char **reason_out);

/* Bounded in-order jitter buffer over caller-owned sequence storage
 * (capacity 1..1000, clamped like TS/Go/Rust; invalid capacity => 50
 * capped by storage). The caller maps seq -> packet; the kernel owns
 * ordering only. Duplicate/late/overflow drops are counted. */
typedef struct {
    uint64_t *seqs; /* caller storage, storage_capacity entries */
    size_t storage_capacity;
    size_t capacity;
    size_t count;
    uint64_t expected;
    int has_expected;
    uint64_t pushed;
    uint64_t dropped_duplicate;
    uint64_t dropped_late;
    uint64_t dropped_overflow;
    uint64_t popped;
} nova_audio_jitter_buffer;

int nova_audio_jitter_init(nova_audio_jitter_buffer *buffer, uint64_t *storage,
                           size_t storage_capacity, size_t capacity_packets);
/* 1 buffered, 0 + invalid_audio_packet / audio_packet_late /
 * audio_packet_duplicate / audio_jitter_overflow. */
int nova_audio_jitter_push(nova_audio_jitter_buffer *buffer, uint64_t seq,
                           const char **reason_out);
/* 1 + seq out when the next expected packet is buffered, else 0. */
int nova_audio_jitter_pop(nova_audio_jitter_buffer *buffer, uint64_t *seq_out);
/* Abandon the missing expected packet(s) up to the lowest buffered;
 * returns how many were skipped (host's explicit decision). */
uint64_t nova_audio_jitter_skip_gap(nova_audio_jitter_buffer *buffer);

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

/* ---- Handshake / capability negotiation (v0.3.16; handshake v0.3.2,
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

/* Exact-pin verification (v0.3.16): 1 only when expected_version is the
 * canonical "MAJOR.MINOR.PATCH" string of exactly this engine. The
 * handshake proves "at least the minimum"; hosts pin exact versions,
 * so a newer-but-unpinned copy refuses just like a stale one.
 * reason_out (may be NULL) receives "ok", "invalid_pin_request"
 * (NULL, range, "v" prefix, partial, whitespace, non-canonical
 * "00.3.16") or "pin_mismatch" (canonical, but not this engine) --
 * identical to TS verifyExactPin / Go VerifyExactPin / Rust
 * verify_exact_pin, pinned by conformance exactPin cases. */
int nova_verify_exact_pin(const char *expected_version,
                          char *reason_out, size_t reason_out_cap);

/* ---- SHA-256 + audit-chain hash (v0.3.16) ----
 * The last conformance step the C kernel lacked: auditChain was
 * asserted in TS/Go/Rust only because C had no SHA-256. Semantics
 * mirror TS auditEntryHash / Go AuditEntryHash / Rust
 * audit_entry_hash exactly: SHA-256 hex of
 * "prevHash|seq|tsMs|actor|action|details" (UTF-8). No allocation;
 * caller owns the 65-byte hex output (64 hex + NUL). */
#define NOVA_SHA256_HEX_LEN 64
/* SHA-256 of data[0..len) as lowercase hex. data may be NULL only
 * when len is 0. Returns 1 on success, 0 on NULL out / NULL data
 * with non-zero len (nothing written). */
int nova_sha256_hex(const unsigned char *data, size_t len, char out[65]);
/* Audit entry hash. prev_hash/actor/action/details must be non-NULL
 * (empty strings allowed, matching TS String() coercion of "");
 * seq/ts_ms are formatted as plain decimal, same as TS/Go/Rust.
 * Returns 1 on success, 0 on any NULL (nothing written). Details
 * must already be secret-redacted by the caller, exactly as the
 * TS AuditHashChain redacts before hashing. */
int nova_audit_entry_hash(int64_t seq, int64_t ts_ms, const char *actor,
                          const char *action, const char *details,
                          const char *prev_hash, char out[65]);
/* Genesis prev-hash: 64 zeros, same as AUDIT_GENESIS_HASH. */
extern const char NOVA_AUDIT_GENESIS_HASH[65];

/* Signed-update version/rollout gates (mirror src/updates.ts; manifest
 * Ed25519 signature verification stays host/TS). compare: *out >0 if a>b,
 * <0 if a<b, 0 equal; leading v stripped, segments split on . and -,
 * non-numeric = 0. bucket: SHA-256("app:version:install_id") first 4
 * bytes BE mod 100. in_rollout: percent >=100 always 1, <=0 always 0.
 * Return 1 on success, 0 on NULL input/out (nothing written). */
int nova_compare_versions(const char *a, const char *b, int *out);
int nova_rollout_bucket(const char *install_id, const char *app,
                        const char *version, int *out);
int nova_in_rollout(const char *install_id, const char *app,
                    const char *version, int rollout_percent, int *out);

/* Safe redirect (mirror src/network.ts safeRedirectPath): 1 only for a
 * same-origin absolute path a browser cannot reinterpret as
 * protocol-relative/off-origin. nova_safe_redirect_path writes the
 * input when safe, else the fallback when safe, else "/"; returns 1
 * on success, 0 on NULL out / too-small buffer (nothing written).
 * NULL input/fallback are treated as unsafe, never dereferenced. */
int nova_is_safe_redirect_path(const char *input);
int nova_safe_redirect_path(const char *input, const char *fallback,
                            char *out, size_t out_cap);

const char *nova_kernel_version(void);

#ifdef __cplusplus
}
#endif
#endif
