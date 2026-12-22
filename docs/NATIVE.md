# Nova Engine — Native components (v0.2.0)

Direction (Gustavo, 2026-12-21): use **C, Rust, and Go where they make a
measured difference** in the one unified engine. This release adds native
implementations of the CPU-bound hot paths only. I/O and policy primitives
(pipeline, scheduler, resilience, network origin, signed updates, licensing
hooks) stay in TypeScript — porting them would add surface without a
measured win. **Excluded as always: Nexus Workspace / NovaNexus** (own engine).

Proprietary, not open source — see `LICENSE`. The repository is public by
the owner's choice; visibility grants no rights.

## What landed where, and why

| Component | Path | Contents | Why this language |
|---|---|---|---|
| Rust crate `nova-engine-native` | `native/rust/` | Keyed `BaselineAnomaly`, `RateLimiter`, `NovaCache` (TTL/LRU), `redact_secrets`, `timing_safe_equal`, `SeverityRouter`, `DispositionLearner`, plus a C ABI (`nova_engine_ffi.h`, staticlib/cdylib). Zero dependencies. | Fastest keyed cache/redact measured; memory-safe embedding in agents/scanners; C ABI lets any host call the kernel steps. |
| C kernel | `native/c/` | `nova_ewma_observe`, `nova_token_bucket_allow`, `nova_timing_safe_equal`, `nova_severity_route_ai`, `nova_redact_secrets`. No allocation except large-input redaction scratch. | Kernel steps for callers that pre-resolve series/buckets (fixed agent metrics, embedded): ~40M anomaly steps/s, ~253M bucket steps/s measured. Key hashing stays in Rust/Go/TS. |
| Go module | `native/go/` | Same interfaces as Rust (anomaly, rate limiter, cache, redact, severity, disposition, timing-safe), stdlib only, mutex-guarded for concurrent hosts. | For Go services/agents that need the same semantics natively; cache/redact beat TS, keyed anomaly/rate do not (below). |

Semantics mirror the TypeScript versions (same math and defaults; severity
AI 1–6 / human 7+), verified by matching test cases in all four
implementations, including the EWMA spike z-score (543.9 in TS, Rust FFI,
and C). Two deliberate differences:

- Rate limiters (TS, Rust, Go) are **strictly bounded** at `maxKeys` and
  eviction never resets a client's quota (v0.2.2): when full, only a
  fully-refilled bucket may be evicted; if none is fully refilled, new keys
  are denied fail-closed rather than evicting a depleted bucket, so a
  fresh-key flood cannot flush a victim back to a full bucket. The C kernel
  is stateless — the caller owns the bucket table and must apply the same
  policy, using `nova_token_bucket_fully_refilled()` (see
  `native/c/nova_kernel.h`).
- Native caches omit single-flight loading (async orchestration): hosts
  load outside the lock and `set` the result.

## Measured results (same host, same session, 2026-12-22)

Sandbox VM, AMD EPYC 9D25 x4, shared/throttled CPU — absolute numbers swing
between runs (TS cache-get ranged 1.43M–1.83M ops/s across runs); treat
ratios as approximate and re-run on target hardware. Same op counts and
inputs as `bench/bench.mjs`; native benches format keys per op where the TS
bench does.

| Operation | TypeScript | Rust | Go | C kernel |
|---|---:|---:|---:|---:|
| Cache set 100k | 1.19M ops/s | **2.11M (1.8×)** | 2.20M\* | — |
| Cache get 100k | 1.67M ops/s | **5.13M (3.1×)** | 4.66M (2.8×) | — |
| Anomaly observe 200k (keyed) | 7.88M ops/s | 7.73M (1.0×) | 4.96M (0.6×) | 39.7M† |
| Rate-limiter allow 200k (keyed) | 5.08M ops/s | **7.62M (1.5×)** | 4.15M (0.8×) | 253M† |
| Redact secrets 50k | 0.68M ops/s | **2.42M (3.6×)** | 1.83M (2.7×) | 2.23M (3.3×) |

\* Go cache-set bench overwrites the same 100k keys (steady state), TS/Rust
insert 100k fresh keys — not directly comparable.
† C kernel steps exclude key formatting/hashing and (for the bucket) clock
reads; the caller pre-resolves the series/bucket and supplies time. That is
the honest shape for fixed-series agents, and not comparable to the keyed
rows.

Honest read:

- **Rust wins where it matters**: cache get 3.1×, redact 3.6×, rate limiter
  1.5×. Keyed anomaly is parity with TS (~1.0×) because key formatting +
  hashing + `sin` dominate the EWMA math; the win there is the pre-resolved
  kernel step (C ABI / C kernel, ~5× the keyed rate).
- **C kernel** redact (2.23M) is close to but not faster than Rust (2.42M)
  after first-char dispatch + stack scratch (was 1.69M with per-call malloc
  and try-every-key scanning). Its value is the allocation-free kernel steps
  and embeddability, not beating Rust at string scanning.
- **Go** beats TS on cache get (2.8×) and redact (2.7×) but is slower than
  TS on keyed anomaly (0.6×) and rate limiting (0.8×) in this shape
  (mutex + `fmt.Sprintf` key formatting). Its value is same-semantics
  availability inside Go hosts with concurrency safety, not raw speed there.

## Build / test / bench

```sh
# TypeScript (unchanged)
npm install && npm test && npm run bench

# Rust (zero dependencies; builds offline)
cd native/rust && cargo test --release && cargo run --release --bin nova-bench
# C ABI artifacts: target/release/libnova_engine_native.{a,so}, header nova_engine_ffi.h

# C kernel
cd native/c
cc -O2 -std=c11 -Wall -Wextra -o test_kernel test_kernel.c nova_kernel.c -lm
./test_kernel && ./test_kernel --bench

# Go (stdlib only)
cd native/go && go vet ./... && go test ./... && go test -run '^$' -bench . -benchtime 2000000x
```

Verified 2026-12-22 on this host: TS 25/25 tests, Rust 18/18, C kernel
suite pass, Go suite pass + `go vet` clean, and a C program linking the
Rust staticlib through `nova_engine_ffi.h` (version, EWMA spike, severity
routing, constant-time compare). Not yet verified: Windows/macOS builds,
ARM, and integration into Eyeofhorus/NexusRMM (hosts still run the TS
engine; native adoption is per-host, behind their adapters).
