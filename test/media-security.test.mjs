import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  NOVA_ENGINE_VERSION, scaledGeometry, scaleBGRA, BitrateController,
  lossFractionFromStats, FramePacer, LatestFrameSlot, reportMediaCapabilities,
  isTurnCredentialUsable, validateSignalingMessage, createMediaEngine,
  LockoutGuard, AuditHashChain, verifyAuditChain, validateTokenClaims,
  sessionStillValid, generateOpaqueToken, hashOpaqueToken, verifyOpaqueToken,
  normalizeIndicator, IocMatcher, HashSignatureScanner, BytePatternScanner,
  scanWithScanners, createWatermark, verifyWatermark, createSecurityEngine,
  validateAudioChannelRequest, validateClipboardSyncRequest, MAX_CLIPBOARD_BYTES,
} from "../dist/index.js";

test("version 0.3.15 media+security", () => assert.equal(NOVA_ENGINE_VERSION, "0.3.15"));

test("media geometry: 4K->1080p, odd evened, no upscale, invalid zero", () => {
  assert.deepEqual(scaledGeometry(3840, 2160, 1920), { width: 1920, height: 1080 });
  assert.deepEqual(scaledGeometry(1365, 767, 1920), { width: 1364, height: 766 });
  assert.deepEqual(scaledGeometry(800, 600, 1920), { width: 800, height: 600 });
  assert.deepEqual(scaledGeometry(0, 600), { width: 0, height: 0 });
  assert.deepEqual(scaledGeometry(NaN, 600), { width: 0, height: 0 });
});

test("media scaleBGRA box average, same-size passthrough, bad size throws", () => {
  const src = new Uint8Array([0,10,20,255, 40,50,60,255, 80,90,100,255, 120,130,140,255]);
  assert.deepEqual([...scaleBGRA(src, 2, 2, { width: 1, height: 1 })], [60, 70, 80, 255]);
  assert.equal(scaleBGRA(src, 2, 2, { width: 2, height: 2 }), src);
  assert.throws(() => scaleBGRA(src, 4, 4, { width: 2, height: 2 }));
});

test("media AIMD: heavy cut, cooldown, clean probe, bounds, material", () => {
  const c = new BitrateController(2500, 300, 8000);
  assert.equal(c.onLossFraction(0.20, 1000), 1750);
  assert.equal(c.onLossFraction(0.20, 2000), 1750); // cooldown
  assert.equal(c.onLossFraction(0, 11000), 1925);
  assert.equal(c.materialChange(2500), true);
  assert.equal(c.materialChange(2000), false);
  const floor = new BitrateController(300, 300, 8000);
  assert.equal(floor.onLossFraction(0.9, 1000), 300);
  assert.equal(c.onLossFraction(NaN, 99999), 1925); // invalid ignored
});

test("media loss fraction from RTCStats deltas; reset/empty = null", () => {
  assert.equal(lossFractionFromStats({ packetsReceived: 100, packetsLost: 0 }, { packetsReceived: 190, packetsLost: 10 }), 0.1);
  assert.equal(lossFractionFromStats({ packetsReceived: 100, packetsLost: 5 }, { packetsReceived: 100, packetsLost: 5 }), null);
  assert.equal(lossFractionFromStats({ packetsReceived: 100, packetsLost: 0 }, { packetsReceived: 50, packetsLost: 0 }), null);
});

test("media pacer drops too-fast frames; latest slot overwrites stale", () => {
  const p = new FramePacer(10); // 100ms
  assert.equal(p.shouldAccept(0), true);
  assert.equal(p.shouldAccept(50), false);
  assert.equal(p.shouldAccept(100), true);
  assert.equal(p.dropped, 1);
  const slot = new LatestFrameSlot();
  slot.put("a"); slot.put("b");
  assert.equal(slot.overwritten, 1);
  assert.equal(slot.take(), "b");
  assert.equal(slot.take(), null);
});

test("media capabilities honest: libx264 named, no hw/audio/clipboard claim", async () => {
  const caps = reportMediaCapabilities();
  assert.equal(caps.audio, false); assert.equal(caps.audioReason, "audio_not_implemented");
  assert.equal(caps.clipboard, false); assert.equal(caps.hardwareEncode, false);
  assert.match(caps.encoder, /libx264/);
  const m = createMediaEngine();
  assert.deepEqual(await m.audio.start(), { ok: false, reason: "audio_not_implemented" });
  assert.deepEqual(await m.clipboard.sync(), { ok: false, reason: "clipboard_not_implemented" });
});

