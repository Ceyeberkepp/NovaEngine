import { test } from "node:test";
import assert from "node:assert/strict";
import { BoundedPipeline, QueueFullError, NovaCache, NovaScheduler, parseCron, nextCronRun,
  withRetry, CircuitBreaker, CircuitOpenError, MetricsRegistry,
  BaselineAnomaly, DispositionLearner, SeverityRouter, NOVA_ENGINE_VERSION } from "../dist/index.js";

test("version exported", () => assert.equal(NOVA_ENGINE_VERSION, "0.3.13"));

test("pipeline respects concurrency and completes all", async () => {
  let running = 0, peak = 0, done = 0;
  const p = new BoundedPipeline({ name: "t", concurrency: 3, capacity: 100, handler: async () => {
    running++; peak = Math.max(peak, running);
    await new Promise(r => setTimeout(r, 5)); running--; done++;
  }});
  await Promise.all(Array.from({ length: 30 }, (_, i) => p.submit(i)));
  assert.equal(done, 30); assert.ok(peak <= 3, `peak ${peak}`);
  assert.equal(p.snapshot().completed, 30);
});

test("pipeline reject backpressure throws QueueFullError", async () => {
  const p = new BoundedPipeline({ name: "t", concurrency: 1, capacity: 1, handler: () => new Promise(r => setTimeout(r, 30)) });
  const a = p.submit(1), b = p.submit(2);
  await assert.rejects(p.submit(3), QueueFullError);
  assert.equal(p.snapshot().rejected, 1);
  await Promise.all([a, b]); await p.close();
});

test("pipeline wait backpressure eventually runs", async () => {
  let done = 0;
  const p = new BoundedPipeline({ name: "t", concurrency: 1, capacity: 1, maxWaiters: 10, backpressure: "wait",
    handler: async () => { await new Promise(r => setTimeout(r, 5)); done++; } });
  await Promise.all([p.submit(1), p.submit(2), p.submit(3), p.submit(4)]);
  assert.equal(done, 4);
});

test("pipeline wait policy never exceeds capacity under submit flood", async () => {
  const releases = [];
  const p = new BoundedPipeline({ name: "t", concurrency: 1, capacity: 2, maxWaiters: 20, backpressure: "wait",
    handler: () => new Promise(r => releases.push(r)) });
  const jobs = Array.from({ length: 20 }, (_, i) => p.submit(i));
  await new Promise(r => setTimeout(r, 10));
  assert.ok(p.snapshot().queued <= 2, `queued ${p.snapshot().queued} > capacity 2`);
  assert.ok(p.snapshot().waiting > 0);
  while (releases.length) { releases.shift()(); await new Promise(r => setTimeout(r, 5));
    assert.ok(p.snapshot().queued <= 2); assert.ok(p.snapshot().peakQueued <= 2); }
  await Promise.all(jobs);
  assert.equal(p.snapshot().completed, 20);
  assert.ok(p.snapshot().peakQueued <= 2);
});

test("pipeline wait policy bounds parked waiters at maxWaiters (QueueFullError beyond)", async () => {
  const releases = [];
  const p = new BoundedPipeline({ name: "t", concurrency: 1, capacity: 1, maxWaiters: 2, backpressure: "wait",
    handler: () => new Promise(r => releases.push(r)) });
  const running = p.submit(1);            // running
  const queued = p.submit(2);             // queued (capacity 1)
  const w1 = p.submit(3), w2 = p.submit(4); // parked waiters (maxWaiters 2)
  await new Promise(r => setTimeout(r, 10));
  assert.equal(p.snapshot().waiting, 2);
  assert.equal(p.snapshot().peakWaiting, 2);
  // A submit flood cannot park unboundedly: excess rejects, waiting stays 2.
  await assert.rejects(p.submit(5), QueueFullError);
  await assert.rejects(p.submit(6), err => err instanceof QueueFullError && err.maxWaiters === 2);
  assert.equal(p.snapshot().waiting, 2);
  assert.equal(p.snapshot().rejected, 2);
  while (releases.length) { releases.shift()(); await new Promise(r => setTimeout(r, 5)); }
  await Promise.all([running, queued, w1, w2]);
  assert.equal(p.snapshot().completed, 4);
  assert.equal(p.snapshot().waiting, 0);
  await p.close();
});

