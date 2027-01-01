/* Nova Engine C kernel — see nova_kernel.h. Proprietary. */
#include "nova_kernel.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>


const char *nova_kernel_version(void) { return "0.5.0"; }

int nova_ewma_observe(nova_ewma *s, double value, double alpha,
                      uint64_t warmup, double z_threshold, double *z_score_out) {
    if (!s) return -1;
    if (s->count == 0) {
        s->mean = value;
        s->variance = 0.0;
    }
    double std_dev = sqrt(s->variance);
    double z = std_dev > 0.0 ? fabs(value - s->mean) / std_dev : 0.0;
    if (z_score_out) *z_score_out = z;
    int anomaly = (s->count >= warmup && z >= z_threshold) ? 1 : 0;
    double delta = value - s->mean;
    s->mean += alpha * delta;
    s->variance = (1.0 - alpha) * (s->variance + alpha * delta * delta);
    s->count++;
    return anomaly;
}

int nova_token_bucket_allow(nova_token_bucket *b, double capacity,
                            double refill_per_second, double cost, int64_t now_ms) {
    if (!b) return -1;
    if (!isfinite(capacity) || capacity <= 0.0 || !isfinite(refill_per_second) ||
        refill_per_second < 0.0 || !isfinite(cost) || cost <= 0.0) return 0;
    if (!b->initialized) {
        b->tokens = capacity;
        b->updated_at_ms = now_ms;
        b->initialized = 1;
    }
    double elapsed_s = (double)(now_ms - b->updated_at_ms) / 1000.0;
    if (elapsed_s > 0.0) {
        b->tokens += elapsed_s * refill_per_second;
        if (b->tokens > capacity) b->tokens = capacity;
        b->updated_at_ms = now_ms;
    }
    if (b->tokens > capacity) b->tokens = capacity;
    if (b->tokens >= cost) {
        b->tokens -= cost;
        return 1;
    }
    return 0;
}

int nova_token_bucket_fully_refilled(const nova_token_bucket *b, double capacity,
                                     double refill_per_second, int64_t now_ms) {
    if (!b || !isfinite(capacity) || capacity <= 0.0 ||
        !isfinite(refill_per_second) || refill_per_second < 0.0) return 0;
    if (!b->initialized) return 1; /* never spent: still a full bucket */
    double elapsed_s = (double)(now_ms - b->updated_at_ms) / 1000.0;
    if (elapsed_s < 0.0) elapsed_s = 0.0;
    return (b->tokens + elapsed_s * refill_per_second >= capacity - 1e-9) ? 1 : 0;
}

int nova_timing_safe_equal(const unsigned char *a, const unsigned char *b, size_t len) {
    if (!a || !b) return 0;
    volatile unsigned char diff = 0;
    for (size_t i = 0; i < len; i++) diff |= (unsigned char)(a[i] ^ b[i]);
    return diff == 0 ? 1 : 0;
}

int nova_severity_route_ai(double severity, double confidence,
                           double ai_max, double min_confidence) {
    if (!isfinite(severity) || severity > ai_max || confidence < min_confidence) return 0;
    return 1;
}

/* ---- redaction: three passes mirroring the TS regexes, in order ---- */

static int is_word(unsigned char c) { return isalnum(c) || c == '_'; }
static int boundary_before(const unsigned char *s, size_t i) { return i == 0 || !is_word(s[i - 1]); }

/* Case-insensitive ASCII prefix match; returns end index or 0. */
static size_t match_ci(const unsigned char *s, size_t len, size_t i, const char *pat) {
    size_t plen = strlen(pat);
    if (i + plen > len) return 0;
    for (size_t j = 0; j < plen; j++)
        if (tolower(s[i + j]) != tolower((unsigned char)pat[j])) return 0;
    return i + plen;
}

typedef struct {
    char *buf;
    size_t len;
    size_t cap;
    int overflow;
} writer;

static void w_put(writer *w, const char *src, size_t n) {
    if (w->len + n >= w->cap) {
        w->overflow = 1;
        return;
    }
    memcpy(w->buf + w->len, src, n);
    w->len += n;
}
static void w_str(writer *w, const char *src) { w_put(w, src, strlen(src)); }

/* Pass 1: \bBearer\s+[A-Za-z0-9._~+/=-]+ -> [REDACTED] (case-sensitive) */
static void pass_bearer(const char *in, writer *w) {
    const unsigned char *s = (const unsigned char *)in;
    size_t len = strlen(in), i = 0, copied = 0;
    while (i < len) {
        if (boundary_before(s, i) && i + 6 <= len && memcmp(s + i, "Bearer", 6) == 0) {
            size_t j = i + 6, ws = j;
            while (j < len && isspace(s[j])) j++;
            if (j > ws) {
                size_t tok = j;
                while (j < len && (isalnum(s[j]) || strchr("._~+/=-", s[j]))) j++;
                if (j > tok) {
                    w_put(w, in + copied, i - copied);
                    w_str(w, "[REDACTED]");
                    i = copied = j;
                    continue;
                }
            }
        }
        i++;
    }
    w_put(w, in + copied, len - copied);
}

/* Match key=value at i; on success returns 1 and sets sep/val_end. */
static int match_key_value(const unsigned char *s, size_t len, size_t i,
                           size_t *sep_out, size_t *val_end_out) {
    /* First-char dispatch: at most two candidate keys per position. */
    const char *candidates[2] = {NULL, NULL};
    switch (tolower(s[i])) {
        case 'a': candidates[0] = "authorization"; break;
        case 'p': candidates[0] = "password"; candidates[1] = "passwd"; break;
        case 's': candidates[0] = "secret"; break;
        case 'c': candidates[0] = "cookie"; break;
        case 't': candidates[0] = "token"; break;
        default: break;
    }
    size_t key_end = 0;
    for (int k = 0; k < 2 && candidates[k] && !key_end; k++) {
        size_t end = match_ci(s, len, i, candidates[k]);
        if (end && (end >= len || !is_word(s[end]))) key_end = end;
    }
    if (!key_end) { /* api[_-]?key */
        size_t end = match_ci(s, len, i, "api");
        if (end) {
            if (end < len && (s[end] == '_' || s[end] == '-')) end++;
            size_t end2 = match_ci(s, len, end, "key");
            if (end2 && (end2 >= len || !is_word(s[end2]))) key_end = end2;
        }
    }
    if (!key_end) return 0;
    size_t j = key_end;
    while (j < len && isspace(s[j])) j++;
    if (j >= len || (s[j] != ':' && s[j] != '=')) return 0;
    *sep_out = j;
    j++;
    while (j < len && isspace(s[j])) j++;
    size_t val_start = j;
    while (j < len && !isspace(s[j])) j++;
    if (j == val_start) return 0;
    *val_end_out = j;
    return 1;
}

