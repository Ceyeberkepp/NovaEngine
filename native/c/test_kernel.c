/* Nova Engine C kernel tests + bench. Proprietary.
 *   cc -O2 -std=c11 -Wall -Wextra -o test_kernel test_kernel.c nova_kernel.c -lm
 *   ./test_kernel          run tests
 *   ./test_kernel --bench  same-shape bench vs bench/bench.mjs (kernel-level:
 *                          series/buckets pre-resolved, no key hashing) */
#define _POSIX_C_SOURCE 199309L
#include "nova_kernel.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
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


/* ---- Cross-language conformance (v0.3.16) ----
 * Asserts ../../conformance/vectors.json, the same fixture the TS, Go
 * and Rust suites assert, so a re-pin proves parity across ports. The
 * auditChain is asserted here since v0.3.12 (C SHA-256 +
 * nova_audit_entry_hash, same vector as TS/Go/Rust); lossFraction
 * is asserted here since
 * v0.3.16 (nova_loss_fraction_from_stats); every kernel
 * step C implements is asserted. Minimal sequential reader: keys are
 * consumed in fixture order. */
static const char *conf_cur;
static const char *conf_buf;
/* Anchor the cursor at a top-level section, independent of key order. */
static int conf_section(const char *key) {
    char pat[96];
    snprintf(pat, sizeof(pat), "\n  \"%s\"", key);
    const char *hit = strstr(conf_buf, pat);
    if (!hit) { printf("FAIL conformance: section %s\n", key); failures++; return 0; }
    conf_cur = hit + 1;
    return 1;
}
/* End of the current top-level section (next 2-space-indented key). */
static const char *conf_section_end(void) {
    const char *hit = strstr(conf_cur, "\n  \"");
    return hit ? hit : conf_cur + strlen(conf_cur);
}
/* Matching '}' for the object starting at start (fixture strings hold
 * no braces). Field extraction resets the cursor to the object start
 * per field, so JSON key order never matters. */
static const char *conf_obj_end(const char *start) {
    int depth = 0, in_str = 0;
    for (const char *p = start; *p; p++) {
        if (in_str) { if (*p == '"') in_str = 0; continue; }
        if (*p == '"') in_str = 1;
        else if (*p == '{') depth++;
        else if (*p == '}' && --depth == 0) return p + 1;
    }
    return start + strlen(start);
}
static int conf_fail(const char *what) {
    printf("FAIL conformance: %s\n", what);
    failures++;
    return 0;
}
static const char *conf_find(const char *key) {
    char pat[96];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *hit = strstr(conf_cur, pat);
    if (!hit) return NULL;
    const char *colon = strchr(hit + strlen(pat), ':');
    if (!colon) return NULL;
    conf_cur = colon + 1;
    while (*conf_cur == ' ' || *conf_cur == '\n' || *conf_cur == '\t') conf_cur++;
    return conf_cur;
}
static int conf_string(const char *key, char *out, size_t cap) {
    if (!conf_find(key)) return conf_fail(key);
    if (strncmp(conf_cur, "null", 4) == 0) { conf_cur += 4; if (cap) out[0] = '\0'; return 2; }
    if (*conf_cur != '"') return conf_fail(key);
    conf_cur++;
    size_t n = 0;
    while (*conf_cur && *conf_cur != '"') {
        if (n + 1 < cap) out[n++] = *conf_cur;
        conf_cur++;
    }
    if (*conf_cur == '"') conf_cur++;
    if (cap) out[n] = '\0';
    return 1;
}
static long long conf_int(const char *key) {
    if (!conf_find(key)) { conf_fail(key); return 0; }
    char *end = NULL;
    long long v = strtoll(conf_cur, &end, 10);
    if (end) conf_cur = end;
    return v;
}
static double conf_double(const char *key) {
    if (!conf_find(key)) { conf_fail(key); return 0; }
    char *end = NULL;
    double v = strtod(conf_cur, &end);
    if (end) conf_cur = end;
    return v;
}
static int conf_bool(const char *key) {
    if (!conf_find(key)) return conf_fail(key);
    if (strncmp(conf_cur, "true", 4) == 0) { conf_cur += 4; return 1; }
    if (strncmp(conf_cur, "false", 5) == 0) { conf_cur += 5; return 0; }
    return conf_fail(key);
}
/* Parse a JSON string array at the cursor into out[][64]; returns count. */
static int conf_string_array(char out[][64], int max_out) {
    while (*conf_cur && *conf_cur != '[') conf_cur++;
    if (*conf_cur == '[') conf_cur++;
    int n = 0;
    for (;;) {
        while (*conf_cur == ' ' || *conf_cur == '\n' || *conf_cur == '\t' || *conf_cur == ',') conf_cur++;
        if (*conf_cur == ']' || *conf_cur == '\0') { if (*conf_cur == ']') conf_cur++; break; }
        if (*conf_cur != '"') break;
        conf_cur++;
        size_t len = 0;
        while (*conf_cur && *conf_cur != '"') {
            if (n < max_out && len < 63) out[n][len++] = *conf_cur;
            conf_cur++;
        }
        if (*conf_cur == '"') conf_cur++;
        if (n < max_out) out[n][len] = '\0';
        n++;
    }
    return n;
}
static int conf_int_array(long long *out, int max_out) {
    while (*conf_cur && *conf_cur != '[') conf_cur++;
    if (*conf_cur == '[') conf_cur++;
    int n = 0;
    for (;;) {
        while (*conf_cur == ' ' || *conf_cur == '\n' || *conf_cur == '\t' || *conf_cur == ',') conf_cur++;
        if (*conf_cur == ']' || *conf_cur == '\0') { if (*conf_cur == ']') conf_cur++; break; }
        char *end = NULL;
        long long v = strtoll(conf_cur, &end, 10);
        if (end == conf_cur) break;
        conf_cur = end;
        if (n < max_out) out[n] = v;
        n++;
    }
    return n;
}

