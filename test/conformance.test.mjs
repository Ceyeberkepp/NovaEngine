// Cross-language conformance: asserts conformance/vectors.json exactly.
// The same fixture is asserted by the Go, Rust and C suites, so an app
// re-pin proves parity across ports, not just that each compiles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  NOVA_ENGINE_VERSION, ENGINE_CAPABILITIES, ENGINE_NOT_IMPLEMENTED_CAPABILITIES,
  negotiateHandshake, engineHello, verifyExactPin, scaledGeometry, scaleBGRA, BitrateController,
  lossFractionFromStats, LockoutGuard, auditEntryHash, AUDIT_GENESIS_HASH,
  MAX_SCAN_BYTES, MAX_FRAME_DIMENSION, MAX_FRAME_BYTES, MAX_CLIPBOARD_BYTES,
  validateAudioChannelRequest, validateClipboardSyncRequest, safeRedirectPath, isSafeRedirectPath,
  reportMediaCapabilities, BytePatternScanner, compareVersions, inRollout, isTurnCredentialUsable,
} from "../dist/index.js";

const v = JSON.parse(readFileSync(new URL("../conformance/vectors.json", import.meta.url), "utf8"));

test("conformance: version + capability sets match fixture", () => {
  assert.equal(NOVA_ENGINE_VERSION, v.engineVersion);
  assert.deepEqual([...ENGINE_CAPABILITIES], v.capabilities);
  assert.deepEqual([...ENGINE_NOT_IMPLEMENTED_CAPABILITIES], v.notImplementedCapabilities);
  const hello = engineHello();
  assert.equal(hello.version, v.engineVersion);
  assert.ok(hello.notImplemented.includes("media.audio"));
  assert.ok(hello.notImplemented.includes("media.clipboard"));
  assert.ok(!hello.capabilities.includes("media.audio"));
});