/* Pass 2: \b(password|...|api[_-]?key|...)\b\s*[:=]\s*\S+ -> key=[REDACTED] */
static void pass_key_values(const char *in, writer *w) {
    const unsigned char *s = (const unsigned char *)in;
    size_t len = strlen(in), i = 0, copied = 0;
    while (i < len) {
        size_t sep = 0, val_end = 0;
        if (boundary_before(s, i) && isalpha(s[i]) && match_key_value(s, len, i, &sep, &val_end)) {
            w_put(w, in + copied, sep - copied);
            w_str(w, "=[REDACTED]");
            i = copied = val_end;
            continue;
        }
        i++;
    }
    w_put(w, in + copied, len - copied);
}

/* Pass 3: \b(sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b */
static size_t match_prefixed(const unsigned char *s, size_t len, size_t i) {
    static const char *prefixes[] = {"github_pat", "xoxb", "xoxa", "xoxp", "xoxr", "xoxs", "ghp", "sk", "pk"};
    size_t prefix_end = 0;
    for (size_t k = 0; k < sizeof(prefixes) / sizeof(prefixes[0]); k++) {
        size_t plen = strlen(prefixes[k]);
        if (i + plen <= len && memcmp(s + i, prefixes[k], plen) == 0) {
            prefix_end = i + plen;
            break;
        }
    }
    if (!prefix_end) return 0;
    size_t j = prefix_end;
    if (j >= len || (s[j] != '-' && s[j] != '_')) return 0;
    j++;
    size_t body_start = j;
    while (j < len && (isalnum(s[j]) || s[j] == '_' || s[j] == '-')) j++;
    size_t end = j;
    while (end > body_start && s[end - 1] == '-') end--; /* trailing \b */
    return (end - body_start >= 8) ? end : 0;
}

static void pass_prefixed(const char *in, writer *w) {
    const unsigned char *s = (const unsigned char *)in;
    size_t len = strlen(in), i = 0, copied = 0;
    while (i < len) {
        size_t end = 0;
        if (boundary_before(s, i) && isalpha(s[i])) end = match_prefixed(s, len, i);
        if (end) {
            w_put(w, in + copied, i - copied);
            w_str(w, "[REDACTED]");
            i = copied = end;
            continue;
        }
        i++;
    }
    w_put(w, in + copied, len - copied);
}

long nova_redact_secrets(const char *in, char *out, size_t out_cap) {
    if (!in || !out || out_cap == 0) return -1;
    size_t len = strlen(in);
    /* Worst growth: "token=a " (8) -> "token=[REDACTED] " (17); 3x is safe. */
    size_t cap = len * 3 + 64;
    /* Stack scratch for typical log lines; heap only for large inputs. */
    char stack_a[6208], stack_b[6208];
    char *a = cap <= sizeof(stack_a) ? stack_a : malloc(cap);
    char *b = cap <= sizeof(stack_b) ? stack_b : malloc(cap);
    if (!a || !b) {
        if (a != stack_a) free(a);
        if (b != stack_b) free(b);
        return -1;
    }
    writer w = {a, 0, cap, 0};
    pass_bearer(in, &w);
    a[w.len] = '\0';
    writer w2 = {b, 0, cap, w.overflow};
    pass_key_values(a, &w2);
    b[w2.len] = '\0';
    writer w3 = {a, 0, cap, w2.overflow};
    pass_prefixed(b, &w3);
    a[w3.len] = '\0';
    long result = -1;
    if (!w3.overflow && w3.len + 1 <= out_cap) {
        memcpy(out, a, w3.len + 1);
        result = (long)w3.len;
    }
    if (a != stack_a) free(a);
    if (b != stack_b) free(b);
    return result;
}

/* ---- Nova Media Engine kernel steps (v0.3.0) ---- */

int nova_scaled_geometry(int w, int h, int max_width, int *out_w, int *out_h) {
    if (w <= 0 || h <= 0 || w > NOVA_MAX_FRAME_DIMENSION ||
        h > NOVA_MAX_FRAME_DIMENSION || !out_w || !out_h) return -1;
    if (max_width <= 0) max_width = 1920;
    if (max_width > NOVA_MAX_FRAME_DIMENSION) max_width = NOVA_MAX_FRAME_DIMENSION;
    int ow = w, oh = h;
    if (w > max_width) {
        ow = max_width;
        oh = (int)((int64_t)h * max_width / w);
    }
    ow &= ~1;
    oh &= ~1;
    if (ow < 2) ow = 2;
    if (oh < 2) oh = 2;
    *out_w = ow;
    *out_h = oh;
    return 0;
}