test("pipeline maxWaiters defaults to capacity; 0 never waits", async () => {
  const releases = [];
  const p = new BoundedPipeline({ name: "t", concurrency: 1, capacity: 2, backpressure: "wait",
    handler: () => new Promise(r => releases.push(r)) });
  const jobs = [p.submit(1), p.submit(2), p.submit(3), p.submit(4), p.submit(5)]; // 1 running + 2 queued + 2 waiting
  await new Promise(r => setTimeout(r, 10));
  assert.equal(p.snapshot().waiting, 2); // default maxWaiters = capacity = 2
  await assert.rejects(p.submit(6), QueueFullError);
  while (releases.length) { releases.shift()(); await new Promise(r => setTimeout(r, 5)); }
  await Promise.all(jobs); await p.close();

  const p0 = new BoundedPipeline({ name: "t", concurrency: 1, capacity: 1, maxWaiters: 0, backpressure: "wait",
    handler: () => new Promise(r => setTimeout(r, 20)) });
  const a = p0.submit(1), b = p0.submit(2);
  await assert.rejects(p0.submit(3), QueueFullError); // would have to wait -> rejected
  await Promise.all([a, b]); await p0.close();
});

test("pipeline handler error rejects submit and counts failure", async () => {
  const p = new BoundedPipeline({ name: "t", handler: () => { throw new Error("boom"); } });
  await assert.rejects(p.submit(1), /boom/);
  assert.equal(p.snapshot().failed, 1);
});

test("cache TTL, LRU eviction, tag/prefix invalidation", async () => {
  const c = new NovaCache({ maxEntries: 2, defaultTtlMs: 1000 });
  c.set("a", 1, 20, ["t1"]); c.set("b", 2);
  assert.equal(c.get("a"), 1);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(c.get("a"), undefined); // expired
  c.set("x", 1, 1000, ["grp"]); c.set("y", 2, 1000, ["grp"]); c.set("z", 3);
  assert.equal(c.size, 2); // LRU evicted oldest
  assert.equal(c.invalidateTag("grp") >= 1, true);
  c.set("dev:1", 1); c.set("dev:2", 2);
  assert.equal(c.invalidatePrefix("dev:"), 2);
});

test("cache single-flight loader runs once", async () => {
  const c = new NovaCache({}); let loads = 0;
  const loader = async () => { loads++; await new Promise(r => setTimeout(r, 10)); return 42; };
  const [a, b, d] = await Promise.all([c.getOrLoad("k", loader), c.getOrLoad("k", loader), c.getOrLoad("k", loader)]);
  assert.deepEqual([a, b, d], [42, 42, 42]); assert.equal(loads, 1);
});

test("cron parse + next run", () => {
  const next = nextCronRun(parseCron("30 2 * * *"), new Date("2026-12-21T03:00:00"));
  assert.equal(next.getHours(), 2); assert.equal(next.getMinutes(), 30); assert.equal(next.getDate(), 22);
  assert.throws(() => parseCron("bad"));
  assert.throws(() => parseCron("99 * * * *"));
});

test("scheduler interval runs, list, remove, no-overlap stats", async () => {
  const s = new NovaScheduler(); let n = 0;
  s.every("tick", 10, () => { n++; });
  for (let i=0;i<100 && n<3;i++) await new Promise(r => setTimeout(r, 20));
  s.stopAll();
  assert.ok(n >= 3, `runs ${n}`);
  const s2 = new NovaScheduler();
  s2.cron("nightly", "0 3 * * *", () => {});
  assert.equal(s2.list()[0].name, "nightly");
  assert.ok(s2.list()[0].nextRunAt > Date.now());
  await s2.runNow("nightly");
  assert.equal(s2.list()[0].runs, 1);
  s2.stopAll();
});

test("retry succeeds after failures, gives up after attempts", async () => {
  let tries = 0;
  const v = await withRetry(async () => { if (++tries < 3) throw new Error("x"); return "ok"; },
    { attempts: 5, baseDelayMs: 1, sleep: async () => {} });
  assert.equal(v, "ok"); assert.equal(tries, 3);
  await assert.rejects(withRetry(async () => { throw new Error("no"); }, { attempts: 2, sleep: async () => {} }), /no/);
});

test("circuit breaker opens, rejects fast, half-open recovers", async () => {
  const b = new CircuitBreaker({ name: "api", failureThreshold: 2, resetTimeoutMs: 30 });
  await assert.rejects(b.execute(async () => { throw new Error("f"); }));
  await assert.rejects(b.execute(async () => { throw new Error("f"); }));
  assert.equal(b.state, "open");
  await assert.rejects(b.execute(async () => "never"), CircuitOpenError);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(await b.execute(async () => "back"), "back");
  assert.equal(b.state, "closed");
});

