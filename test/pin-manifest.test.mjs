// v0.3.4 pin manifest + v0.3.5 vendored-source verification: shipped
// pin-manifest.json validates, its checksums match this tree,
// conformance mutation cases refuse with the named reasons (same
// cases asserted in Go), and no consumer claims a re-pin or a
// not-implemented capability.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  NOVA_ENGINE_VERSION, validatePinManifest, verifyVendoredSources, buildRepinReport,
  PIN_MANIFEST_CHECKSUM_PATHS,
  ENGINE_NOT_IMPLEMENTED_CAPABILITIES,
} from "../dist/index.js";

const root = new URL("../", import.meta.url);
const shipped = JSON.parse(readFileSync(new URL("pin-manifest.json", root), "utf8"));
const vectors = JSON.parse(readFileSync(new URL("conformance/vectors.json", root), "utf8"));
const clone = () => JSON.parse(JSON.stringify(shipped));

function mutate(name, m) {
  switch (name) {
    case "valid": break;
    case "range_pin": m.apps[0].pin = "^" + NOVA_ENGINE_VERSION; break;
    case "required_audio": m.apps[0].requiredCapabilities.push("media.audio");
      m.apps[0].optionalCapabilities = m.apps[0].optionalCapabilities.filter(c => c !== "media.audio"); break;
    case "required_clipboard": m.apps[0].requiredCapabilities.push("media.clipboard");
      m.apps[0].optionalCapabilities = m.apps[0].optionalCapabilities.filter(c => c !== "media.clipboard"); break;
    case "unknown_required": m.apps[0].requiredCapabilities.push("core.teleport"); break;
    case "optional_overlap": m.apps[0].optionalCapabilities.push(m.apps[0].requiredCapabilities[0]); break;
    case "unknown_optional": m.apps[0].optionalCapabilities.push("media.teleport"); break;
    case "excluded_app": m.apps[1].app = "NovaNexus"; break;
    case "duplicate_consumer": m.apps[1].consumer = m.apps[0].consumer; break;
    case "wrong_engine_version": m.engineVersion = "0.3.3"; break;
    case "missing_checksum": delete m.sourceChecksums["src/media.ts"]; break;
    case "invalid_checksum": m.sourceChecksums["src/media.ts"] = "not-a-hash"; break;
    case "repinned_without_commit": m.apps[0].status = "re-pinned"; break;
    default: throw new Error("unknown case " + name);
  }
  return m;
}

test("pin manifest: shipped manifest validates at 0.3.15, honest statuses", () => {
  assert.equal(NOVA_ENGINE_VERSION, "0.3.15");
  assert.deepEqual(validatePinManifest(shipped), { ok: true, reason: "ok", offending: null });
  assert.equal(shipped.engineVersion, "0.3.15");
  assert.deepEqual(shipped.excluded, ["Nexus Workspace", "NovaNexus"]);
  assert.deepEqual([...shipped.notImplementedCapabilities],
    [...ENGINE_NOT_IMPLEMENTED_CAPABILITIES]);
  // NexusRMM media swap is FIRST; nothing claims re-pinned yet.
  assert.equal(shipped.apps[0].consumer, "nexusrmm-media");
  assert.equal(shipped.apps[0].language, "go");
  for (const app of shipped.apps) {
    assert.equal(app.pin, "0.3.15", app.consumer);
    assert.equal(app.handshakeMinVersion, "0.3.15", app.consumer);
    assert.ok(app.status === "not-repinned" || app.status === "not-bound", app.consumer);
    assert.ok(!app.requiredCapabilities.includes("media.audio"), app.consumer);
    assert.ok(!app.requiredCapabilities.includes("media.clipboard"), app.consumer);
  }
  const mdm = shipped.apps.find(a => a.consumer === "novamdm");
  assert.equal(mdm.status, "not-bound");
  // Audio/clipboard asked optionally by the RMM media consumer only
  // as unavailable-until-implemented, never required anywhere.
  assert.deepEqual(shipped.apps[0].optionalCapabilities, ["media.audio", "media.clipboard"]);
});

test("pin manifest: checksums match this tree exactly", () => {
  assert.deepEqual(Object.keys(shipped.sourceChecksums).sort(),
    [...PIN_MANIFEST_CHECKSUM_PATHS].sort());
  for (const path of PIN_MANIFEST_CHECKSUM_PATHS) {
    const bytes = readFileSync(new URL(path, root));
    const hash = createHash("sha256").update(bytes).digest("hex");
    assert.equal(shipped.sourceChecksums[path], hash, path);
  }
});

