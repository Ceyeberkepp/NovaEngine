/* Nova Engine C kernel tests + bench. Proprietary.
 *   cc -O2 -std=c11 -Wall -Wextra -o test_kernel test_kernel.c nova_kernel.c -lm
 *   ./test_kernel          run tests
 *   ./test_kernel --bench  same-shape bench vs bench/bench.mjs (kernel-level:
 *                          series/buckets pre-resolved, no key hashing) */
#define _POSIX_C_SOURCE 199309L
#include "nova_kernel.h"

#include <math.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

static int failures = 0;
#define CHECK(cond)                                                        \
    do {                                                                   \
        if (!(cond)) {                                                     \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);         \
            failures++;                                                    \
        }                                                                  \
    } while (0)

static void check_redact(const char *in, const char *expected) {
    char out[512];
    long n = nova_redact_secrets(in, out, sizeof(out));
    if (n < 0 || strcmp(out, expected) != 0) {
        printf("FAIL redact(%s) = %s, expected %s\n", in, n < 0 ? "<error>" : out, expected);
        failures++;
    }
}

static int run_tests(void) {
    /* EWMA warmup then spike; NULL safety */
    CHECK(nova_ewma_observe(NULL, 1.0, 0.1, 20, 3.0, NULL) == -1);
    nova_ewma s = {0, 0, 0};
    for (int i = 0; i < 30; i++)
        CHECK(nova_ewma_observe(&s, 50.0 + (i % 3), 0.1, 20, 3.0, NULL) == 0);
    double z = 0;
    CHECK(nova_ewma_observe(&s, 500.0, 0.1, 20, 3.0, &z) == 1);
    CHECK(z >= 3.0);

    /* Token bucket: burst, deny, refill */
    nova_token_bucket b = {0, 0, 0};
    CHECK(nova_token_bucket_allow(NULL, 3, 1, 1, 0) == -1);
    CHECK(nova_token_bucket_allow(&b, 3, 1, 1, 0) == 1);
    CHECK(nova_token_bucket_allow(&b, 3, 1, 1, 0) == 1);
    CHECK(nova_token_bucket_allow(&b, 3, 1, 1, 0) == 1);
    CHECK(nova_token_bucket_allow(&b, 3, 1, 1, 0) == 0);
    CHECK(nova_token_bucket_allow(&b, 3, 1, 1, 1000) == 1);
    /* Invalid cost must deny and never mint tokens past capacity */
    nova_token_bucket nb = {0, 0, 0};
    CHECK(nova_token_bucket_allow(&nb, 1, 0, -100, 0) == 0);
    CHECK(nova_token_bucket_allow(&nb, 1, 0, 1, 0) == 1);
    CHECK(nova_token_bucket_allow(&nb, 1, 0, 1, 0) == 0);

    /* Constant-time compare + severity rule */
    CHECK(nova_timing_safe_equal((const unsigned char *)"abc", (const unsigned char *)"abc", 3) == 1);
    CHECK(nova_timing_safe_equal((const unsigned char *)"abc", (const unsigned char *)"abd", 3) == 0);
    CHECK(nova_timing_safe_equal(NULL, (const unsigned char *)"abc", 3) == 0);
    CHECK(nova_severity_route_ai(6, 0.9, 6, 0.6) == 1);
    CHECK(nova_severity_route_ai(7, 1.0, 6, 0.6) == 0);
    CHECK(nova_severity_route_ai(3, 0.5, 6, 0.6) == 0);
    CHECK(strcmp(nova_kernel_version(), "0.3.1") == 0);

    /* Eviction safety: only a fully-refilled bucket may be reused for a
     * different key (caller-owned table; see nova_kernel.h). */
    nova_token_bucket eb = {0, 0, 0};
    CHECK(nova_token_bucket_fully_refilled(NULL, 1, 1, 0) == 0);
    CHECK(nova_token_bucket_fully_refilled(&eb, 1, 1, 0) == 1); /* uninitialized = full */
    CHECK(nova_token_bucket_allow(&eb, 1, 1, 1, 0) == 1);       /* spend it */
    CHECK(nova_token_bucket_fully_refilled(&eb, 1, 1, 0) == 0); /* depleted: do not evict */
    CHECK(nova_token_bucket_fully_refilled(&eb, 1, 1, 999) == 0);
    CHECK(nova_token_bucket_fully_refilled(&eb, 1, 1, 1000) == 1); /* refilled: safe */
    CHECK(nova_token_bucket_fully_refilled(&eb, 1, 0, 100000) == 0); /* refill 0: never */
    CHECK(nova_token_bucket_fully_refilled(&eb, 0, 1, 1000) == 0);   /* invalid config */

    /* Redaction mirrors TS */
    check_redact("Authorization: Bearer abc.def-123", "Authorization=[REDACTED]");
    check_redact("auth Bearer abc.def-123 ok", "auth [REDACTED] ok");
    check_redact("login failed password=hunter2 user=bob", "login failed password=[REDACTED] user=bob");
    check_redact("api_key: xyz123", "api_key=[REDACTED]");
    check_redact("API-KEY=xyz123", "API-KEY=[REDACTED]");
    check_redact("token = abc", "token =[REDACTED]");
    check_redact("key sk-12345678abcd end", "key [REDACTED] end");
    check_redact("ghp_12345678", "[REDACTED]");
    check_redact("github_pat_12345678", "[REDACTED]");
    check_redact("xoxb-12345678", "[REDACTED]");
    check_redact("sk-short", "sk-short");
    check_redact("device-01 enrolled ok, severity 3, tokens=5 remaining",
                 "device-01 enrolled ok, severity 3, tokens=5 remaining");
    char tiny[4];
    CHECK(nova_redact_secrets("password=hunter2", tiny, sizeof(tiny)) == -1);
    CHECK(nova_redact_secrets(NULL, tiny, sizeof(tiny)) == -1);

    /* Media engine kernel steps */
    int ow = 0, oh = 0;
    CHECK(nova_scaled_geometry(3840, 2160, 1920, &ow, &oh) == 0 && ow == 1920 && oh == 1080);
    CHECK(nova_scaled_geometry(1365, 767, 1920, &ow, &oh) == 0 && ow == 1364 && oh == 766);
    CHECK(nova_scaled_geometry(0, 767, 1920, &ow, &oh) == -1);
    unsigned char frame[16] = {0,10,20,255, 40,50,60,255, 80,90,100,255, 120,130,140,255};
    unsigned char scaled[4] = {0,0,0,0};
    CHECK(nova_scale_bgra(frame, 2, 2, scaled, 1, 1) == 0);
    CHECK(scaled[0] == 60 && scaled[1] == 70 && scaled[2] == 80 && scaled[3] == 255);
    CHECK(nova_scale_bgra(NULL, 2, 2, scaled, 1, 1) == -1);
    CHECK(nova_aimd_next_kbps(2500, 0.20, 300, 8000) == 1750);
    CHECK(nova_aimd_next_kbps(1750, 0.0, 300, 8000) == 1925);
    CHECK(nova_aimd_next_kbps(300, 0.9, 300, 8000) == 300);
    CHECK(nova_aimd_next_kbps(2500, -1.0, 300, 8000) == 2500);

    /* Security engine kernel steps */
    nova_lockout lk = {0, 0, 0, 0};
    CHECK(nova_lockout_record_failure(&lk, 3, 1000, 10000, 5000, 0) == 0);
    CHECK(nova_lockout_record_failure(&lk, 3, 1000, 10000, 5000, 100) == 0);
    CHECK(nova_lockout_record_failure(&lk, 3, 1000, 10000, 5000, 200) == 1000);
    int64_t retry = 0;
    CHECK(nova_lockout_is_locked(&lk, 500, &retry) == 1 && retry == 700);
    CHECK(nova_lockout_record_failure(&lk, 3, 1000, 10000, 5000, 1300) == 2000);
    CHECK(nova_lockout_record_failure(NULL, 3, 1000, 10000, 5000, 0) == -1);
    const unsigned char *hay = (const unsigned char *)"hello EVIL-PATTERN world";
    CHECK(nova_pattern_find(hay, 24, (const unsigned char *)"EVIL-PATTERN", 12) == 6);
    CHECK(nova_pattern_find(hay, 24, (const unsigned char *)"absent", 6) == -1);
    CHECK(nova_pattern_find(hay, 24, (const unsigned char *)"", 0) == -1);

    /* v0.3.1 bounds + seam validation + scan guard */
    CHECK(nova_scaled_geometry(20000, 100, 1920, &ow, &oh) == -1);
    CHECK(nova_scale_bgra(frame, 2, 2, scaled, 20000, 2) == -1);
    CHECK(nova_validate_audio_request(1, 0, 48000, 2, 128) == 1);
    CHECK(nova_validate_audio_request(0, 0, 48000, 2, 128) == 0);
    CHECK(nova_validate_audio_request(1, 2, 48000, 2, 128) == 0);
    CHECK(nova_validate_audio_request(1, 0, 11025, 2, 128) == 0);
    CHECK(nova_validate_clipboard_request(1, 2, NOVA_MAX_CLIPBOARD_BYTES) == 1);
    CHECK(nova_validate_clipboard_request(1, 2, NOVA_MAX_CLIPBOARD_BYTES + 1) == 0);
    CHECK(nova_scan_size_ok(100, 0) == 1);
    CHECK(nova_scan_size_ok(NOVA_MAX_SCAN_BYTES + 1, 0) == 0);
    CHECK(nova_scan_size_ok(5, 4) == 0);

    if (failures == 0) printf("C kernel tests: all passed\n");
    return failures ? 1 : 0;
}

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