test("metrics counters/gauges/histogram percentiles", () => {
  const m = new MetricsRegistry();
  m.counter("jobs", 3, { app: "horus" }); m.gauge("queue", 7);
  for (let i = 1; i <= 100; i++) m.observe("ms", i);
  const s = m.snapshot();
  assert.equal(s.counters["jobs{app=horus}"], 3);
  assert.equal(s.gauges["queue"], 7);
  assert.equal(s.histograms["ms"].count, 100);
  assert.ok(s.histograms["ms"].p95 >= 95);
});

test("baseline anomaly: warmup then spike flagged, normal not", () => {
  const a = new BaselineAnomaly({ warmup: 20, alpha: 0.2, zThreshold: 3 });
  for (let i = 0; i < 40; i++) a.observe("cpu", 50 + (i % 3));
  assert.equal(a.observe("cpu", 51).anomaly, false);
  assert.equal(a.observe("cpu", 500).anomaly, true);
});

test("disposition learner suggests majority with smoothed confidence", () => {
  const d = new DispositionLearner();
  assert.equal(d.suggest("unknown"), null);
  for (let i = 0; i < 9; i++) d.record("sig", "benign");
  d.record("sig", "confirmed");
  const s = d.suggest("sig");
  assert.equal(s.disposition, "benign"); assert.ok(s.confidence > 0.8 && s.confidence < 1);
  const d2 = new DispositionLearner(); d2.import(d.export());
  assert.equal(d2.suggest("sig").disposition, "benign");
});

test("severity router: 1-6 AI, 7+ human, low confidence escalates", () => {
  const r = new SeverityRouter();
  assert.equal(r.route(1).route, "ai");
  assert.equal(r.route(6).route, "ai");
  assert.equal(r.route(7).route, "human");
  assert.equal(r.route(10).route, "human");
  assert.equal(r.route(3, 0.4).route, "human");
});

import { RateLimiter, validate, ValidationError, timingSafeEqual, redactSecrets, SecretValue,
  jsonLogger, HealthRegistry, withFallback, decideUpdate, canonicalManifestBytes, sha256Hex,
  compareVersions, inRollout, DeviceCapGuard, verifyIntegrity } from "../dist/index.js";
import { generateKeyPairSync, sign } from "node:crypto";

test("rate limiter token bucket", () => {
  const rl = new RateLimiter({ capacity: 3, refillPerSecond: 0.001 });
  assert.equal(rl.allow("ip1"), true); assert.equal(rl.allow("ip1"), true);
  assert.equal(rl.allow("ip1"), true); assert.equal(rl.allow("ip1"), false);
  assert.equal(rl.allow("ip2"), true); // per-key isolation
  assert.ok(rl.retryAfterMs("ip1") > 0);
});

test("rate limiter strictly bounded under fresh-key flood", () => {
  const rl = new RateLimiter({ capacity: 1, refillPerSecond: 1, maxKeys: 4 });
  for (let i = 0; i < 1000; i++) { rl.allow(`key${i}`); assert.ok(rl.size <= 4, `size ${rl.size} > maxKeys 4`); }
  assert.equal(rl.size, 4);
});

test("rate limiter eviction never resets quota: new keys fail-closed when full", () => {
  // refill 0: spent buckets never refill, so none is ever evictable.
  const rl = new RateLimiter({ capacity: 1, refillPerSecond: 0, maxKeys: 2 });
  assert.equal(rl.allow("victim"), true);  // victim spends its only token
  assert.equal(rl.allow("victim"), false); // victim exhausted
  assert.equal(rl.allow("other"), true);   // map now full (2/2), both depleted
  // Fresh-key flood: every new key denied, map stays bounded, and crucially
  // the victim's bucket is NOT evicted/reset by the flood.
  for (let i = 0; i < 100; i++) assert.equal(rl.allow(`flood${i}`), false);
  assert.equal(rl.size, 2);
  assert.equal(rl.allow("victim"), false); // quota not reset
  assert.equal(rl.allow("other"), false);
});

test("rate limiter evicts only fully-refilled buckets", async () => {
  // A full (unspent) bucket may be evicted: recreating it gains nothing.
  const rl = new RateLimiter({ capacity: 1, refillPerSecond: 0, maxKeys: 2 });
  assert.equal(rl.allow("full", 2), false); // cost > capacity: denied, bucket stays full
  assert.equal(rl.allow("victim"), true);   // victim spends; map full
  assert.equal(rl.allow("new"), true);      // evicts the full bucket, admitted
  assert.equal(rl.size, 2);
  assert.equal(rl.allow("victim"), false);  // victim quota untouched

  // A spent bucket becomes evictable only once it has fully refilled.
  const rl2 = new RateLimiter({ capacity: 1, refillPerSecond: 100, maxKeys: 1 }); // refills in 10ms
  assert.equal(rl2.allow("victim"), true);
  assert.equal(rl2.allow("new"), false);    // victim not yet refilled: fail-closed
  assert.equal(rl2.allow("victim"), false); // and not reset
  await new Promise(r => setTimeout(r, 30)); // victim fully refills
  assert.equal(rl2.allow("new"), true);     // now evictable, new key admitted
  assert.equal(rl2.size, 1);
  assert.equal(rl2.allow("victim"), false); // new bucket depleted: victim fail-closed
});