test("media transport seams: TURN expiry/shape, signaling validation", () => {
  const cred = { username: "u", credential: "c", expiresAtMs: 2000, urls: ["turn:relay.example:3478"] };
  assert.equal(isTurnCredentialUsable(cred, 1000), true);
  assert.equal(isTurnCredentialUsable(cred, 2000), false);
  assert.equal(isTurnCredentialUsable({ ...cred, urls: ["http://x"] }, 1000), false);
  assert.ok(validateSignalingMessage({ type: "offer", sessionId: "s1", payload: "sdp" }));
  assert.equal(validateSignalingMessage({ type: "bogus", sessionId: "s1", payload: "" }), null);
  assert.equal(validateSignalingMessage({ type: "ice", sessionId: "s1", payload: "x".repeat(70000) }), null);
});

test("lockout: locks at threshold, exponential, success clears, window resets", () => {
  const g = new LockoutGuard({ maxFailures: 3, baseLockMs: 1000, maxLockMs: 10000, failureWindowMs: 5000 });
  assert.equal(g.recordFailure("a", 0).locked, false);
  assert.equal(g.recordFailure("a", 100).locked, false);
  const third = g.recordFailure("a", 200);
  assert.equal(third.locked, true); assert.equal(third.retryAfterMs, 1000);
  assert.equal(g.check("a", 500).locked, true);
  assert.equal(g.check("a", 1201).locked, false);
  // after lock expiry the count is still at threshold (probation): one more
  // failure relocks immediately, second episode doubles the duration
  assert.equal(g.recordFailure("a", 1300).retryAfterMs, 2000);
  g.recordSuccess("a");
  assert.equal(g.check("a", 1600).failures, 0);
  // aged-out failures reset
  g.recordFailure("b", 0);
  assert.equal(g.check("b", 6000).failures, 0);
});

test("lockout bounded fail-closed: full table never evicts live failures", () => {
  const g = new LockoutGuard({ maxFailures: 5, maxKeys: 2, failureWindowMs: 60000 });
  g.recordFailure("victim", 0); g.recordFailure("other", 0);
  const denied = g.recordFailure("newkey", 100);
  assert.equal(denied.locked, true); // fail-closed, victim count intact
  assert.equal(g.check("victim", 100).failures, 1);
  assert.equal(g.size, 2);
  // after window, aged-out entry may be evicted
  assert.equal(g.recordFailure("newkey", 70000).locked, false);
});

test("audit hash chain: verifies, tamper/reorder fails, trim keeps anchor, redacts", () => {
  const chain = new AuditHashChain({ maxEntries: 3 });
  chain.append("op", "login", "password=hunter2 ok", 1000);
  chain.append("op", "enroll", "device 1", 2000);
  chain.append("op", "remote.start", "session s1", 3000);
  chain.append("op", "remote.end", "session s1", 4000); // trims first
  assert.equal(chain.entries().length, 3);
  assert.equal(chain.verify(), true);
  assert.ok(!JSON.stringify(chain.entries()).includes("hunter2"));
  const tampered = chain.entries().map(e => ({ ...e }));
  tampered[1].details = "forged";
  assert.equal(verifyAuditChain(tampered, chain.anchor), false);
  const reordered = [chain.entries()[1], chain.entries()[0], chain.entries()[2]];
  assert.equal(verifyAuditChain(reordered, chain.anchor), false);
});

test("auth/session token separation + session idle/absolute expiry", () => {
  const auth = { kind: "auth", purpose: "login", issuedAtMs: 0, expiresAtMs: 60000 };
  assert.equal(validateTokenClaims(auth, "auth", "login", 1000).ok, true);
  assert.equal(validateTokenClaims(auth, "session", "login", 1000).ok, false);
  assert.equal(validateTokenClaims(auth, "auth", "enroll", 1000).ok, false);
  assert.equal(validateTokenClaims(auth, "auth", "login", 60000).ok, false);
  const s = { createdAtMs: 0, lastSeenAtMs: 100000 };
  assert.equal(sessionStillValid(s, 100000 + 29 * 60000), true);
  assert.equal(sessionStillValid(s, 100000 + 31 * 60000), false);
  assert.equal(sessionStillValid({ createdAtMs: 0, lastSeenAtMs: 13 * 3600000 }, 13 * 3600000), false);
});

