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
 * -1 on NULL bucket. First call initializes to full capacity. */
int nova_token_bucket_allow(nova_token_bucket *bucket, double capacity,
                            double refill_per_second, double cost, int64_t now_ms);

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

const char *nova_kernel_version(void);

#ifdef __cplusplus
}
#endif
#endif