int nova_scale_bgra(const unsigned char *src, int src_w, int src_h,
                    unsigned char *dst, int dst_w, int dst_h) {
    if (!src || !dst || src_w <= 0 || src_h <= 0 || dst_w <= 0 || dst_h <= 0 ||
        src_w > NOVA_MAX_FRAME_DIMENSION || src_h > NOVA_MAX_FRAME_DIMENSION ||
        dst_w > NOVA_MAX_FRAME_DIMENSION || dst_h > NOVA_MAX_FRAME_DIMENSION ||
        (int64_t)src_w * src_h * 4 > (int64_t)NOVA_MAX_FRAME_BYTES ||
        (int64_t)dst_w * dst_h * 4 > (int64_t)NOVA_MAX_FRAME_BYTES) return -1;
    if (dst_w == src_w && dst_h == src_h) {
        memcpy(dst, src, (size_t)src_w * (size_t)src_h * 4);
        return 0;
    }
    for (int y = 0; y < dst_h; y++) {
        int y0 = (int)((int64_t)y * src_h / dst_h);
        int y1 = (int)(((int64_t)y + 1) * src_h / dst_h);
        if (y1 <= y0) y1 = y0 + 1;
        for (int x = 0; x < dst_w; x++) {
            int x0 = (int)((int64_t)x * src_w / dst_w);
            int x1 = (int)(((int64_t)x + 1) * src_w / dst_w);
            if (x1 <= x0) x1 = x0 + 1;
            uint64_t b = 0, g = 0, r = 0, a = 0, n = 0;
            for (int sy = y0; sy < y1; sy++) {
                size_t row = (size_t)sy * (size_t)src_w * 4;
                for (int sx = x0; sx < x1; sx++) {
                    size_t i = row + (size_t)sx * 4;
                    b += src[i]; g += src[i + 1]; r += src[i + 2]; a += src[i + 3]; n++;
                }
            }
            size_t o = ((size_t)y * (size_t)dst_w + (size_t)x) * 4;
            dst[o] = (unsigned char)(b / n);
            dst[o + 1] = (unsigned char)(g / n);
            dst[o + 2] = (unsigned char)(r / n);
            dst[o + 3] = (unsigned char)(a / n);
        }
    }
    return 0;
}

int nova_aimd_next_kbps(int target_kbps, double loss, int min_kbps, int max_kbps) {
    if (min_kbps <= 0) min_kbps = 300;
    if (max_kbps < min_kbps) max_kbps = 8000;
    if (target_kbps < min_kbps) target_kbps = min_kbps;
    if (target_kbps > max_kbps) target_kbps = max_kbps;
    if (!(loss >= 0.0)) return target_kbps; /* NaN/negative: hold */
    int next = target_kbps;
    if (loss > 0.10) next = target_kbps * 70 / 100;
    else if (loss > 0.02) next = target_kbps * 85 / 100;
    else if (loss <= 0.001) next = target_kbps * 110 / 100;
    if (next < min_kbps) next = min_kbps;
    if (next > max_kbps) next = max_kbps;
    return next;
}

int nova_loss_fraction_from_stats(int64_t prev_received, int64_t prev_lost,
                                  int64_t cur_received, int64_t cur_lost,
                                  double *loss_out) {
    if (!loss_out) return 0;
    if (prev_received < 0 || prev_lost < 0 ||
        cur_received < prev_received || cur_lost < prev_lost) return 0;
    /* Unsigned deltas: cur >= prev here, so no signed overflow; long
     * double keeps the total exact past 2^53 for the division. */
    uint64_t d_recv = (uint64_t)cur_received - (uint64_t)prev_received;
    uint64_t d_lost = (uint64_t)cur_lost - (uint64_t)prev_lost;
    if (d_recv == 0 && d_lost == 0) return 0;
    *loss_out = (double)((long double)d_lost /
                         ((long double)d_recv + (long double)d_lost));
    return 1;
}

int nova_turn_credential_usable(const char *username, const char *credential,
                                const char *const *urls, int url_count,
                                int64_t expires_at_ms, int64_t now_ms) {
    if (!username || !username[0] || !credential || !credential[0]) return 0;
    if (!urls || url_count <= 0 || expires_at_ms <= now_ms) return 0;
    for (int i = 0; i < url_count; i++) {
        const char *u = urls[i];
        if (!u) return 0;
        if (strncmp(u, "turn:", 5) != 0 && strncmp(u, "turns:", 6) != 0 &&
            strncmp(u, "stun:", 5) != 0 && strncmp(u, "stuns:", 6) != 0)
            return 0;
    }
    return 1;
}

/* ---- Nova Security Engine kernel steps (v0.3.0) ---- */

int64_t nova_lockout_record_failure(nova_lockout *state, int64_t max_failures,
                                    int64_t base_lock_ms, int64_t max_lock_ms,
                                    int64_t failure_window_ms, int64_t now_ms) {
    if (!state || max_failures <= 0 || base_lock_ms <= 0 || failure_window_ms <= 0) return -1;
    if (max_lock_ms < base_lock_ms) max_lock_ms = base_lock_ms;
    if (state->locked_until_ms > now_ms) return state->locked_until_ms - now_ms;
    if (now_ms - state->last_failure_ms > failure_window_ms && state->failures > 0) {
        /* Aged out: prior failures older than the window reset (fresh
         * state has failures==0 and is unaffected). */
        state->failures = 0;
    }
    state->failures += 1;
    state->last_failure_ms = now_ms;
    if (state->failures >= max_failures) {
        int64_t lock_ms = base_lock_ms;
        for (int64_t i = 0; i < state->lock_episodes && lock_ms < max_lock_ms; i++) {
            lock_ms *= 2;
            if (lock_ms > max_lock_ms) lock_ms = max_lock_ms;
        }
        state->locked_until_ms = now_ms + lock_ms;
        state->lock_episodes += 1;
        return lock_ms;
    }
    return 0;
}

int nova_lockout_is_locked(const nova_lockout *state, int64_t now_ms,
                           int64_t *retry_after_ms_out) {
    if (!state) return 0;
    if (state->locked_until_ms > now_ms) {
        if (retry_after_ms_out) *retry_after_ms_out = state->locked_until_ms - now_ms;
        return 1;
    }
    if (retry_after_ms_out) *retry_after_ms_out = 0;
    return 0;
}

long nova_pattern_find(const unsigned char *data, size_t data_len,
                       const unsigned char *pattern, size_t pattern_len) {
    if (!data || !pattern || pattern_len == 0 || pattern_len > data_len) return -1;
    for (size_t i = 0; i + pattern_len <= data_len; i++) {
        if (data[i] == pattern[0] && memcmp(data + i, pattern, pattern_len) == 0)
            return (long)i;
    }
    return -1;
}

int nova_validate_audio_request(int consent, int direction, int sample_rate_hz,
                                int channels, int max_bitrate_kbps) {
    if (consent != 1) return 0;
    if (direction != 0 && direction != 1) return 0;
    if (sample_rate_hz != 8000 && sample_rate_hz != 16000 &&
        sample_rate_hz != 24000 && sample_rate_hz != 44100 &&
        sample_rate_hz != 48000) return 0;
    if (channels != 1 && channels != 2) return 0;
    return max_bitrate_kbps >= 16 && max_bitrate_kbps <= 256;
}