test("opaque tokens: hash-only storage, timing-safe verify, rejects junk", () => {
  const tok = generateOpaqueToken();
  assert.ok(tok.length >= 40);
  const stored = hashOpaqueToken(tok);
  assert.equal(verifyOpaqueToken(tok, stored), true);
  assert.equal(verifyOpaqueToken(tok + "x", stored), false);
  assert.equal(verifyOpaqueToken(tok, "not-a-hash"), false);
});

test("IOC normalize + match: defang, subdomain parent, invalid refused", () => {
  assert.equal(normalizeIndicator("domain", "Evil[.]Example.COM."), "evil.example.com");
  assert.equal(normalizeIndicator("sha256", "XYZ"), null);
  assert.equal(normalizeIndicator("ip", "999.1.1.1"), null);
  assert.equal(normalizeIndicator("ip", "010.0.0.1"), null);
  const ioc = new IocMatcher();
  assert.equal(ioc.add("domain", "evil.example", "feed-a"), true);
  assert.equal(ioc.add("sha256", "notahash"), false);
  assert.equal(ioc.match("domain", "cdn.evil.example")?.value, "evil.example");
  assert.equal(ioc.match("domain", "notevil.example"), null);
  assert.equal(ioc.match("domain", "example"), null); // parent of listed != match
  assert.equal(ioc.match("url", "https://cdn.evil.example/payload")?.value, "evil.example");
  const digest = createHash("sha256").update("bad").digest("hex");
  ioc.add("sha256", digest.toUpperCase());
  assert.ok(ioc.match("sha256", digest));
});

test("scanners real: hash + pattern hits; errored scanner never clean", async () => {
  const data = Buffer.from("hello EVIL-PATTERN world");
  const hs = new HashSignatureScanner([{ sha256: createHash("sha256").update(data).digest("hex"), id: "sig-1" }]);
  const ps = new BytePatternScanner([{ id: "pat-1", pattern: "EVIL-PATTERN" }]);
  const r = await scanWithScanners([hs, ps], data);
  assert.equal(r.hits.length, 2); assert.equal(r.clean, false);
  const clean = await scanWithScanners([hs, ps], Buffer.from("fine"));
  assert.equal(clean.clean, true);
  const boom = { name: "boom", scan() { throw new Error("down"); } };
  const err = await scanWithScanners([boom], Buffer.from("fine"));
  assert.deepEqual(err.errored, ["boom"]); assert.equal(err.clean, false);
});

test("watermark HMAC verify; security facade capabilities honest seams", () => {
  const wm = createWatermark("host-secret", "licensee-1|build-9");
  assert.equal(verifyWatermark("host-secret", "licensee-1|build-9", wm), true);
  assert.equal(verifyWatermark("host-secret", "licensee-2|build-9", wm), false);
  const sec = createSecurityEngine();
  const caps = sec.capabilities();
  assert.ok(caps.real.some(x => x.includes("lockout")));
  assert.ok(caps.seams.some(x => x.includes("YARA")));
  assert.equal(sec.severity.route(7, 1).route, "human");
  assert.equal(sec.severity.route(3, 1).route, "ai");
});

test("v0.3.1 frame bounds: oversize geometry refused, never allocated", () => {
  assert.deepEqual(scaledGeometry(20000, 100, 1920), { width: 0, height: 0 });
  const src = new Uint8Array(16);
  assert.throws(() => scaleBGRA(src, 2, 2, { width: 20000, height: 2 }));
  assert.throws(() => scaleBGRA(src, 2.5, 2, { width: 1, height: 1 }));
});