test("pin manifest: docs/PIN-MANIFEST.md table equals sourceChecksums exactly", () => {
  // v0.3.15: the human-readable checksum table drifted from
  // pin-manifest.json on 13 files at v0.3.14; pin them together so a
  // future bump cannot update one and forget the other.
  const doc = readFileSync(new URL("docs/PIN-MANIFEST.md", root), "utf8");
  const rows = [...doc.matchAll(/^\| `([^`]+)` \| `([0-9a-f]{64})` \|$/gm)]
    .map(m => [m[1], m[2]]);
  assert.equal(rows.length, Object.keys(shipped.sourceChecksums).length,
    "docs table row count");
  assert.equal(new Set(rows.map(([p]) => p)).size, rows.length,
    "docs table has no duplicate paths");
  assert.deepEqual(Object.fromEntries(rows), shipped.sourceChecksums);
});

test("pin manifest: conformance mutation cases refuse fail-closed", () => {
  for (const c of vectors.pinManifest) {
    const r = validatePinManifest(mutate(c.case, clone()));
    assert.equal(r.ok, c.ok, c.case);
    assert.equal(r.reason, c.reason, c.case);
  }
});

test("pin manifest: malformed inputs never throw, never pass", () => {
  for (const bad of [null, undefined, 42, "x", [], {}, { schemaVersion: 2 }]) {
    const r = validatePinManifest(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
  const dup = clone();
  dup.apps[0].requiredCapabilities.push(dup.apps[0].requiredCapabilities[0]);
  assert.equal(validatePinManifest(dup).reason, "duplicate_capability");
  const order = clone();
  order.apps[1].order = 9;
  assert.equal(validatePinManifest(order).reason, "invalid_repin_order");
  const extra = clone();
  extra.sourceChecksums["src/evil.ts"] = "0".repeat(64);
  assert.equal(validatePinManifest(extra).reason, "unknown_checksum_path");
});

const GO_SUBSET = [
  "native/go/handshake.go", "native/go/media.go", "native/go/nova.go",
  "native/go/pin_manifest.go", "native/go/redact.go",
  "native/go/security_engine.go",
];

function vendoredCase(name) {
  const m = clone();
  const actual = { ...shipped.sourceChecksums };
  let paths;
  switch (name) {
    case "valid_all": break;
    case "valid_go_subset":
      paths = GO_SUBSET;
      for (const k of Object.keys(actual)) if (!paths.includes(k)) delete actual[k];
      break;
    case "checksum_mismatch": actual["LICENSE"] = "0".repeat(64); break;
    case "missing_vendored": delete actual["LICENSE"]; break;
    case "invalid_actual_checksum": actual["LICENSE"] = "not-a-hash"; break;
    case "unknown_actual": actual["src/evil.ts"] = "0".repeat(64); break;
    case "extra_known_unrequested": paths = GO_SUBSET; break;
    case "unknown_requested": paths = ["src/evil.ts"]; break;
    case "duplicate_requested": paths = ["LICENSE", "LICENSE"]; break;
    case "empty_requested": paths = []; break;
    case "invalid_manifest_range_pin": m.apps[0].pin = "^" + NOVA_ENGINE_VERSION; break;
    default: throw new Error("unknown case " + name);
  }
  return verifyVendoredSources(m, actual, paths);
}

test("vendored sources: conformance cases (same in Go)", () => {
  assert.ok(vectors.vendoredSources.length > 0);
  for (const c of vectors.vendoredSources) {
    const r = vendoredCase(c.case);
    assert.equal(r.ok, c.ok, c.case);
    assert.equal(r.reason, c.reason, c.case);
    assert.equal(r.verified, c.verified, c.case);
  }
});

test("vendored sources: real tree hashes verify; malformed never throws", () => {
  const actual = {};
  for (const path of PIN_MANIFEST_CHECKSUM_PATHS)
    actual[path] = createHash("sha256")
      .update(readFileSync(new URL(path, root))).digest("hex");
  assert.deepEqual(verifyVendoredSources(shipped, actual),
    { ok: true, reason: "ok", offending: null, verified: 38 });
  // Subset order does not matter; canonical order decides refusals.
  const subset = Object.fromEntries(GO_SUBSET.map(p => [p, actual[p]]));
  assert.equal(verifyVendoredSources(shipped, subset, [...GO_SUBSET].reverse()).verified, 6);
  for (const bad of [null, undefined, 42, "x", []]) {
    assert.equal(verifyVendoredSources(shipped, bad).ok, false);
    assert.equal(verifyVendoredSources(bad, actual).ok, false);
  }
  assert.equal(verifyVendoredSources(shipped, actual, null).reason,
    "invalid_vendored_sources");
  const tampered = { ...actual, "src/media.ts": "f".repeat(64) };
  const r = verifyVendoredSources(shipped, tampered);
  assert.equal(r.reason, "checksum_mismatch");
  assert.equal(r.offending, "src/media.ts");
  assert.ok(r.verified > 0 && r.verified < 38);
});

test("repin report: conformance cases (same in Go)", () => {
  assert.ok(vectors.repinReport.length > 0);
  const commit = "a".repeat(40);
  for (const c of vectors.repinReport) {
    const actual = Object.fromEntries(
      GO_SUBSET.map(p => [p, shipped.sourceChecksums[p]]));
    let consumer = "nexusrmm-media", pinCommit;
    switch (c.case) {
      case "valid_with_commit": pinCommit = commit; break;
      case "valid_without_commit": break;
      case "unknown_consumer": consumer = "no-such-consumer"; break;
      case "excluded_consumer": consumer = "NovaNexus"; break;
      case "checksum_mismatch": actual["native/go/nova.go"] = "0".repeat(64); break;
      case "invalid_pin_commit": pinCommit = "not-a-commit"; break;
      default: throw new Error("unknown case " + c.case);
    }
    const r = buildRepinReport(shipped, consumer, actual, GO_SUBSET, pinCommit);
    assert.equal(r.ok, c.ok, c.case);
    assert.equal(r.reason, c.reason, c.case);
    assert.equal(r.verified, c.verified, c.case);
    assert.equal(r.statusAfter ?? "", c.statusAfter, c.case);
    assert.deepEqual(r.unavailableOptional, c.unavailableOptional, c.case);
    if (c.ok) {
      assert.equal(r.pin, NOVA_ENGINE_VERSION, c.case);
      assert.equal(r.handshakeMinVersion, NOVA_ENGINE_VERSION, c.case);
      assert.ok(r.requiredCapabilities.includes("media.video"), c.case);
      assert.equal(r.pinCommit, pinCommit ?? null, c.case);
    }
  }
  for (const bad of [null, undefined, 42, "x", []]) {
    assert.equal(buildRepinReport(shipped, bad, {}).ok, false);
    assert.equal(buildRepinReport(bad, "nexusrmm-media", {}).ok, false);
  }
});