int nova_validate_clipboard_request(int consent, int direction, int max_bytes) {
    if (consent != 1) return 0;
    if (direction < 0 || direction > 2) return 0;
    return max_bytes >= 1 && max_bytes <= NOVA_MAX_CLIPBOARD_BYTES;
}


/* ---- Clipboard sync core + audio PCM pipeline (v0.5.0 C parity) ----
 * Mirror of src/media.ts (v0.3.8) / native/go/media.go /
 * native/rust/src/media.rs (v0.3.9). Caller-owned state, no allocation.
 * NOT an OS clipboard, microphone capture, or Opus encoder. */

static void nova_reason(const char **reason_out, const char *reason) {
    if (reason_out) *reason_out = reason;
}

uint32_t nova_clipboard_text_hash(const unsigned char *data, size_t len,
                                  char *out_hex) {
    uint32_t hash = 0x811c9dc5u;
    if (data) {
        for (size_t i = 0; i < len; i++) {
            hash ^= data[i];
            hash *= 0x01000193u;
        }
    }
    if (out_hex) {
        static const char hex[] = "0123456789abcdef";
        uint32_t rest = hash;
        for (int i = 7; i >= 0; i--) {
            out_hex[i] = hex[rest & 0xfu];
            rest >>= 4;
        }
        out_hex[8] = '\0';
    }
    return hash;
}

static int nova_clipboard_direction_allows(int direction, int from_origin) {
    if (direction == 2) return 1;
    if (direction == 0) return from_origin == 0;
    if (direction == 1) return from_origin == 1;
    return 0;
}

int nova_clipboard_sync_init(nova_clipboard_sync *sync, int consent,
                             int direction, int max_bytes, int local_origin,
                             const char **reason_out) {
    if (!sync || !nova_validate_clipboard_request(consent, direction, max_bytes)
        || (local_origin != 0 && local_origin != 1)) {
        nova_reason(reason_out, "invalid_clipboard_request");
        return 0;
    }
    memset(sync, 0, sizeof(*sync));
    sync->direction = direction;
    sync->local_origin = local_origin;
    sync->max_bytes = max_bytes;
    sync->initialized = 1;
    nova_reason(reason_out, "ok");
    return 1;
}

int nova_clipboard_offer_local(nova_clipboard_sync *sync,
                               const unsigned char *text, size_t len,
                               uint64_t *seq_out, char *hash_hex_out,
                               const char **reason_out) {
    if (!sync || !sync->initialized || (!text && len > 0)) {
        nova_reason(reason_out, "invalid_clipboard_text");
        return 0;
    }
    if (!nova_clipboard_direction_allows(sync->direction, sync->local_origin)) {
        nova_reason(reason_out, "clipboard_direction_denied");
        return 0;
    }
    if (len > (size_t)sync->max_bytes) {
        nova_reason(reason_out, "clipboard_too_large");
        return 0;
    }
    uint32_t hash = nova_clipboard_text_hash(text, len, hash_hex_out);
    if (sync->has_last_hash && hash == sync->last_hash) {
        nova_reason(reason_out, "clipboard_unchanged");
        return 0;
    }
    sync->seq += 1;
    sync->last_hash = hash;
    sync->has_last_hash = 1;
    if (seq_out) *seq_out = sync->seq;
    nova_reason(reason_out, "ok");
    return 1;
}

int nova_clipboard_accept_remote(nova_clipboard_sync *sync, int origin,
                                 uint64_t seq, const unsigned char *text,
                                 size_t len, size_t byte_length,
                                 const char *hash_hex,
                                 const char **reason_out) {
    if (!sync || !sync->initialized || seq < 1
        || (origin != 0 && origin != 1) || (!text && len > 0) || !hash_hex) {
        nova_reason(reason_out, "invalid_clipboard_message");
        return 0;
    }
    if (origin == sync->local_origin) {
        nova_reason(reason_out, "clipboard_wrong_origin");
        return 0;
    }
    if (!nova_clipboard_direction_allows(sync->direction, origin)) {
        nova_reason(reason_out, "clipboard_direction_denied");
        return 0;
    }
    if (len > (size_t)sync->max_bytes || byte_length != len) {
        nova_reason(reason_out, "clipboard_too_large");
        return 0;
    }
    char computed[9];
    uint32_t hash = nova_clipboard_text_hash(text, len, computed);
    if (strcmp(hash_hex, computed) != 0) {
        nova_reason(reason_out, "clipboard_hash_mismatch");
        return 0;
    }
    if (seq <= sync->last_remote_seq) {
        nova_reason(reason_out, "clipboard_stale");
        return 0;
    }
    sync->last_remote_seq = seq;
    if (sync->has_last_hash && hash == sync->last_hash) {
        nova_reason(reason_out, "clipboard_echo");
        return 0;
    }
    sync->last_hash = hash;
    sync->has_last_hash = 1;
    nova_reason(reason_out, "ok");
    return 1;
}

size_t nova_expected_pcm_bytes(int sample_rate_hz, int channels, int frame_ms) {
    if (frame_ms != 10 && frame_ms != 20 && frame_ms != 40 && frame_ms != 60)
        return 0;
    if (channels != 1 && channels != 2) return 0;
    if (sample_rate_hz <= 0) return 0;
    int64_t samples_x1000 = (int64_t)sample_rate_hz * frame_ms;
    if (samples_x1000 % 1000 != 0 || samples_x1000 == 0) return 0;
    return (size_t)(samples_x1000 / 1000) * (size_t)channels * 2u;
}

int nova_audio_packetizer_init(nova_audio_packetizer *packetizer, int consent,
                               int direction, int sample_rate_hz, int channels,
                               int max_bitrate_kbps, const char **reason_out) {
    if (!packetizer
        || !nova_validate_audio_request(consent, direction, sample_rate_hz,
                                        channels, max_bitrate_kbps)) {
        nova_reason(reason_out, "invalid_audio_request");
        return 0;
    }
    memset(packetizer, 0, sizeof(*packetizer));
    packetizer->sample_rate_hz = sample_rate_hz;
    packetizer->channels = channels;
    packetizer->initialized = 1;
    nova_reason(reason_out, "ok");
    return 1;
}