test("v0.3.1 audio/clipboard seam validation: consent explicit, still not implemented", async () => {
  const audio = { sessionId: "s1", consent: true, direction: "host_to_client", codec: "opus",
    sampleRateHz: 48000, channels: 2, maxBitrateKbps: 128 };
  assert.equal(validateAudioChannelRequest(audio).ok, true);
  assert.equal(validateAudioChannelRequest({ ...audio, consent: "yes" }).ok, false);
  assert.equal(validateAudioChannelRequest({ ...audio, sampleRateHz: 11025 }).ok, false);
  assert.equal(validateAudioChannelRequest({ ...audio, maxBitrateKbps: 999 }).ok, false);
  const clip = { sessionId: "s1", consent: true, direction: "bidirectional",
    format: "text/plain", maxBytes: MAX_CLIPBOARD_BYTES };
  assert.equal(validateClipboardSyncRequest(clip).ok, true);
  assert.equal(validateClipboardSyncRequest({ ...clip, maxBytes: MAX_CLIPBOARD_BYTES + 1 }).ok, false);
  assert.equal(validateClipboardSyncRequest({ ...clip, format: "text/html" }).ok, false);
  const m = createMediaEngine();
  // Valid request still honestly not implemented; invalid is refused first.
  assert.deepEqual(await m.audio.start(audio), { ok: false, reason: "audio_not_implemented" });
  assert.deepEqual(await m.audio.start({}), { ok: false, reason: "invalid_audio_request" });
  assert.deepEqual(await m.clipboard.sync(clip), { ok: false, reason: "clipboard_not_implemented" });
  assert.deepEqual(await m.clipboard.sync({}), { ok: false, reason: "invalid_clipboard_request" });
});

test("v0.3.1 scanner hardening: duplicates, blank ids, copy, oversize never clean", async () => {
  const data = Buffer.from("hello EVIL-PATTERN world");
  const digest = createHash("sha256").update(data).digest("hex");
  const hs = new HashSignatureScanner([], { maxSignatures: 1 });
  assert.equal(hs.add(digest, "sig-1"), true);
  assert.equal(hs.add(digest, "sig-1"), true); // idempotent even when full
  assert.equal(hs.add(digest, "sig-2"), false); // no silent re-attribution
  assert.equal(hs.add(createHash("sha256").update("x").digest("hex"), "  "), false);
  const ps = new BytePatternScanner();
  const pat = Buffer.from("EVIL-PATTERN");
  assert.equal(ps.add("pat-1", pat), true);
  pat.fill(0x58); // caller mutation must not change the loaded signature
  assert.equal(ps.scan(data).length, 1);
  assert.equal(ps.add("pat-1", "EVIL-PATTERN"), true);
  assert.equal(ps.add("pat-1", "OTHER"), false);
  assert.equal(ps.add("pat-2", "EVIL-PATTERN"), false);
  assert.equal(ps.add("", "X"), false);
  // Empty data: pattern scanner finds nothing; hash scanner matches only a
  // real empty-input signature (none loaded here) — no invented hits.
  assert.deepEqual(ps.scan(Buffer.alloc(0)), []);
  assert.deepEqual(hs.scan(Buffer.alloc(0)), []);
  // Oversize: direct scan throws; aggregate reports errored + oversize.
  const small = new BytePatternScanner([{ id: "p", pattern: "EVIL" }], { maxScanBytes: 4 });
  assert.throws(() => small.scan(data), RangeError);
  const agg = await scanWithScanners([hs, ps], data, { maxBytes: 4 });
  assert.equal(agg.oversize, true); assert.equal(agg.clean, false);
  assert.deepEqual(agg.errored, ["nova-hash-signatures", "nova-byte-patterns"]);
  const okAgg = await scanWithScanners([hs, ps], data);
  assert.equal(okAgg.oversize, false); assert.equal(okAgg.hits.length, 2);
});