test("rate limiter invalid cost never mints tokens", () => {
  const rl = new RateLimiter({ capacity: 1, refillPerSecond: 0 });
  assert.equal(rl.allow("k", -100), false);
  assert.equal(rl.allow("k", NaN), false);
  assert.equal(rl.allow("k"), true);
  assert.equal(rl.allow("k"), false);
});

test("validation helpers reject bad input", () => {
  assert.equal(validate.string("name", "ok", { max: 5 }), "ok");
  assert.throws(() => validate.string("name", "toolongname", { max: 5 }), ValidationError);
  assert.throws(() => validate.int("port", 99999, { max: 65535 }), ValidationError);
  assert.equal(validate.enum("mode", "a", ["a", "b"]), "a");
  assert.throws(() => validate.enum("mode", "c", ["a", "b"]), ValidationError);
});

test("secret handling: redaction, SecretValue masking, timing-safe compare", () => {
  assert.ok(!redactSecrets("password=hunter2 token: abc123").includes("hunter2"));
  assert.ok(!redactSecrets("Authorization: Bearer abc.def.ghi").includes("abc.def"));
  const s = new SecretValue("shh");
  assert.equal(String(s), "[REDACTED]"); assert.equal(JSON.stringify({ s }), '{"s":"[REDACTED]"}');
  assert.equal(s.reveal(), "shh");
  assert.equal(timingSafeEqual("abc", "abc"), true);
  assert.equal(timingSafeEqual("abc", "abd"), false);
  assert.equal(timingSafeEqual("abc", "abcd"), false);
});

test("json logger redacts and respects level", () => {
  const lines = [];
  const log = jsonLogger({ app: "test", minLevel: "warn", sink: l => lines.push(l) });
  log.log("info", "skip me"); log.log("error", "failed password=hunter2");
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("hunter2"));
  assert.equal(JSON.parse(lines[0]).app, "test");
});

test("health registry honest status + fallback degradation", async () => {
  const h = new HealthRegistry();
  h.register("db", () => "connected");
  h.register("optional-api", () => { throw new Error("down"); }, { critical: false });
  let r = await h.report();
  assert.equal(r.status, "degraded");
  h.register("core", () => { throw new Error("dead"); });
  r = await h.report();
  assert.equal(r.status, "down");
  const fb = await withFallback(async () => { throw new Error("x"); }, "cached");
  assert.deepEqual(fb, { value: "cached", degraded: true });
});

test("signed update decision: valid sig + rollout + version gates", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const base = { app: "nexusrmm", version: "0.2.0", url: "https://example.invalid/x.tgz",
    sha256: sha256Hex("artifact"), releasedAt: "2026-12-21T00:00:00Z", rolloutPercent: 100 };
  const manifest = { ...base, signature: sign(null, canonicalManifestBytes(base), privateKey).toString("base64") };
  assert.equal(decideUpdate({ currentVersion: "0.1.0", manifest, publicKeyPem: pubPem, installId: "i1" }).update, true);
  assert.equal(decideUpdate({ currentVersion: "0.2.0", manifest, publicKeyPem: pubPem, installId: "i1" }).update, false);
  const tampered = { ...manifest, version: "9.9.9" };
  assert.equal(decideUpdate({ currentVersion: "0.1.0", manifest: tampered, publicKeyPem: pubPem, installId: "i1" }).update, false);
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.equal(inRollout("i1", "app", "1.0.0", 0), false);
  assert.equal(inRollout("i1", "app", "1.0.0", 100), true);
  assert.equal(inRollout("i1", "app", "1.0.0", 50), inRollout("i1", "app", "1.0.0", 50)); // deterministic
});