int nova_audio_packetizer_push(nova_audio_packetizer *packetizer,
                               const unsigned char *pcm, size_t len,
                               int frame_ms, int64_t timestamp_ms,
                               nova_audio_packet *packet_out,
                               const char **reason_out) {
    if (!packetizer || !packetizer->initialized || !pcm || timestamp_ms < 0
        || len != nova_expected_pcm_bytes(packetizer->sample_rate_hz,
                                           packetizer->channels, frame_ms)
        || len == 0) {
        nova_reason(reason_out, "invalid_audio_frame");
        return 0;
    }
    double sum_squares = 0.0;
    double peak = 0.0;
    size_t samples = len / 2;
    for (size_t i = 0; i + 1 < len; i += 2) {
        int v = (int)pcm[i] | ((int)pcm[i + 1] << 8);
        if (v >= 0x8000) v -= 0x10000;
        double normalized = v / 32768.0;
        sum_squares += normalized * normalized;
        double magnitude = fabs(normalized);
        if (magnitude > peak) peak = magnitude;
    }
    double rms = sqrt(sum_squares / (double)samples);
    double rms_dbfs = rms > 0.0 ? 20.0 * log10(rms) : -INFINITY;
    packetizer->seq += 1;
    if (packet_out) {
        memset(packet_out, 0, sizeof(*packet_out));
        packet_out->seq = packetizer->seq;
        packet_out->timestamp_ms = timestamp_ms;
        packet_out->frame_ms = frame_ms;
        packet_out->sample_rate_hz = packetizer->sample_rate_hz;
        packet_out->channels = packetizer->channels;
        packet_out->encoded = 0; /* raw PCM, NOT Opus */
        packet_out->rms_dbfs = rms_dbfs;
        packet_out->peak = peak;
        packet_out->silence = rms_dbfs < -60.0;
    }
    nova_reason(reason_out, "ok");
    return 1;
}

int nova_audio_jitter_init(nova_audio_jitter_buffer *buffer, uint64_t *storage,
                           size_t storage_capacity, size_t capacity_packets) {
    if (!buffer || !storage || storage_capacity == 0) return 0;
    memset(buffer, 0, sizeof(*buffer));
    buffer->seqs = storage;
    buffer->storage_capacity = storage_capacity;
    size_t capacity = capacity_packets > 0 && capacity_packets <= 1000
        ? capacity_packets : 50;
    if (capacity > storage_capacity) capacity = storage_capacity;
    buffer->capacity = capacity;
    return 1;
}

int nova_audio_jitter_push(nova_audio_jitter_buffer *buffer, uint64_t seq,
                           const char **reason_out) {
    if (!buffer || !buffer->seqs || seq < 1) {
        nova_reason(reason_out, "invalid_audio_packet");
        return 0;
    }
    if (buffer->has_expected && seq < buffer->expected) {
        buffer->dropped_late += 1;
        nova_reason(reason_out, "audio_packet_late");
        return 0;
    }
    for (size_t i = 0; i < buffer->count; i++) {
        if (buffer->seqs[i] == seq) {
            buffer->dropped_duplicate += 1;
            nova_reason(reason_out, "audio_packet_duplicate");
            return 0;
        }
    }
    if (buffer->count >= buffer->capacity) {
        buffer->dropped_overflow += 1;
        nova_reason(reason_out, "audio_jitter_overflow");
        return 0;
    }
    if (!buffer->has_expected) {
        buffer->expected = seq;
        buffer->has_expected = 1;
    }
    buffer->seqs[buffer->count++] = seq;
    buffer->pushed += 1;
    nova_reason(reason_out, "ok");
    return 1;
}

int nova_audio_jitter_pop(nova_audio_jitter_buffer *buffer, uint64_t *seq_out) {
    if (!buffer || !buffer->has_expected) return 0;
    for (size_t i = 0; i < buffer->count; i++) {
        if (buffer->seqs[i] == buffer->expected) {
            if (seq_out) *seq_out = buffer->expected;
            buffer->seqs[i] = buffer->seqs[buffer->count - 1];
            buffer->count -= 1;
            buffer->expected += 1;
            buffer->popped += 1;
            return 1;
        }
    }
    return 0;
}

uint64_t nova_audio_jitter_skip_gap(nova_audio_jitter_buffer *buffer) {
    if (!buffer || !buffer->has_expected || buffer->count == 0) return 0;
    uint64_t lowest = buffer->seqs[0];
    for (size_t i = 1; i < buffer->count; i++)
        if (buffer->seqs[i] < lowest) lowest = buffer->seqs[i];
    uint64_t skipped = lowest > buffer->expected ? lowest - buffer->expected : 0;
    buffer->expected = lowest;
    return skipped;
}

int nova_scan_size_ok(size_t data_len, size_t max_bytes) {
    if (max_bytes == 0) max_bytes = NOVA_MAX_SCAN_BYTES;
    return data_len <= max_bytes;
}

/* ---- Handshake / capability negotiation (v0.5.0) ----
 * Mirror of src/handshake.ts; semantics identical in TS/Go/Rust/C and
 * pinned by conformance/vectors.json. Fail closed: major mismatch, a
 * minimum newer than the engine, an oversized requirement list, an
 * unknown required capability, or a known-but-not-implemented one
 * (media.audio / media.clipboard / media.hardware_encode, feed/YARA/
 * signature-DB seams) all refuse. Never grants an unimplemented
 * capability. */
static const char *const nova_capabilities[] = {
    "core.pipeline", "core.cache", "core.scheduler", "core.resilience",
    "core.observability", "core.network", "core.updates", "core.licensing",
    "core.smart", "core.rate_limit",
    "media.video", "media.adaptive_bitrate", "media.frame_pacing",
    "media.turn_credentials", "media.signaling_validation",
    "media.sfu", "media.nova_signaling", "media.nova_relay", "media.data_channel",
    "security.lockout", "security.audit_chain", "security.tokens",
    "security.ioc_matcher", "security.scanners", "security.watermark",
    "security.redaction", "ai.agentic_core", "ai.automation",
    "ai.hardware_tiering", "ai.disk_spill",
};
static const char *const nova_not_implemented_capabilities[] = {
    "media.audio", "media.clipboard", "media.hardware_encode",
    "security.threat_intel_feeds", "security.yara",
    "security.signature_databases", "ai.bundled_model",
    "ai.speculative_decoding",
};

