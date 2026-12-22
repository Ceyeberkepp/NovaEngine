/* Nova Engine C kernel — see nova_kernel.h. Proprietary. */
#include "nova_kernel.h"

#include <ctype.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

const char *nova_kernel_version(void) { return "0.2.2"; }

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
