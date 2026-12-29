// Honest same-host benchmarks. Run: npm run bench
import { BoundedPipeline, NovaCache, BaselineAnomaly, MetricsRegistry } from "../dist/index.js";
import { hostname, cpus, totalmem } from "node:os";

const fmt = n => Math.round(n).toLocaleString("en-US");
console.log(`Nova Engine bench — node ${process.version}, ${hostname()}, ${cpus()[0]?.model ?? "?"} x${cpus().length}, ${Math.round(totalmem()/2**30)}GB, ${new Date().toISOString()}`);

async function benchPipeline(concurrency, jobs) {
  let done = 0;
  const p = new BoundedPipeline({ name: "bench", concurrency, capacity: jobs, handler: () => { done++; } });
  const t0 = performance.now();
  await Promise.all(Array.from({ length: jobs }, (_, i) => p.submit(i)));
  const ms = performance.now() - t0;
  console.log(`pipeline sync-handler concurrency=${concurrency} jobs=${fmt(jobs)}: ${ms.toFixed(1)}ms, ${fmt(jobs / (ms / 1000))} jobs/s, completed=${done}`);
}
async function benchPipelineAsync(concurrency, jobs) {
  const p = new BoundedPipeline({ name: "bench", concurrency, capacity: jobs,
    handler: async () => { await new Promise(r => setImmediate(r)); } });
  const t0 = performance.now();
  await Promise.all(Array.from({ length: jobs }, (_, i) => p.submit(i)));
  const ms = performance.now() - t0;
  console.log(`pipeline async(setImmediate) concurrency=${concurrency} jobs=${fmt(jobs)}: ${ms.toFixed(1)}ms, ${fmt(jobs / (ms / 1000))} jobs/s`);
}
function benchCache(ops) {
  const c = new NovaCache({ maxEntries: 100_000, defaultTtlMs: 60_000 });
  let t0 = performance.now();
  for (let i = 0; i < ops; i++) c.set(`k${i}`, i);
  let ms = performance.now() - t0;
  console.log(`cache set ops=${fmt(ops)}: ${ms.toFixed(1)}ms, ${fmt(ops / (ms / 1000))} ops/s`);
  t0 = performance.now(); let hits = 0;
  for (let i = 0; i < ops; i++) if (c.get(`k${i}`) !== undefined) hits++;
  ms = performance.now() - t0;
  console.log(`cache get ops=${fmt(ops)} hits=${fmt(hits)}: ${ms.toFixed(1)}ms, ${fmt(ops / (ms / 1000))} ops/s, stats=${JSON.stringify(c.stats())}`);
}
function benchSmart(ops) {
  const a = new BaselineAnomaly({ warmup: 20 });
  const t0 = performance.now(); let anomalies = 0;
  for (let i = 0; i < ops; i++) if (a.observe(`host${i % 100}`, 50 + Math.sin(i) * 5).anomaly) anomalies++;
  const ms = performance.now() - t0;
  console.log(`baseline-anomaly observe ops=${fmt(ops)} anomalies=${anomalies}: ${ms.toFixed(1)}ms, ${fmt(ops / (ms / 1000))} ops/s`);
}
await benchPipeline(1, 50_000);
await benchPipeline(8, 50_000);
await benchPipelineAsync(8, 20_000);
await benchPipelineAsync(64, 20_000);
benchCache(100_000);
benchSmart(200_000);
const m = process.memoryUsage();
console.log(`memory after bench: rss=${(m.rss/2**20).toFixed(1)}MB heapUsed=${(m.heapUsed/2**20).toFixed(1)}MB`);