size_t nova_capability_count(void) {
    return sizeof(nova_capabilities) / sizeof(nova_capabilities[0]);
}
const char *nova_capability_name(size_t index) {
    return index < nova_capability_count() ? nova_capabilities[index] : NULL;
}
size_t nova_not_implemented_capability_count(void) {
    return sizeof(nova_not_implemented_capabilities) /
           sizeof(nova_not_implemented_capabilities[0]);
}
const char *nova_not_implemented_capability_name(size_t index) {
    return index < nova_not_implemented_capability_count()
               ? nova_not_implemented_capabilities[index]
               : NULL;
}

static int nova_parse_version(const char *v, long out[3]) {
    if (!v) return 0;
    int part = 0, digits = 0;
    long cur = 0;
    for (const char *p = v;; p++) {
        if (*p == '.' || *p == '\0') {
            if (digits == 0) return 0;
            if (*p == '.' && part >= 2) return 0;
            if (*p == '\0' && part != 2) return 0;
            out[part++] = cur;
            cur = 0;
            digits = 0;
            if (*p == '\0') return 1;
            continue;
        }
        if (*p < '0' || *p > '9') return 0;
        if (++digits > 9) return 0;
        cur = cur * 10 + (*p - '0');
    }
}

static void nova_copy_reason(char *out, size_t out_cap, const char *reason) {
    if (!out || out_cap == 0) return;
    size_t n = strlen(reason);
    if (n >= out_cap) n = out_cap - 1;
    memcpy(out, reason, n);
    out[n] = '\0';
}

int nova_negotiate_handshake_ex(const char *min_version,
                                const char *const *required,
                                size_t required_count,
                                const char *const *optional,
                                size_t optional_count,
                                char *reason_out, size_t reason_out_cap,
                                const char **offending_out,
                                nova_unavailable_capability *unavailable_out,
                                size_t unavailable_cap,
                                size_t *unavailable_count_out) {
    if (offending_out) *offending_out = NULL;
    if (unavailable_count_out) *unavailable_count_out = 0;
    long engine[3];
    nova_parse_version(nova_kernel_version(), engine);
    if (min_version) {
        long min[3];
        if (!nova_parse_version(min_version, min)) {
            nova_copy_reason(reason_out, reason_out_cap, "invalid_version_request");
            return 0;
        }
        if (min[0] != engine[0]) {
            nova_copy_reason(reason_out, reason_out_cap, "version_major_mismatch");
            return 0;
        }
        if (min[1] > engine[1] || (min[1] == engine[1] && min[2] > engine[2])) {
            nova_copy_reason(reason_out, reason_out_cap, "engine_too_old");
            return 0;
        }
    }
    if (required_count > NOVA_MAX_REQUIRED_CAPABILITIES ||
        optional_count > NOVA_MAX_OPTIONAL_CAPABILITIES ||
        required_count + optional_count > NOVA_MAX_REQUIRED_CAPABILITIES) {
        nova_copy_reason(reason_out, reason_out_cap, "too_many_required_capabilities");
        return 0;
    }
    if (required_count > 0 && !required) {
        nova_copy_reason(reason_out, reason_out_cap, "unknown_required_capability");
        return 0;
    }
    if (optional_count > 0 && !optional) {
        nova_copy_reason(reason_out, reason_out_cap, "unknown_optional_capability");
        return 0;
    }
    for (size_t i = 0; i < required_count; i++) {
        const char *cap = required[i];
        size_t len = cap ? strlen(cap) : 0;
        if (!cap || len == 0 || len > 128) {
            nova_copy_reason(reason_out, reason_out_cap, "unknown_required_capability");
            if (offending_out) *offending_out = cap;
            return 0;
        }
        for (size_t j = 0; j < nova_not_implemented_capability_count(); j++) {
            if (strcmp(cap, nova_not_implemented_capabilities[j]) == 0) {
                nova_copy_reason(reason_out, reason_out_cap, "capability_not_implemented");
                if (offending_out) *offending_out = cap;
                return 0;
            }
        }
        int found = 0;
        for (size_t j = 0; j < nova_capability_count(); j++) {
            if (strcmp(cap, nova_capabilities[j]) == 0) { found = 1; break; }
        }
        if (!found) {
            nova_copy_reason(reason_out, reason_out_cap, "unknown_required_capability");
            if (offending_out) *offending_out = cap;
            return 0;
        }
    }
    /* Optional (v0.3.3): implemented = granted (host classifies via the
     * capability tables); anything else is reported unavailable with a
     * reason, never granted, and does not fail the handshake. */
    size_t unavailable_total = 0;
    for (size_t i = 0; i < optional_count; i++) {
        const char *cap = optional[i];
        size_t len = cap ? strlen(cap) : 0;
        int implemented = 0, not_implemented = 0;
        if (cap && len > 0 && len <= 128) {
            for (size_t j = 0; j < nova_capability_count(); j++)
                if (strcmp(cap, nova_capabilities[j]) == 0) implemented = 1;
            for (size_t j = 0; j < nova_not_implemented_capability_count(); j++)
                if (strcmp(cap, nova_not_implemented_capabilities[j]) == 0)
                    not_implemented = 1;
        }
        if (implemented) continue;
        int duplicate = 0;
        for (size_t k = 0; k < i; k++) {
            const char *prev = optional[k];
            if ((prev == NULL && cap == NULL) ||
                (prev && cap && strcmp(prev, cap) == 0)) {
                /* A duplicate of an unavailable name is reported once;
                 * implemented names never reach here. */
                duplicate = 1;
                break;
            }
        }
        if (duplicate) continue;
        if (unavailable_out && unavailable_total < unavailable_cap) {
            unavailable_out[unavailable_total].capability = cap;
            unavailable_out[unavailable_total].reason =
                not_implemented ? "capability_not_implemented"
                                : "unknown_optional_capability";
        }
        unavailable_total++;
    }
    if (unavailable_count_out) *unavailable_count_out = unavailable_total;
    nova_copy_reason(reason_out, reason_out_cap, "ok");
    return 1;
}