test('clipboard sync core: consent/direction/size/echo/stale gates', async () => {
  const { createClipboardSync, clipboardTextHash, reportMediaCapabilities } =
    await import('../dist/media.js');
  const req = { sessionId: 's1', consent: true, direction: 'bidirectional', format: 'text/plain', maxBytes: 16 };
  const host = createClipboardSync(req, 'host');
  assert.equal(host.ok, true);
  const client = createClipboardSync(req, 'client');
  assert.equal(client.ok, true);
  // offer + accept round trip
  const offered = host.sync.offerLocal('hello');
  assert.equal(offered.ok, true);
  assert.equal(offered.message.seq, 1);
  assert.equal(offered.message.hash, clipboardTextHash('hello'));
  assert.deepEqual(client.sync.acceptRemote(offered.message), { ok: true, text: 'hello', seq: 1 });
  // unchanged suppressed; replay stale; echo refused
  assert.equal(host.sync.offerLocal('hello').reason, 'clipboard_unchanged');
  assert.equal(client.sync.acceptRemote(offered.message).reason, 'clipboard_stale');
  const echo = { ...offered.message, seq: 2, origin: 'client' };
  assert.equal(host.sync.acceptRemote(echo).reason, 'clipboard_echo');
  // size + hash tamper + wrong session
  assert.equal(host.sync.offerLocal('x'.repeat(17)).reason, 'clipboard_too_large');
  const tampered = { ...offered.message, seq: 5, text: 'hellp' };
  assert.equal(client.sync.acceptRemote(tampered).reason, 'clipboard_hash_mismatch');
  assert.equal(client.sync.acceptRemote({ ...offered.message, seq: 6, sessionId: 'no' }).reason, 'invalid_clipboard_message');
  // direction gate: host_to_client refuses client offers and host accepts
  const oneWay = createClipboardSync({ ...req, direction: 'host_to_client' }, 'client');
  assert.equal(oneWay.sync.offerLocal('hi').reason, 'clipboard_direction_denied');
  const oneWayHost = createClipboardSync({ ...req, direction: 'host_to_client' }, 'host');
  const fromClient = { type: 'clipboard', sessionId: 's1', seq: 1, origin: 'client', format: 'text/plain', text: 'hi', hash: clipboardTextHash('hi'), byteLength: 2 };
  assert.equal(oneWayHost.sync.acceptRemote(fromClient).reason, 'clipboard_direction_denied');
  // no consent, no sync; capabilities stay honest
  assert.equal(createClipboardSync({ ...req, consent: false }, 'host').ok, false);
  assert.equal(reportMediaCapabilities().clipboard, false);
});

test('audio packetizer + jitter buffer: PCM validation, metering, ordering', async () => {
  const { createAudioPacketizer, expectedPcmBytes, AudioJitterBuffer, reportMediaCapabilities } =
    await import('../dist/media.js');
  assert.equal(expectedPcmBytes(48000, 1, 20), 1920);
  assert.equal(expectedPcmBytes(48000, 2, 10), 1920);
  assert.equal(expectedPcmBytes(48000, 1, 15), 0);
  const req = { sessionId: 's1', consent: true, direction: 'host_to_client', codec: 'opus', sampleRateHz: 48000, channels: 1, maxBitrateKbps: 64 };
  const made = createAudioPacketizer(req);
  assert.equal(made.ok, true);
  const silence = made.packetizer.push(new Uint8Array(1920), 20, 1000);
  assert.equal(silence.ok, true);
  assert.equal(silence.packet.silence, true);
  assert.equal(silence.packet.encoded, false); // PCM, not Opus — honest
  assert.equal(silence.packet.seq, 1);
  const loud = new Uint8Array(1920);
  for (let i = 0; i < loud.length; i += 2) { loud[i] = 0x00; loud[i + 1] = 0x40; } // +0.5 FS
  const tone = made.packetizer.push(loud, 20, 1020);
  assert.equal(tone.packet.silence, false);
  assert.ok(Math.abs(tone.packet.peak - 0.5) < 0.001);
  assert.ok(tone.packet.rmsDbfs > -7 && tone.packet.rmsDbfs < -5);
  assert.equal(made.packetizer.push(new Uint8Array(100), 20, 1040).reason, 'invalid_audio_frame');
  assert.equal(createAudioPacketizer({ ...req, consent: false }).ok, false);
  // jitter: out-of-order held, duplicate/late counted, gap skip explicit
  const jb = new AudioJitterBuffer(3);
  assert.equal(jb.push({ seq: 2 }).ok, true);
  assert.equal(jb.pop().seq, 2); // expected starts at first seen sequence
  assert.equal(jb.push({ seq: 2 }).reason, 'audio_packet_late');
  assert.equal(jb.push({ seq: 4 }).ok, true);
  assert.equal(jb.push({ seq: 4 }).reason, 'audio_packet_duplicate');
  assert.equal(jb.pop(), null); // gap at 3
  assert.equal(jb.skipGap(), 1);
  assert.equal(jb.pop().seq, 4);
  assert.equal(reportMediaCapabilities().audio, false);
});