static void report(const char *label, long ops, double t0, const char *extra) {
    double ms = now_ms() - t0;
    printf("%s ops=%ld: %.1fms, %.0f ops/s%s\n", label, ops, ms, ops / (ms / 1000.0), extra);
}

static int run_bench(void) {
    printf("Nova Engine native bench (c kernel, pre-resolved series/buckets) — version %s\n",
           nova_kernel_version());
    char extra[128];

    static nova_ewma series[100];
    double t0 = now_ms();
    long anomalies = 0;
    for (long i = 0; i < 200000; i++)
        anomalies += nova_ewma_observe(&series[i % 100], 50.0 + sin((double)i) * 5.0, 0.1, 20, 3.0, NULL);
    snprintf(extra, sizeof(extra), " anomalies=%ld", anomalies);
    report("baseline-anomaly kernel-step", 200000, t0, extra);

    static nova_token_bucket buckets[1000];
    t0 = now_ms();
    long allowed = 0;
    for (long i = 0; i < 200000; i++)
        allowed += nova_token_bucket_allow(&buckets[i % 1000], 1e9, 1e9, 1, i);
    snprintf(extra, sizeof(extra), " allowed=%ld", allowed);
    report("rate-limiter kernel-step", 200000, t0, extra);

    char out[256];
    t0 = now_ms();
    long total = 0;
    for (long i = 0; i < 50000; i++)
        total += nova_redact_secrets("login failed password=<redacted>", out, sizeof(out));
    snprintf(extra, sizeof(extra), " out_len_total=%ld", total);
    report("redact_secrets", 50000, t0, extra);
    return 0;
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--bench") == 0) return run_bench();
    return run_tests();
}