int nova_negotiate_handshake(const char *min_version,
                             const char *const *required,
                             size_t required_count,
                             char *reason_out, size_t reason_out_cap,
                             const char **offending_out) {
    return nova_negotiate_handshake_ex(min_version, required, required_count,
                                       NULL, 0, reason_out, reason_out_cap,
                                       offending_out, NULL, 0, NULL);
}

int nova_verify_exact_pin(const char *expected_version,
                          char *reason_out, size_t reason_out_cap) {
    long parsed[3];
    if (!nova_parse_version(expected_version, parsed)) {
        nova_copy_reason(reason_out, reason_out_cap, "invalid_pin_request");
        return 0;
    }
    /* Canonical form only: "00.5.0" parses but is not an exact pin.
     * A component with a leading zero and more digits is refused. */
    int canonical = 1;
    for (const char *p = expected_version; *p; p++) {
        if ((p == expected_version || p[-1] == '.') && p[0] == '0' &&
            p[1] >= '0' && p[1] <= '9')
            canonical = 0;
    }
    (void)parsed;
    if (!canonical) {
        nova_copy_reason(reason_out, reason_out_cap, "invalid_pin_request");
        return 0;
    }
    if (strcmp(expected_version, nova_kernel_version()) != 0) {
        nova_copy_reason(reason_out, reason_out_cap, "pin_mismatch");
        return 0;
    }
    nova_copy_reason(reason_out, reason_out_cap, "ok");
    return 1;
}

/* ---- SHA-256 + audit-chain hash (v0.5.0) ---- */
const char NOVA_AUDIT_GENESIS_HASH[65] =
    "0000000000000000000000000000000000000000000000000000000000000000";

typedef struct {
    uint32_t state[8];
    uint64_t bitlen;
    unsigned char buf[64];
    size_t buflen;
} nova_sha256_ctx;

static const uint32_t NOVA_SHA256_K[64] = {
    0x428a2f98u,0x71374491u,0xb5c0fbcfu,0xe9b5dba5u,0x3956c25bu,0x59f111f1u,0x923f82a4u,0xab1c5ed5u,
    0xd807aa98u,0x12835b01u,0x243185beu,0x550c7dc3u,0x72be5d74u,0x80deb1feu,0x9bdc06a7u,0xc19bf174u,
    0xe49b69c1u,0xefbe4786u,0x0fc19dc6u,0x240ca1ccu,0x2de92c6fu,0x4a7484aau,0x5cb0a9dcu,0x76f988dau,
    0x983e5152u,0xa831c66du,0xb00327c8u,0xbf597fc7u,0xc6e00bf3u,0xd5a79147u,0x06ca6351u,0x14292967u,
    0x27b70a85u,0x2e1b2138u,0x4d2c6dfcu,0x53380d13u,0x650a7354u,0x766a0abbu,0x81c2c92eu,0x92722c85u,
    0xa2bfe8a1u,0xa81a664bu,0xc24b8b70u,0xc76c51a3u,0xd192e819u,0xd6990624u,0xf40e3585u,0x106aa070u,
    0x19a4c116u,0x1e376c08u,0x2748774cu,0x34b0bcb5u,0x391c0cb3u,0x4ed8aa4au,0x5b9cca4fu,0x682e6ff3u,
    0x748f82eeu,0x78a5636fu,0x84c87814u,0x8cc70208u,0x90befffau,0xa4506cebu,0xbef9a3f7u,0xc67178f2u
};
#define NOVA_ROTR(x,n) (((x) >> (n)) | ((x) << (32 - (n))))
static void nova_sha256_block(nova_sha256_ctx *ctx, const unsigned char *p) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++)
        w[i] = ((uint32_t)p[i*4] << 24) | ((uint32_t)p[i*4+1] << 16) |
               ((uint32_t)p[i*4+2] << 8) | (uint32_t)p[i*4+3];
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = NOVA_ROTR(w[i-15],7) ^ NOVA_ROTR(w[i-15],18) ^ (w[i-15] >> 3);
        uint32_t s1 = NOVA_ROTR(w[i-2],17) ^ NOVA_ROTR(w[i-2],19) ^ (w[i-2] >> 10);
        w[i] = w[i-16] + s0 + w[i-7] + s1;
    }
    uint32_t a=ctx->state[0],b=ctx->state[1],cc=ctx->state[2],d=ctx->state[3];
    uint32_t e=ctx->state[4],f=ctx->state[5],g=ctx->state[6],hh=ctx->state[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = NOVA_ROTR(e,6) ^ NOVA_ROTR(e,11) ^ NOVA_ROTR(e,25);
        uint32_t ch = (e & f) ^ (~e & g);
        uint32_t t1 = hh + S1 + ch + NOVA_SHA256_K[i] + w[i];
        uint32_t S0 = NOVA_ROTR(a,2) ^ NOVA_ROTR(a,13) ^ NOVA_ROTR(a,22);
        uint32_t maj = (a & b) ^ (a & cc) ^ (b & cc);
        uint32_t t2 = S0 + maj;
        hh=g; g=f; f=e; e=d+t1; d=cc; cc=b; b=a; a=t1+t2;
    }
    ctx->state[0]+=a; ctx->state[1]+=b; ctx->state[2]+=cc; ctx->state[3]+=d;
    ctx->state[4]+=e; ctx->state[5]+=f; ctx->state[6]+=g; ctx->state[7]+=hh;
}
static void nova_sha256_init(nova_sha256_ctx *ctx) {
    static const uint32_t h0[8] = {0x6a09e667u,0xbb67ae85u,0x3c6ef372u,0xa54ff53au,
                                   0x510e527fu,0x9b05688cu,0x1f83d9abu,0x5be0cd19u};
    memcpy(ctx->state, h0, sizeof(h0));
    ctx->bitlen = 0; ctx->buflen = 0;
}
static void nova_sha256_update(nova_sha256_ctx *ctx, const unsigned char *data, size_t len) {
    ctx->bitlen += (uint64_t)len * 8u;
    while (len > 0) {
        size_t take = 64 - ctx->buflen;
        if (take > len) take = len;
        memcpy(ctx->buf + ctx->buflen, data, take);
        ctx->buflen += take; data += take; len -= take;
        if (ctx->buflen == 64) { nova_sha256_block(ctx, ctx->buf); ctx->buflen = 0; }
    }
}
static void nova_sha256_final_hex(nova_sha256_ctx *ctx, char out[65]) {
    uint64_t bits = ctx->bitlen;
    unsigned char pad = 0x80;
    /* Feed padding without touching bitlen accounting again. */
    ctx->buf[ctx->buflen++] = pad;
    if (ctx->buflen > 56) {
        while (ctx->buflen < 64) ctx->buf[ctx->buflen++] = 0;
        nova_sha256_block(ctx, ctx->buf);
        ctx->buflen = 0;
    }
    while (ctx->buflen < 56) ctx->buf[ctx->buflen++] = 0;
    for (int i = 7; i >= 0; i--) ctx->buf[ctx->buflen++] = (unsigned char)(bits >> (i * 8));
    nova_sha256_block(ctx, ctx->buf);
    static const char hexd[] = "0123456789abcdef";
    for (int i = 0; i < 8; i++)
        for (int j = 0; j < 8; j++)
            out[i*8+j] = hexd[(ctx->state[i] >> (28 - j*4)) & 0xfu];
    out[64] = '\0';
}
int nova_sha256_hex(const unsigned char *data, size_t len, char out[65]) {
    if (!out || (!data && len > 0)) return 0;
    nova_sha256_ctx ctx;
    nova_sha256_init(&ctx);
    if (len > 0) nova_sha256_update(&ctx, data, len);
    nova_sha256_final_hex(&ctx, out);
    return 1;
}
int nova_audit_entry_hash(int64_t seq, int64_t ts_ms, const char *actor,
                          const char *action, const char *details,
                          const char *prev_hash, char out[65]) {
    if (!out || !actor || !action || !details || !prev_hash) return 0;
    char nums[64];
    int n = snprintf(nums, sizeof(nums), "|%lld|%lld|",
                     (long long)seq, (long long)ts_ms);
    if (n < 0 || (size_t)n >= sizeof(nums)) return 0;
    nova_sha256_ctx ctx;
    nova_sha256_init(&ctx);
    nova_sha256_update(&ctx, (const unsigned char *)prev_hash, strlen(prev_hash));
    nova_sha256_update(&ctx, (const unsigned char *)nums, (size_t)n);
    nova_sha256_update(&ctx, (const unsigned char *)actor, strlen(actor));
    nova_sha256_update(&ctx, (const unsigned char *)"|", 1);
    nova_sha256_update(&ctx, (const unsigned char *)action, strlen(action));
    nova_sha256_update(&ctx, (const unsigned char *)"|", 1);
    nova_sha256_update(&ctx, (const unsigned char *)details, strlen(details));
    nova_sha256_final_hex(&ctx, out);
    return 1;
}

