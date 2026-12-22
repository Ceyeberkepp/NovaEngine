/* Nova Engine native (Rust) C ABI. Proprietary; see ../../LICENSE.
 * Link against libnova_engine_native (staticlib/cdylib from cargo build --release). */
#ifndef NOVA_ENGINE_FFI_H
#define NOVA_ENGINE_FFI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct NovaEwma {
    double mean;
    double variance;
    uint64_t count;
} NovaEwma;

/* Observe value; 1 = anomaly, 0 = normal, -1 = null state.
 * Zero-initialize state; first call seeds mean. z_score_out may be NULL. */
int nova_ewma_observe(NovaEwma *state, double value, double alpha,
                      uint64_t warmup, double z_threshold, double *z_score_out);

/* Constant-time compare; 1 = equal, 0 = not equal / null. */
int nova_timing_safe_equal(const unsigned char *a, const unsigned char *b, size_t len);

/* Severity routing; 1 = AI tier, 0 = human tier (severity > ai_max,
 * confidence < min_confidence, or non-finite severity). */
int nova_severity_route_ai(double severity, double confidence,
                           double ai_max, double min_confidence);

/* Static version string, do not free. */
const char *nova_engine_version(void);

#ifdef __cplusplus
}
#endif
#endif