import { RateLimiter, validate, redactSecrets } from "../dist/index.js";
{
  const rl = new RateLimiter({ capacity: 1e9, refillPerSecond: 1e9 });
  let t0 = performance.now(); let allowed = 0;
  for (let i = 0; i < 200_000; i++) if (rl.allow(`key${i % 1000}`)) allowed++;
  let ms = performance.now() - t0;
  console.log(`rate-limiter allow ops=200,000 allowed=${fmt(allowed)}: ${ms.toFixed(1)}ms, ${fmt(200_000/(ms/1000))} ops/s`);
  t0 = performance.now();
  for (let i = 0; i < 100_000; i++) validate.string("name", "device-01", { max: 64 });
  ms = performance.now() - t0;
  console.log(`validate.string ops=100,000: ${ms.toFixed(1)}ms, ${fmt(100_000/(ms/1000))} ops/s`);
  t0 = performance.now();
  for (let i = 0; i < 50_000; i++) redactSecrets("login failed password=hunter2 from 10.0.0.1");
  ms = performance.now() - t0;
  console.log(`redactSecrets ops=50,000: ${ms.toFixed(1)}ms, ${fmt(50_000/(ms/1000))} ops/s`);
}

// ---- media + security engine (v0.3.1) ----
import { scaleBGRA, scaledGeometry, BitrateController, LockoutGuard, IocMatcher,
  BytePatternScanner, AuditHashChain } from "../dist/index.js";
{
  // 1920x1080 BGRA -> 1280x720 box downscale (the RMM remote hot path shape)
  const src = new Uint8Array(1920 * 1080 * 4);
  for (let i = 0; i < src.length; i += 4096) src[i] = i & 0xff;
  const dst = scaledGeometry(1920, 1080, 1280);
  let t0 = performance.now(); const frames = 30;
  for (let i = 0; i < frames; i++) scaleBGRA(src, 1920, 1080, dst);
  let ms = performance.now() - t0;
  console.log(`media scaleBGRA 1920x1080->${dst.width}x${dst.height} frames=${frames}: ${ms.toFixed(1)}ms, ${(frames/(ms/1000)).toFixed(1)} frames/s`);
  const bc = new BitrateController(2500, 300, 8000);
  t0 = performance.now();
  for (let i = 0; i < 200_000; i++) bc.onLossFraction(0.05, i * 6000);
  ms = performance.now() - t0;
  console.log(`media AIMD onLossFraction ops=200,000: ${ms.toFixed(1)}ms, ${fmt(200_000/(ms/1000))} ops/s`);
  const g = new LockoutGuard({});
  t0 = performance.now();
  for (let i = 0; i < 100_000; i++) g.check(`user${i % 1000}`, i);
  ms = performance.now() - t0;
  console.log(`security lockout check ops=100,000: ${ms.toFixed(1)}ms, ${fmt(100_000/(ms/1000))} ops/s`);
  const ioc = new IocMatcher({});
  for (let i = 0; i < 10_000; i++) ioc.add("domain", `evil${i}.example`, "bench");
  t0 = performance.now(); let hits = 0;
  for (let i = 0; i < 100_000; i++) if (ioc.match("domain", `cdn.evil${i % 10000}.example`)) hits++;
  ms = performance.now() - t0;
  console.log(`security IOC match (10k indicators) ops=100,000 hits=${fmt(hits)}: ${ms.toFixed(1)}ms, ${fmt(100_000/(ms/1000))} ops/s`);
  const ps = new BytePatternScanner([{ id: "p1", pattern: "EVIL-PATTERN" }]);
  const blob = Buffer.alloc(1024 * 1024, 0x61);
  t0 = performance.now();
  for (let i = 0; i < 50; i++) ps.scan(blob);
  ms = performance.now() - t0;
  console.log(`security byte-pattern scan 1MiB x50: ${ms.toFixed(1)}ms, ${(50/(ms/1000)).toFixed(1)} MiB/s`);
  const chain = new AuditHashChain({});
  t0 = performance.now();
  for (let i = 0; i < 20_000; i++) chain.append("op", "login", "device 1", i);
  ms = performance.now() - t0;
  console.log(`security audit append ops=20,000 verify=${chain.verify()}: ${ms.toFixed(1)}ms, ${fmt(20_000/(ms/1000))} ops/s`);
}