test("conformance: handshake vectors (fail-closed, audio/clipboard refused)", () => {
  for (const c of v.handshake) {
    const r = negotiateHandshake({
      minVersion: c.minVersion ?? undefined,
      requiredCapabilities: c.required,
      optionalCapabilities: c.optional ?? [],
    });
    assert.equal(r.ok, c.ok, JSON.stringify(c));
    assert.equal(r.reason, c.reason, JSON.stringify(c));
    assert.equal(r.engineVersion, v.engineVersion);
    assert.deepEqual(r.negotiatedCapabilities, c.negotiated, JSON.stringify(c));
    const flat = [];
    for (const u of r.unavailableOptionalCapabilities) flat.push(u.capability, u.reason);
    assert.deepEqual(flat, c.unavailableOptional ?? [], JSON.stringify(c));
    if (c.offending) assert.equal(r.offendingCapability, c.offending);
  }
  const tooMany = negotiateHandshake({
    requiredCapabilities: Array.from({ length: 65 }, () => "core.pipeline"),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.reason, "too_many_required_capabilities");
  // Optional bound: required+optional combined >64 fails closed too.
  const tooManyCombined = negotiateHandshake({
    requiredCapabilities: ["core.pipeline"],
    optionalCapabilities: Array.from({ length: 64 }, () => "core.cache"),
  });
  assert.equal(tooManyCombined.ok, false);
  assert.equal(tooManyCombined.reason, "too_many_required_capabilities");
  // Audio/clipboard as OPTIONAL: handshake ok, never granted, honest reason.
  const opt = negotiateHandshake({
    minVersion: v.engineVersion,
    requiredCapabilities: ["media.video"],
    optionalCapabilities: ["media.audio", "media.clipboard"],
  });
  assert.equal(opt.ok, true);
  assert.deepEqual(opt.negotiatedCapabilities, ["media.video"]);
  assert.deepEqual(opt.unavailableOptionalCapabilities, [
    { capability: "media.audio", reason: "capability_not_implemented" },
    { capability: "media.clipboard", reason: "capability_not_implemented" },
  ]);
});

test("conformance: geometry + scale vectors", () => {
  for (const g of v.geometry)
    assert.deepEqual(scaledGeometry(g.w, g.h, g.maxWidth), { width: g.outW, height: g.outH });
  const src = new Uint8Array(v.scaleBgra2x2To1x1.src);
  assert.deepEqual([...scaleBGRA(src, 2, 2, { width: 1, height: 1 })], v.scaleBgra2x2To1x1.expected);
});

test("conformance: AIMD + loss vectors", () => {
  for (const a of v.aimd) {
    const c = new BitrateController(a.targetKbps, a.minKbps, a.maxKbps);
    assert.equal(c.onLossFraction(a.loss, 1000), a.expectedKbps, JSON.stringify(a));
  }
  for (const l of v.lossFraction) {
    const got = lossFractionFromStats(
      { packetsReceived: l.prevReceived, packetsLost: l.prevLost },
      { packetsReceived: l.curReceived, packetsLost: l.curLost });
    assert.equal(got, l.expected, JSON.stringify(l));
  }
});

test("conformance: lockout + audit-chain vectors", () => {
  const g = new LockoutGuard({
    maxFailures: v.lockout.maxFailures, baseLockMs: v.lockout.baseLockMs,
    maxLockMs: v.lockout.maxLockMs, failureWindowMs: v.lockout.failureWindowMs,
  });
  for (const s of v.lockout.steps) {
    const st = g.recordFailure("device-01", s.nowMs);
    assert.equal(st.locked, s.locked, JSON.stringify(s));
    assert.equal(st.retryAfterMs, s.retryAfterMs, JSON.stringify(s));
    assert.equal(st.failures, s.failures, JSON.stringify(s));
  }
  assert.equal(AUDIT_GENESIS_HASH, v.auditChain.prevHash);
  assert.equal(
    auditEntryHash(v.auditChain.seq, v.auditChain.tsMs, v.auditChain.actor,
      v.auditChain.action, v.auditChain.details, v.auditChain.prevHash),
    v.auditChain.expectedHash);
});

test("conformance: scanner bounds + pattern + media seams honest", () => {
  assert.equal(MAX_SCAN_BYTES, v.scannerBounds.maxScanBytes);
  assert.equal(MAX_FRAME_DIMENSION, v.scannerBounds.maxFrameDimension);
  assert.equal(MAX_FRAME_BYTES, v.scannerBounds.maxFrameBytes);
  assert.equal(MAX_CLIPBOARD_BYTES, v.scannerBounds.maxClipboardBytes);
  const scanner = new BytePatternScanner();
  assert.equal(scanner.add("evil", Buffer.from(v.scannerBounds.pattern)), true);
  const hits = scanner.scan(Buffer.from(v.scannerBounds.patternHaystack));
  assert.equal(hits.length, 1);
  assert.equal(validateAudioChannelRequest(v.mediaSeams.audioValid).ok, true);
  assert.equal(validateAudioChannelRequest({ ...v.mediaSeams.audioValid, consent: false }).ok,
    v.mediaSeams.audioNoConsentValid);
  assert.equal(validateClipboardSyncRequest(v.mediaSeams.clipboardValid).ok, true);
  assert.equal(validateClipboardSyncRequest(
    { ...v.mediaSeams.clipboardValid, maxBytes: MAX_CLIPBOARD_BYTES + 1 }).ok,
    v.mediaSeams.clipboardOversizeValid);
  const caps = reportMediaCapabilities();
  assert.equal(caps.audio, false); assert.equal(caps.audioReason, v.mediaSeams.audioReason);
  assert.equal(caps.clipboard, false); assert.equal(caps.clipboardReason, v.mediaSeams.clipboardReason);
  assert.equal(caps.hardwareEncode, v.mediaSeams.hardwareEncode);
});

test("conformance: exact-pin vectors (v0.3.16, fail-closed)", () => {
  for (const c of v.exactPin) {
    const r = verifyExactPin(c.expected);
    assert.equal(r.ok, c.ok, JSON.stringify(c));
    assert.equal(r.reason, c.reason, JSON.stringify(c));
    assert.equal(r.engineVersion, v.engineVersion);
    assert.equal(r.expectedVersion, c.expected);
  }
  // Non-string pins refuse, never throw.
  for (const bad of [undefined, 37, {}, []]) {
    const r = verifyExactPin(bad);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "invalid_pin_request");
    assert.equal(r.expectedVersion, null);
  }
});

test("conformance: update version/rollout vectors (v0.3.16 parity)", () => {
  for (const c of v.updateRollout.compare)
    assert.equal(Math.sign(compareVersions(c.a, c.b)), c.sign, JSON.stringify(c));
  for (const c of v.updateRollout.inRollout)
    assert.equal(inRollout(c.installId, c.app, c.version, c.percent), c.expected, JSON.stringify(c));
  // bucket boundary: percent == bucket excludes, bucket+1 includes
  for (const b of v.updateRollout.buckets) {
    assert.equal(inRollout(b.installId, b.app, b.version, b.bucket), false, JSON.stringify(b));
    assert.equal(inRollout(b.installId, b.app, b.version, b.bucket + 1), true, JSON.stringify(b));
  }
});

test("conformance: safe-redirect vectors (v0.3.16 parity)", () => {
  for (const c of v.safeRedirect) {
    assert.equal(safeRedirectPath(c.input, c.fallback), c.expected, JSON.stringify(c));
    assert.equal(isSafeRedirectPath(c.input), c.expected === c.input, JSON.stringify(c));
  }
});

test("conformance: TURN credential vectors (v0.3.16 parity)", () => {
  for (const c of v.turnCredentials)
    assert.equal(isTurnCredentialUsable(c, c.nowMs), c.expected, JSON.stringify(c));
  assert.equal(isTurnCredentialUsable(null, 1000), false);
  assert.equal(isTurnCredentialUsable(undefined, 1000), false);
});