static int nova_version_part(const char **p) {
    long v = 0;
    int any = 0;
    while (**p >= '0' && **p <= '9') { v = v * 10 + (**p - '0'); (*p)++; any = 1; }
    while (**p && **p != '.' && **p != '-') (*p)++;
    if (**p) (*p)++;
    return any ? (int)v : 0;
}
int nova_compare_versions(const char *a, const char *b, int *out) {
    if (!a || !b || !out) return 0;
    if (*a == 'v') a++;
    if (*b == 'v') b++;
    while (*a || *b) {
        int x = *a ? nova_version_part(&a) : 0;
        int y = *b ? nova_version_part(&b) : 0;
        if (x != y) { *out = x - y; return 1; }
    }
    *out = 0;
    return 1;
}
int nova_rollout_bucket(const char *install_id, const char *app,
                        const char *version, int *out) {
    if (!install_id || !app || !version || !out) return 0;
    nova_sha256_ctx ctx;
    char hex[65];
    nova_sha256_init(&ctx);
    nova_sha256_update(&ctx, (const unsigned char *)app, strlen(app));
    nova_sha256_update(&ctx, (const unsigned char *)":", 1);
    nova_sha256_update(&ctx, (const unsigned char *)version, strlen(version));
    nova_sha256_update(&ctx, (const unsigned char *)":", 1);
    nova_sha256_update(&ctx, (const unsigned char *)install_id, strlen(install_id));
    nova_sha256_final_hex(&ctx, hex);
    uint32_t v = 0;
    for (int i = 0; i < 8; i++) {
        char c = hex[i];
        v = (v << 4) | (uint32_t)(c <= '9' ? c - '0' : c - 'a' + 10);
    }
    *out = (int)(v % 100u);
    return 1;
}
int nova_in_rollout(const char *install_id, const char *app,
                    const char *version, int rollout_percent, int *out) {
    if (!install_id || !app || !version || !out) return 0;
    if (rollout_percent >= 100) { *out = 1; return 1; }
    if (rollout_percent <= 0) { *out = 0; return 1; }
    int bucket = 0;
    if (!nova_rollout_bucket(install_id, app, version, &bucket)) return 0;
    *out = bucket < rollout_percent ? 1 : 0;
    return 1;
}


int nova_is_safe_redirect_path(const char *input) {
    if (!input) return 0;
    size_t len = strlen(input);
    if (len == 0 || len > 8192 || input[0] != '/') return 0;
    if (len > 1 && input[1] == '/') return 0;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)input[i];
        if (c == '\\' || c <= 0x20 || c == 0x7f) return 0;
    }
    if (len >= 4 && input[1] == '%') {
        char a = input[2], b = input[3];
        if (a >= 'A' && a <= 'Z') a = (char)(a - 'A' + 'a');
        if (b >= 'A' && b <= 'Z') b = (char)(b - 'A' + 'a');
        if ((a == '2' && b == 'f') || (a == '5' && b == 'c') ||
            (a == '0' && (b == '9' || b == 'a' || b == 'd')) ||
            (a == '2' && b == '0')) return 0;
    }
    return 1;
}
int nova_safe_redirect_path(const char *input, const char *fallback,
                            char *out, size_t out_cap) {
    if (!out || out_cap == 0) return 0;
    const char *chosen = nova_is_safe_redirect_path(input) ? input
        : nova_is_safe_redirect_path(fallback) ? fallback : "/";
    size_t len = strlen(chosen);
    if (len + 1 > out_cap) return 0;
    memcpy(out, chosen, len + 1);
    return 1;
}