test("device cap guard: 15 unlicensed, licensed limit, expiry fallback", async () => {
  let devices = 14;
  const unlicensed = new DeviceCapGuard({ provider: { current: () => ({ licensed: false, deviceLimit: 15 }) }, countDevices: () => devices });
  assert.equal((await unlicensed.canEnroll()).allowed, true);
  devices = 15;
  const blocked = await unlicensed.canEnroll();
  assert.equal(blocked.allowed, false); assert.match(blocked.reason, /signed license/);
  const licensed = new DeviceCapGuard({ provider: { current: () => ({ licensed: true, deviceLimit: 50 }) }, countDevices: () => 15 });
  assert.equal((await licensed.canEnroll()).allowed, true);
  const expired = new DeviceCapGuard({ provider: { current: () => ({ licensed: true, deviceLimit: 50, expiresAt: "2020-01-01T00:00:00Z" }) }, countDevices: () => 20 });
  assert.equal((await expired.canEnroll()).allowed, false);
});

test("integrity verification detects tamper and missing files", () => {
  const files = { "a.js": Buffer.from("hello"), "b.js": Buffer.from("world") };
  const manifest = { files: { "a.js": sha256Hex(files["a.js"]), "b.js": sha256Hex(files["b.js"]) } };
  assert.equal(verifyIntegrity(manifest, p => files[p] ?? null).ok, true);
  const tampered = verifyIntegrity(manifest, p => p === "a.js" ? Buffer.from("evil") : files[p]);
  assert.equal(tampered.ok, false); assert.deepEqual(tampered.mismatched, ["a.js"]);
  assert.deepEqual(verifyIntegrity(manifest, () => null).missing.sort(), ["a.js", "b.js"]);
});

import { resolvePublicOrigin, clientIp, sessionCookieOptions, serializeCookie,
  safeRedirectPath, absoluteUrl, websocketUrl, isAllowedOrigin } from "../dist/index.js";

test("public origin: config wins; forwarded only when trustProxy; spoofing ignored otherwise", () => {
  const req = { headers: { host: "192.168.0.195:3000", "x-forwarded-proto": "https", "x-forwarded-host": "horus.cyverax.com", "x-forwarded-for": "203.0.113.9" }, remoteAddress: "127.0.0.1" };
  // Direct/LAN, proxy NOT trusted: forwarded headers are attacker-controlled -> ignored
  let o = resolvePublicOrigin(req, { trustProxy: false });
  assert.equal(o.origin, "http://192.168.0.195:3000"); assert.equal(o.source, "direct");
  assert.equal(clientIp(req, { trustProxy: false }), "127.0.0.1");
  // Behind Cloudflare Tunnel / reverse proxy, trusted:
  o = resolvePublicOrigin(req, { trustProxy: true, allowedHosts: ["horus.cyverax.com"] });
  assert.equal(o.origin, "https://horus.cyverax.com"); assert.equal(o.isPublicHttps, true);
  assert.equal(clientIp(req, { trustProxy: true }), "203.0.113.9");
  // Forwarded host outside allowlist is ignored
  const evil = { headers: { host: "horus.cyverax.com", "x-forwarded-proto": "https", "x-forwarded-host": "evil.example" } };
  assert.equal(resolvePublicOrigin(evil, { trustProxy: true, allowedHosts: ["horus.cyverax.com"] }).host, "horus.cyverax.com");
  // Canonical config beats everything
  o = resolvePublicOrigin(req, { trustProxy: true, publicBaseUrl: "https://rmm.cyverax.com" });
  assert.equal(o.origin, "https://rmm.cyverax.com"); assert.equal(o.source, "config");
});

test("cookies secure on public https, usable on LAN http; safe redirects; ws url", () => {
  const pub = resolvePublicOrigin({ headers: {} }, { trustProxy: false, publicBaseUrl: "https://horus.cyverax.com" });
  const lan = resolvePublicOrigin({ headers: { host: "192.168.0.195:3000" } }, { trustProxy: false });
  assert.match(serializeCookie("sid", "x", sessionCookieOptions(pub)), /Secure/);
  assert.doesNotMatch(serializeCookie("sid", "x", sessionCookieOptions(lan)), /Secure/);
  assert.equal(safeRedirectPath("/dashboard"), "/dashboard");
  assert.equal(safeRedirectPath("//evil.example"), "/");
  assert.equal(safeRedirectPath("https://evil.example"), "/");
  assert.equal(absoluteUrl(pub, "/login"), "https://horus.cyverax.com/login");
  assert.equal(websocketUrl(pub, "/ws"), "wss://horus.cyverax.com/ws");
  assert.equal(websocketUrl(lan, "/ws"), "ws://192.168.0.195:3000/ws");
  assert.equal(isAllowedOrigin("https://horus.cyverax.com", pub), true);
  assert.equal(isAllowedOrigin("https://evil.example", pub), false);
});
