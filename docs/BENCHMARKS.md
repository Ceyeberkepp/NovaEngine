# Benchmarks — v0.1.0

Same-host, sandbox VM (shared/throttled CPU — treat as relative, re-run on target hardware). Command: `npm run bench`.

```

> @cyverax/nova-engine@0.1.0 build
> tsc -p tsconfig.json

Nova Engine bench — node v24.22.1, htch-runtime, AMD EPYC 9D25 126-Core Processor x4, 8GB, 2026-12-22T01:17:03.234Z
pipeline sync-handler concurrency=1 jobs=50,000: 699.4ms, 71,489 jobs/s, completed=50000
pipeline sync-handler concurrency=8 jobs=50,000: 391.0ms, 127,865 jobs/s, completed=50000
pipeline async(setImmediate) concurrency=8 jobs=20,000: 188.2ms, 106,272 jobs/s
pipeline async(setImmediate) concurrency=64 jobs=20,000: 225.0ms, 88,877 jobs/s
cache set ops=100,000: 373.8ms, 267,548 ops/s
cache get ops=100,000 hits=100,000: 291.9ms, 342,641 ops/s, stats={"size":100000,"hits":100000,"misses":0,"hitRate":1,"evictions":0,"expirations":0}
baseline-anomaly observe ops=200,000 anomalies=0: 108.5ms, 1,842,533 ops/s
memory after bench: rss=273.6MB heapUsed=128.3MB
rate-limiter allow ops=200,000 allowed=200,000: 111.8ms, 1,789,692 ops/s
validate.string ops=100,000: 7.2ms, 13,841,727 ops/s
redactSecrets ops=50,000: 291.5ms, 171,498 ops/s
```

## Native vs TypeScript — v0.2.0 (2026-12-22, same host/session)

Full method, caveats, and honest read in `docs/NATIVE.md`. Same op counts
and inputs as `bench/bench.mjs`; shared/throttled CPU, ratios approximate.

| Operation | TypeScript | Rust | Go | C kernel |
|---|---:|---:|---:|---:|
| Cache set 100k | 1.19M ops/s | 2.11M (1.8x) | 2.20M (steady-state overwrite) | — |
| Cache get 100k | 1.67M ops/s | 5.13M (3.1x) | 4.66M (2.8x) | — |
| Anomaly observe 200k (keyed) | 7.88M ops/s | 7.73M (1.0x) | 4.96M (0.6x) | 39.7M (pre-resolved step) |
| Rate-limiter allow 200k (keyed) | 5.08M ops/s | 7.62M (1.5x) | 4.15M (0.8x) | 253M (pre-resolved step) |
| Redact secrets 50k | 0.68M ops/s | 2.42M (3.6x) | 1.83M (2.7x) | 2.23M (3.3x) |