static void run_conformance(void) {
    const char *paths[] = {"../../conformance/vectors.json",
                           "conformance/vectors.json",
                           "native/c/../../conformance/vectors.json"};
    FILE *f = NULL;
    for (size_t i = 0; i < sizeof(paths) / sizeof(paths[0]) && !f; i++)
        f = fopen(paths[i], "rb");
    if (!f) { conf_fail("cannot open conformance/vectors.json"); return; }
    static char buf[262144];
    size_t len = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[len] = '\0';
    conf_buf = buf;
    conf_cur = buf;
    char str[256], str2[256], reason[64];
    const char *offending = NULL;

    if (!conf_section("engineVersion")) return;
    if (conf_string("engineVersion", str, sizeof(str)) == 1)
        CHECK(strcmp(str, nova_kernel_version()) == 0);

    /* Capability sets, canonical order. */
    char caps[40][64];
    if (!conf_section("capabilities")) return;
    if (!conf_find("capabilities")) { conf_fail("capabilities"); return; }
    int ncaps = conf_string_array(caps, 40);
    CHECK(ncaps == (int)nova_capability_count());
    for (int i = 0; i < ncaps && i < (int)nova_capability_count(); i++)
        CHECK(strcmp(caps[i], nova_capability_name((size_t)i)) == 0);
    if (!conf_section("notImplementedCapabilities")) return;
    if (!conf_find("notImplementedCapabilities")) { conf_fail("notImplemented"); return; }
    int nni = conf_string_array(caps, 40);
    CHECK(nni == (int)nova_not_implemented_capability_count());
    for (int i = 0; i < nni && i < (int)nova_not_implemented_capability_count(); i++)
        CHECK(strcmp(caps[i], nova_not_implemented_capability_name((size_t)i)) == 0);
    /* Audio/clipboard are not-implemented, never in the granted set. */
    const char *audio_req[] = {"media.audio"};
    CHECK(nova_negotiate_handshake(NULL, audio_req, 1, reason, sizeof(reason), &offending) == 0);
    CHECK(strcmp(reason, "capability_not_implemented") == 0);
    CHECK(offending && strcmp(offending, "media.audio") == 0);
    const char *clip_req[] = {"media.clipboard"};
    CHECK(nova_negotiate_handshake(NULL, clip_req, 1, reason, sizeof(reason), &offending) == 0);
    CHECK(strcmp(reason, "capability_not_implemented") == 0);

    /* Handshake vectors, one object at a time. */
    if (!conf_section("handshake")) return;
    const char *section_end = conf_section_end();
    const char *obj = strchr(conf_cur, '{');
    int handshake_cases = 0;
    while (obj && obj < section_end) {
        const char *obj_end = conf_obj_end(obj);
        char min_version[64], want_reason[64], want_offending[64] = "";
        char required[8][64], negotiated[8][64];
        char optional[8][64], want_unavailable[16][64];
        int nopt = 0, nwant_unavailable = 0;
        conf_cur = obj;
        int min_kind = conf_string("minVersion", min_version, sizeof(min_version));
        conf_cur = obj;
        if (!conf_find("required")) { conf_fail("required"); return; }
        int nreq = conf_string_array(required, 8);
        const char *req_ptrs[8];
        for (int i = 0; i < nreq && i < 8; i++) req_ptrs[i] = required[i];
        conf_cur = obj;
        int want_ok = conf_bool("ok");
        conf_cur = obj;
        conf_string("reason", want_reason, sizeof(want_reason));
        conf_cur = obj;
        if (!conf_find("negotiated")) { conf_fail("negotiated"); return; }
        int nneg = conf_string_array(negotiated, 8);
        /* Optional + unavailableOptional (v0.3.3), bounded to this
         * object: conf_find would otherwise run into the next case. */
        {
            const char *opt_at = strstr(obj, "\"optional\"");
            if (opt_at && opt_at < obj_end) {
                conf_cur = obj;
                if (conf_find("optional")) nopt = conf_string_array(optional, 8);
            }
            const char *un_at = strstr(obj, "\"unavailableOptional\"");
            if (un_at && un_at < obj_end) {
                conf_cur = obj;
                if (conf_find("unavailableOptional"))
                    nwant_unavailable = conf_string_array(want_unavailable, 16);
            }
        }
        const char *off_at = strstr(obj, "\"offending\"");
        if (off_at && off_at < obj_end) {
            conf_cur = obj;
            conf_string("offending", want_offending, sizeof(want_offending));
        }
        char got_reason[64] = "";
        const char *got_offending = NULL;
        const char *opt_ptrs[8];
        for (int i = 0; i < nopt && i < 8; i++) opt_ptrs[i] = optional[i];
        nova_unavailable_capability got_unavailable[8];
        size_t got_unavailable_count = 999;
        int got_ok = nova_negotiate_handshake_ex(
            min_kind == 2 ? NULL : min_version, req_ptrs, (size_t)nreq,
            opt_ptrs, (size_t)nopt,
            got_reason, sizeof(got_reason), &got_offending,
            got_unavailable, 8, &got_unavailable_count);
        CHECK(got_ok == want_ok);
        CHECK(strcmp(got_reason, want_reason) == 0);
        CHECK((int)got_unavailable_count * 2 == nwant_unavailable);
        for (int i = 0; i < nwant_unavailable / 2 && i < 8; i++) {
            CHECK(got_unavailable[i].capability &&
                  strcmp(got_unavailable[i].capability, want_unavailable[2 * i]) == 0);
            CHECK(strcmp(got_unavailable[i].reason, want_unavailable[2 * i + 1]) == 0);
        }
        if (want_offending[0])
            CHECK(got_offending && strcmp(got_offending, want_offending) == 0);
        if (want_ok) {
            for (int i = 0; i < nneg; i++) {
                int found = 0;
                for (size_t j = 0; j < nova_capability_count(); j++)
                    if (strcmp(negotiated[i], nova_capability_name(j)) == 0) found = 1;
                CHECK(found);
            }
        } else {
            CHECK(nneg == 0);
        }
        handshake_cases++;
        obj = strchr(obj_end, '{');
    }
    CHECK(handshake_cases >= 10);
    /* Oversized requirement list + malformed version fail closed. */
    const char *many[65];
    for (int i = 0; i < 65; i++) many[i] = "core.pipeline";
    CHECK(nova_negotiate_handshake(NULL, many, 65, reason, sizeof(reason), NULL) == 0);
    CHECK(strcmp(reason, "too_many_required_capabilities") == 0);
    CHECK(nova_negotiate_handshake("bogus", NULL, 0, reason, sizeof(reason), NULL) == 0);
    CHECK(strcmp(reason, "invalid_version_request") == 0);
    /* Optional audio/clipboard (v0.3.3): ok, never granted, honest
     * reasons; truncation of the unavailable buffer is counted, never
     * silent; required+optional combined >64 fails closed. */
    {
        const char *req[] = {"media.video"};
        const char *opt[] = {"media.audio", "media.clipboard", "core.cache"};
        nova_unavailable_capability un[1];
        size_t un_count = 0;
        CHECK(nova_negotiate_handshake_ex(NULL, req, 1, opt, 3, reason,
                                          sizeof(reason), NULL, un, 1,
                                          &un_count) == 1);
        CHECK(strcmp(reason, "ok") == 0);
        CHECK(un_count == 2);
        CHECK(strcmp(un[0].capability, "media.audio") == 0);
        CHECK(strcmp(un[0].reason, "capability_not_implemented") == 0);
        const char *many_opt[64];
        for (int i = 0; i < 64; i++) many_opt[i] = "core.cache";
        CHECK(nova_negotiate_handshake_ex(NULL, req, 1, many_opt, 64, reason,
                                          sizeof(reason), NULL, NULL, 0,
                                          NULL) == 0);
        CHECK(strcmp(reason, "too_many_required_capabilities") == 0);
        CHECK(nova_negotiate_handshake_ex(NULL, req, 1, NULL, 1, reason,
                                          sizeof(reason), NULL, NULL, 0,
                                          NULL) == 0);
        CHECK(strcmp(reason, "unknown_optional_capability") == 0);
    }

    /* Exact-pin vectors (v0.3.16), one object at a time. A null
     * expected maps to NULL, which must refuse invalid_pin_request. */
    if (!conf_section("exactPin")) return;
    section_end = conf_section_end();
    obj = strchr(conf_cur, '{');
    int exact_pin_cases = 0;
    while (obj && obj < section_end) {
        const char *obj_end = conf_obj_end(obj);
        char expected[64], want_reason[64];
        conf_cur = obj;
        int expected_kind = conf_string("expected", expected, sizeof(expected));
        conf_cur = obj;
        int want_ok = conf_bool("ok");
        conf_cur = obj;
        conf_string("reason", want_reason, sizeof(want_reason));
        char got_reason[64] = "";
        int got_ok = nova_verify_exact_pin(
            expected_kind == 2 ? NULL : expected, got_reason, sizeof(got_reason));
        CHECK(got_ok == want_ok);
        CHECK(strcmp(got_reason, want_reason) == 0);
        exact_pin_cases++;
        obj = strchr(obj_end, '{');
    }
    CHECK(exact_pin_cases >= 10);
    /* NULL reason buffer is allowed on both paths. */
    CHECK(nova_verify_exact_pin(nova_kernel_version(), NULL, 0) == 1);
    CHECK(nova_verify_exact_pin(NULL, NULL, 0) == 0);

    /* Geometry vectors. */
    if (!conf_section("geometry")) return;
    section_end = conf_section_end();
    obj = strchr(conf_cur, '{');
    int geometry_cases = 0;
    while (obj && obj < section_end) {
        const char *obj_end = conf_obj_end(obj);
        conf_cur = obj; long long w = conf_int("w");
        conf_cur = obj; long long h = conf_int("h");
        conf_cur = obj; long long maxw = conf_int("maxWidth");
        conf_cur = obj; long long outw = conf_int("outW");
        conf_cur = obj; long long outh = conf_int("outH");
        int ow = -1, oh = -1;
        int rc = nova_scaled_geometry((int)w, (int)h, (int)maxw, &ow, &oh);
        if (outw == 0 && outh == 0) CHECK(rc == -1);
        else CHECK(rc == 0 && ow == outw && oh == outh);
        geometry_cases++;
        obj = strchr(obj_end, '{');
    }
    CHECK(geometry_cases >= 5);

    /* Scale vector. */
    if (!conf_section("scaleBgra2x2To1x1")) return;
    const char *scale_section = conf_cur;
    long long src[16], expected[4];
    conf_cur = scale_section;
    if (!conf_find("src")) { conf_fail("src"); return; }
    CHECK(conf_int_array(src, 16) == 16);
    conf_cur = scale_section;
    if (!conf_find("expected")) { conf_fail("expected"); return; }
    CHECK(conf_int_array(expected, 4) == 4);
    unsigned char frame[16], scaled[4] = {0, 0, 0, 0};
    for (int i = 0; i < 16; i++) frame[i] = (unsigned char)src[i];
    CHECK(nova_scale_bgra(frame, 2, 2, scaled, 1, 1) == 0);
    for (int i = 0; i < 4; i++) CHECK(scaled[i] == (unsigned char)expected[i]);

    /* Loss-fraction vectors (v0.3.11): expected null = empty interval
     * or counter reset, which must refuse (0) and write nothing. */
    if (!conf_section("lossFraction")) return;
    section_end = conf_section_end();
    obj = strchr(conf_cur, '{');
    int loss_cases = 0;
    while (obj && obj < section_end) {
        const char *obj_end = conf_obj_end(obj);
        conf_cur = obj; long long prev_recv = conf_int("prevReceived");
        conf_cur = obj; long long prev_lost = conf_int("prevLost");
        conf_cur = obj; long long cur_recv = conf_int("curReceived");
        conf_cur = obj; long long cur_lost = conf_int("curLost");
        conf_cur = obj;
        int want_null = 0;
        double want = 0;
        if (conf_find("expected")) {
            if (strncmp(conf_cur, "null", 4) == 0) want_null = 1;
            else want = strtod(conf_cur, NULL);
        } else { conf_fail("expected"); return; }
        double got = -1.0;
        int ok = nova_loss_fraction_from_stats(
            prev_recv, prev_lost, cur_recv, cur_lost, &got);
        if (want_null) CHECK(ok == 0 && got == -1.0);
        else CHECK(ok == 1 && fabs(got - want) < 1e-12);
        loss_cases++;
        obj = strchr(obj_end, '{');
    }
    CHECK(loss_cases >= 4);
    /* TURN credential parity (v0.3.16): same cases as TS/Go/Rust. */
    {
        const char *good[] = {"turn:relay.example:3478", "stuns:relay.example:5349"};
        const char *bad[] = {"https://relay.example"};
        CHECK(nova_turn_credential_usable("u", "c", good, 2, 2000, 1000) == 1);
        CHECK(nova_turn_credential_usable("u", "c", good, 2, 2000, 2000) == 0);
        CHECK(nova_turn_credential_usable("", "c", good, 2, 2000, 1000) == 0);
        CHECK(nova_turn_credential_usable("u", "", good, 2, 2000, 1000) == 0);
        CHECK(nova_turn_credential_usable("u", "c", bad, 1, 2000, 1000) == 0);
        CHECK(nova_turn_credential_usable("u", "c", good, 0, 2000, 1000) == 0);
        CHECK(nova_turn_credential_usable(NULL, "c", good, 2, 2000, 1000) == 0);
    }
    {
        double got = -1.0;
        CHECK(nova_loss_fraction_from_stats(0, 0, 0, 5, &got) == 1 && got == 1.0);
        CHECK(nova_loss_fraction_from_stats(0, 0, 5, 0, &got) == 1 && got == 0.0);
        got = -1.0;
        CHECK(nova_loss_fraction_from_stats(-1, 0, 10, 1, &got) == 0 && got == -1.0);
        CHECK(nova_loss_fraction_from_stats(0, 5, 10, 4, &got) == 0 && got == -1.0);
        CHECK(nova_loss_fraction_from_stats(0, 0, 10, 1, NULL) == 0);
    }

    /* AIMD vectors. */
    if (!conf_section("aimd")) return;
    section_end = conf_section_end();
    obj = strchr(conf_cur, '{');
    int aimd_cases = 0;
    while (obj && obj < section_end) {
        const char *obj_end = conf_obj_end(obj);
        conf_cur = obj; long long target = conf_int("targetKbps");
        conf_cur = obj; double loss = conf_double("loss");
        conf_cur = obj; long long mink = conf_int("minKbps");
        conf_cur = obj; long long maxk = conf_int("maxKbps");
        conf_cur = obj; long long want = conf_int("expectedKbps");
        CHECK(nova_aimd_next_kbps((int)target, loss, (int)mink, (int)maxk) == want);
        aimd_cases++;
        obj = strchr(obj_end, '{');
    }
    CHECK(aimd_cases >= 5);

    /* Lockout vectors. */
    if (!conf_section("lockout")) return;
    const char *lock_section = conf_cur;
    section_end = conf_section_end();
    conf_cur = lock_section; long long max_failures = conf_int("maxFailures");
    conf_cur = lock_section; long long base_lock = conf_int("baseLockMs");
    conf_cur = lock_section; long long max_lock = conf_int("maxLockMs");
    conf_cur = lock_section; long long window = conf_int("failureWindowMs");
    /* Step objects are the ones carrying nowMs. */
    nova_lockout lk = {0, 0, 0, 0};
    int lockout_steps = 0;
    const char *scan = lock_section;
    while (scan < section_end) {
        const char *now_at = strstr(scan, "\"nowMs\"");
        if (!now_at || now_at > section_end) break;
        const char *obj_start = now_at;
        while (obj_start > lock_section && *obj_start != '{') obj_start--;
        const char *obj_end = conf_obj_end(obj_start);
        conf_cur = obj_start; long long now = conf_int("nowMs");
        conf_cur = obj_start; int want_locked = conf_bool("locked");
        conf_cur = obj_start; long long want_retry = conf_int("retryAfterMs");
        conf_cur = obj_start; long long want_failures = conf_int("failures");
        int64_t retry = nova_lockout_record_failure(
            &lk, max_failures, base_lock, max_lock, window, now);
        CHECK((retry > 0) == want_locked);
        CHECK(retry == want_retry);
        CHECK(lk.failures == want_failures);
        lockout_steps++;
        scan = obj_end;
    }
    CHECK(lockout_steps >= 5);

    /* Audit-chain vector (v0.3.12): C SHA-256 parity with TS/Go/Rust. */
    if (!conf_section("auditChain")) return;
    {
        const char *audit = conf_cur;
        char actor[64], action[64], details[128], prev[80], want[80], got[65];
        conf_cur = audit; CHECK(conf_string("actor", actor, sizeof(actor)) == 1);
        conf_cur = audit; CHECK(conf_string("action", action, sizeof(action)) == 1);
        conf_cur = audit; CHECK(conf_string("details", details, sizeof(details)) == 1);
        conf_cur = audit; CHECK(conf_string("prevHash", prev, sizeof(prev)) == 1);
        conf_cur = audit; CHECK(conf_string("expectedHash", want, sizeof(want)) == 1);
        conf_cur = audit; long long seq = conf_int("seq");
        conf_cur = audit; long long ts = conf_int("tsMs");
        CHECK(strcmp(prev, NOVA_AUDIT_GENESIS_HASH) == 0);
        CHECK(nova_audit_entry_hash(seq, ts, actor, action, details, prev, got) == 1);
        CHECK(strcmp(got, want) == 0);
        /* Tamper changes the hash; NULL refuses and writes nothing. */
        char got2[65];
        CHECK(nova_audit_entry_hash(seq, ts, actor, action, "device-02", prev, got2) == 1);
        CHECK(strcmp(got2, want) != 0);
        strcpy(got2, "sentinel");
        CHECK(nova_audit_entry_hash(seq, ts, NULL, action, details, prev, got2) == 0);
        CHECK(strcmp(got2, "sentinel") == 0);
        CHECK(nova_audit_entry_hash(seq, ts, actor, action, details, prev, NULL) == 0);
        /* SHA-256 known answers: empty, "abc", 56-byte padding edge. */
        char hex[65];
        CHECK(nova_sha256_hex(NULL, 0, hex) == 1);
        CHECK(strcmp(hex, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855") == 0);
        CHECK(nova_sha256_hex((const unsigned char *)"abc", 3, hex) == 1);
        CHECK(strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") == 0);
        CHECK(nova_sha256_hex((const unsigned char *)"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", 56, hex) == 1);
        CHECK(strcmp(hex, "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1") == 0);
        CHECK(nova_sha256_hex(NULL, 3, hex) == 0);
        CHECK(nova_sha256_hex((const unsigned char *)"abc", 3, NULL) == 0);
    }

    /* Update version/rollout gates (v0.3.16): same vectors as TS/Go/Rust. */
    {
        int out = -99;
        CHECK(nova_compare_versions("0.10.0", "0.9.9", &out) == 1 && out > 0);
        CHECK(nova_compare_versions("v1.2.3", "1.2.3", &out) == 1 && out == 0);
        CHECK(nova_compare_versions("1.0.0-beta", "1.0.0", &out) == 1 && out == 0);
        CHECK(nova_compare_versions("0.3.12", "0.3.16", &out) == 1 && out < 0);
        out = -99;
        CHECK(nova_compare_versions(NULL, "1.0.0", &out) == 0 && out == -99);
        CHECK(nova_rollout_bucket("i1", "app", "1.0.0", &out) == 1 && out == 48);
        CHECK(nova_rollout_bucket("install-1", "NexusRMM", "0.1.67", &out) == 1 && out == 4);
        CHECK(nova_in_rollout("i1", "app", "1.0.0", 48, &out) == 1 && out == 0);
        CHECK(nova_in_rollout("i1", "app", "1.0.0", 49, &out) == 1 && out == 1);
        CHECK(nova_in_rollout("i1", "app", "1.0.0", 0, &out) == 1 && out == 0);
        CHECK(nova_in_rollout("i1", "app", "1.0.0", 100, &out) == 1 && out == 1);
        out = -99;
        CHECK(nova_in_rollout(NULL, "app", "1.0.0", 50, &out) == 0 && out == -99);
    }
    /* Safe redirect (v0.3.16): same vectors as TS/Go/Rust. */
    {
        char buf[64];
        CHECK(nova_is_safe_redirect_path("/dashboard?next=%2Fhome") == 1);
        CHECK(nova_is_safe_redirect_path("//evil.example") == 0);
        CHECK(nova_is_safe_redirect_path("/\\evil.example") == 0);
        CHECK(nova_is_safe_redirect_path("/\t/evil.example") == 0);
        CHECK(nova_is_safe_redirect_path("/%2fevil.example") == 0);
        CHECK(nova_is_safe_redirect_path("/%5Cevil.example") == 0);
        CHECK(nova_is_safe_redirect_path(NULL) == 0);
        CHECK(nova_safe_redirect_path("//evil.example", "/home", buf, sizeof buf) == 1
              && strcmp(buf, "/home") == 0);
        CHECK(nova_safe_redirect_path(NULL, "//evil.example", buf, sizeof buf) == 1
              && strcmp(buf, "/") == 0);
        CHECK(nova_safe_redirect_path("/ok", "/home", buf, 3) == 0);
        CHECK(nova_safe_redirect_path("/ok", "/home", NULL, 64) == 0);
    }

    /* Scanner bounds + pattern. */
    if (!conf_section("scannerBounds")) return;
    const char *bounds_section = conf_cur;
    conf_cur = bounds_section;
    CHECK(conf_int("maxScanBytes") == (long long)NOVA_MAX_SCAN_BYTES);
    conf_cur = bounds_section;
    CHECK(conf_int("maxFrameDimension") == NOVA_MAX_FRAME_DIMENSION);
    conf_cur = bounds_section;
    CHECK(conf_int("maxFrameBytes") == (long long)NOVA_MAX_FRAME_BYTES);
    conf_cur = bounds_section;
    CHECK(conf_int("maxClipboardBytes") == NOVA_MAX_CLIPBOARD_BYTES);
    char haystack[128], pattern[64];
    conf_cur = bounds_section;
    conf_string("patternHaystack", haystack, sizeof(haystack));
    conf_cur = bounds_section;
    /* "pattern" alone: search past patternHaystack/patternOffset keys. */
    {
        const char *pat_at = strstr(bounds_section, "\"pattern\":");
        if (!pat_at) { conf_fail("pattern"); return; }
        conf_cur = pat_at;
        conf_string("pattern", pattern, sizeof(pattern));
    }
    conf_cur = bounds_section;
    long long offset = conf_int("patternOffset");
    CHECK(nova_pattern_find((const unsigned char *)haystack, strlen(haystack),
                            (const unsigned char *)pattern, strlen(pattern)) == offset);
    CHECK(nova_scan_size_ok((size_t)NOVA_MAX_SCAN_BYTES, 0) == 1);
    CHECK(nova_scan_size_ok((size_t)NOVA_MAX_SCAN_BYTES + 1, 0) == 0);

    /* Media seams: validation real, channels not implemented. */
    if (!conf_section("mediaSeams")) return;
    const char *seams_section = conf_cur;
    const char *audio_at = strstr(seams_section, "\"audioValid\"");
    if (!audio_at) { conf_fail("audioValid"); return; }
    const char *audio_obj = strchr(audio_at, '{');
    conf_cur = audio_obj; int consent = conf_bool("consent");
    conf_cur = audio_obj; conf_string("direction", str2, sizeof(str2));
    int direction = strcmp(str2, "client_to_host") == 0 ? 1 : 0;
    conf_cur = audio_obj; conf_string("codec", str, sizeof(str));
    CHECK(strcmp(str, "opus") == 0);
    conf_cur = audio_obj; long long rate = conf_int("sampleRateHz");
    conf_cur = audio_obj; long long channels = conf_int("channels");
    conf_cur = audio_obj; long long bitrate = conf_int("maxBitrateKbps");
    CHECK(nova_validate_audio_request(consent, direction, (int)rate,
                                      (int)channels, (int)bitrate) == 1);
    conf_cur = seams_section;
    int audio_no_consent = conf_bool("audioNoConsentValid");
    CHECK(nova_validate_audio_request(0, direction, (int)rate,
                                      (int)channels, (int)bitrate) == audio_no_consent);
    const char *clip_at = strstr(seams_section, "\"clipboardValid\"");
    if (!clip_at) { conf_fail("clipboardValid"); return; }
    const char *clip_obj = strchr(clip_at, '{');
    conf_cur = clip_obj; consent = conf_bool("consent");
    conf_cur = clip_obj; conf_string("direction", str2, sizeof(str2));
    direction = strcmp(str2, "bidirectional") == 0 ? 2
                : strcmp(str2, "client_to_host") == 0 ? 1 : 0;
    conf_cur = clip_obj; conf_string("format", str, sizeof(str));
    CHECK(strcmp(str, "text/plain") == 0);
    conf_cur = clip_obj; long long max_bytes = conf_int("maxBytes");
    CHECK(nova_validate_clipboard_request(consent, direction, (int)max_bytes) == 1);
    conf_cur = seams_section;
    int clip_oversize = conf_bool("clipboardOversizeValid");
    CHECK(nova_validate_clipboard_request(consent, direction,
                                          NOVA_MAX_CLIPBOARD_BYTES + 1) == clip_oversize);
    conf_cur = seams_section;
    conf_string("audioReason", str, sizeof(str));
    CHECK(strcmp(str, "audio_not_implemented") == 0);
    conf_cur = seams_section;
    conf_string("clipboardReason", str, sizeof(str));
    CHECK(strcmp(str, "clipboard_not_implemented") == 0);
    conf_cur = seams_section;
    CHECK(conf_bool("hardwareEncode") == 0);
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
    CHECK(strcmp(nova_kernel_version(), "0.3.16") == 0);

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

    /* Clipboard sync core + audio PCM pipeline (v0.3.16 C parity;
     * mirrors the Rust parity tests; capabilities stay false -- the
     * handshake conformance below still refuses media.audio/clipboard). */
    {
        const char *reason = NULL;
        char hash_hex[9] = {0};
        uint64_t seq = 0;
        nova_clipboard_sync host, client;
        CHECK(nova_clipboard_sync_init(&host, 1, 2, 16, 0, &reason) == 1);
        CHECK(nova_clipboard_sync_init(&client, 1, 2, 16, 1, &reason) == 1);
        CHECK(nova_clipboard_sync_init(&client, 0, 2, 16, 1, &reason) == 0
              && strcmp(reason, "invalid_clipboard_request") == 0);
        CHECK(nova_clipboard_sync_init(&client, 1, 2, 16, 1, &reason) == 1);
        CHECK(nova_clipboard_offer_local(&host, (const unsigned char *)"hello", 5,
                                         &seq, hash_hex, &reason) == 1 && seq == 1);
        char expect_hex[9] = {0};
        nova_clipboard_text_hash((const unsigned char *)"hello", 5, expect_hex);
        CHECK(strcmp(hash_hex, expect_hex) == 0);
        CHECK(nova_clipboard_offer_local(&host, (const unsigned char *)"hello", 5,
                                         &seq, NULL, &reason) == 0
              && strcmp(reason, "clipboard_unchanged") == 0);
        CHECK(nova_clipboard_accept_remote(&client, 0, 1,
                                           (const unsigned char *)"hello", 5, 5,
                                           hash_hex, &reason) == 1);
        CHECK(nova_clipboard_accept_remote(&client, 0, 1,
                                           (const unsigned char *)"hello", 5, 5,
                                           hash_hex, &reason) == 0
              && strcmp(reason, "clipboard_stale") == 0);
        /* Echo of text we just offered is refused, never re-applied. */
        CHECK(nova_clipboard_accept_remote(&host, 1, 9,
                                           (const unsigned char *)"hello", 5, 5,
                                           hash_hex, &reason) == 0
              && strcmp(reason, "clipboard_echo") == 0);
        CHECK(nova_clipboard_accept_remote(&host, 1, 10,
                                           (const unsigned char *)"hello", 5, 5,
                                           "deadbeef", &reason) == 0
              && strcmp(reason, "clipboard_hash_mismatch") == 0);
        CHECK(nova_clipboard_accept_remote(&host, 0, 11,
                                           (const unsigned char *)"hello", 5, 5,
                                           hash_hex, &reason) == 0
              && strcmp(reason, "clipboard_wrong_origin") == 0);
        CHECK(nova_clipboard_offer_local(&host,
                                         (const unsigned char *)"xxxxxxxxxxxxxxxxx", 17,
                                         &seq, NULL, &reason) == 0
              && strcmp(reason, "clipboard_too_large") == 0);
        nova_clipboard_sync one_way;
        CHECK(nova_clipboard_sync_init(&one_way, 1, 0, 16, 1, &reason) == 1);
        CHECK(nova_clipboard_offer_local(&one_way, (const unsigned char *)"x", 1,
                                         &seq, NULL, &reason) == 0
              && strcmp(reason, "clipboard_direction_denied") == 0);

        CHECK(nova_expected_pcm_bytes(48000, 2, 20) == 3840);
        CHECK(nova_expected_pcm_bytes(48000, 2, 15) == 0);
        CHECK(nova_expected_pcm_bytes(44100, 1, 10) == 882);
        nova_audio_packetizer packetizer;
        CHECK(nova_audio_packetizer_init(&packetizer, 1, 0, 48000, 2, 128, &reason) == 1);
        static unsigned char silent_pcm[3840];
        nova_audio_packet packet;
        CHECK(nova_audio_packetizer_push(&packetizer, silent_pcm, sizeof(silent_pcm),
                                         20, 0, &packet, &reason) == 1
              && packet.silence == 1 && packet.encoded == 0 && packet.seq == 1);
        CHECK(nova_audio_packetizer_push(&packetizer, silent_pcm, 100,
                                         20, 20, &packet, &reason) == 0
              && strcmp(reason, "invalid_audio_frame") == 0);
        static unsigned char loud_pcm[3840];
        for (size_t i = 0; i < sizeof(loud_pcm); i += 2) {
            loud_pcm[i] = 0x00; loud_pcm[i + 1] = 0x40; /* 16384 LE */
        }
        CHECK(nova_audio_packetizer_push(&packetizer, loud_pcm, sizeof(loud_pcm),
                                         20, 40, &packet, &reason) == 1
              && packet.silence == 0 && fabs(packet.peak - 0.5) < 1e-9);

        uint64_t storage[2];
        nova_audio_jitter_buffer jitter;
        uint64_t popped = 0;
        CHECK(nova_audio_jitter_init(&jitter, storage, 2, 2) == 1);
        CHECK(nova_audio_jitter_push(&jitter, 2, &reason) == 1);
        CHECK(nova_audio_jitter_push(&jitter, 4, &reason) == 1);
        CHECK(nova_audio_jitter_push(&jitter, 4, &reason) == 0
              && strcmp(reason, "audio_packet_duplicate") == 0);
        CHECK(nova_audio_jitter_push(&jitter, 5, &reason) == 0
              && strcmp(reason, "audio_jitter_overflow") == 0);
        CHECK(nova_audio_jitter_pop(&jitter, &popped) == 1 && popped == 2);
        CHECK(nova_audio_jitter_pop(&jitter, &popped) == 0);
        CHECK(nova_audio_jitter_skip_gap(&jitter) == 1);
        CHECK(nova_audio_jitter_pop(&jitter, &popped) == 1 && popped == 4);
        CHECK(nova_audio_jitter_push(&jitter, 3, &reason) == 0
              && strcmp(reason, "audio_packet_late") == 0);
    }

    run_conformance();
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
