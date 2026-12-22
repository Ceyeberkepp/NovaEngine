//! Same-shape benchmarks as `bench/bench.mjs` (same op counts and inputs,
//! per-op key formatting included where the TS bench formats keys) so the
//! numbers in docs/NATIVE.md compare like with like on the same host.
use nova_engine_native::{redact_secrets, BaselineAnomaly, NovaCache, RateLimiter};
use std::hint::black_box;
use std::time::Instant;

fn report(label: &str, ops: u64, start: Instant, extra: String) {
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    println!("{label} ops={ops}: {ms:.1}ms, {:.0} ops/s{extra}", ops as f64 / (ms / 1000.0));
}

fn main() {
    println!("Nova Engine native bench (rust) — version {}", nova_engine_native::NOVA_ENGINE_VERSION);

    // cache set/get 100k, keys formatted per op like TS `k${i}`
    let mut cache: NovaCache<i64> = NovaCache::new(100_000, 60_000);
    let t = Instant::now();
    for i in 0..100_000i64 {
        cache.set(&format!("k{i}"), i, None, &[], 0);
    }
    report("cache set", 100_000, t, String::new());
    let t = Instant::now();
    let mut hits = 0u64;
    for i in 0..100_000i64 {
        if cache.get(&format!("k{i}"), 1).is_some() {
            hits += 1;
        }
    }
    report("cache get", 100_000, t, format!(" hits={hits} stats={:?}", cache.stats()));

    // baseline-anomaly observe 200k, host{i%100}, 50+sin(i)*5
    let mut anomaly = BaselineAnomaly::default();
    let t = Instant::now();
    let mut anomalies = 0u64;
    for i in 0..200_000u64 {
        if anomaly.observe(&format!("host{}", i % 100), 50.0 + (i as f64).sin() * 5.0).anomaly {
            anomalies += 1;
        }
    }
    report("baseline-anomaly observe", 200_000, t, format!(" anomalies={anomalies}"));

    // rate-limiter allow 200k, key{i%1000}, huge capacity/refill like TS bench
    let mut rl = RateLimiter::new(1e9, 1e9);
    let t = Instant::now();
    let mut allowed = 0u64;
    for i in 0..200_000u64 {
        if rl.allow(&format!("key{}", i % 1000)) {
            allowed += 1;
        }
    }
    report("rate-limiter allow", 200_000, t, format!(" allowed={allowed}"));

    // redactSecrets 50k, same literal input as TS bench
    let t = Instant::now();
    let mut total_len = 0usize;
    for _ in 0..50_000 {
        total_len += black_box(redact_secrets("login failed password=<redacted>")).len();
    }
    report("redact_secrets", 50_000, t, format!(" out_len_total={total_len}"));
}
