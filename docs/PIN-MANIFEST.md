# Nova Engine pin manifest — v0.3.11

How every Cyverax Nova app re-pins to Nova Engine 0.3.11 safely, one app
at a time. **Nexus Workspace / NovaNexus is excluded and untouched** —
it has its own engine; its media blocks are the patterns this engine
reuses, nothing more. Proprietary, not open source; the repository is
public by Gustavo's choice, license text only (`LICENSE`).

## The pin

| Language | Exact pin |
|---|---|
| TypeScript | `"@cyverax/nova-engine": "0.3.11"` — exact, no `^`/`~`, through the host's one adapter module |
| Go | Vendored copy of `native/go/*.go` (not `*_test.go`) at the exact v0.3.11 merge commit, with `nova-engine 0.3.11 <commit>` recorded beside it — **or** a module require on `github.com/Ceyeberkepp/NovaEngine/native/go`, which needs the subdirectory tag `native/go/v0.3.11` for a semver require (a plain repo tag `v0.3.11` does not version the submodule); until that tag exists use the commit pseudo-version and verify with `go mod download`. Never write `v0.3.11` in `go.mod` and assume it resolves |
| Rust | Crate `native/rust` by git rev / path at the same merge commit (`version = "0.3.11"` in its `Cargo.toml`) |
| C | Vendor `native/c/nova_kernel.{c,h}` at the same merge commit |

The merge commit cannot be recorded inside the tree it identifies, so
each host records `nova-engine 0.3.11 <merge-commit>` beside its pin at
re-pin time and verifies the vendored sources against the checksums
below. No tag/release object exists yet (the GitHub connector has no
tag tool) — pin by exact version string + commit, never by release
asset, and never advertise 0.3.11 in a host before its pin resolves and
its suite passes. Installers never fetch the engine at install time;
it ships inside each host build.

## Machine-readable manifest (v0.3.11)

`pin-manifest.json` at the repo root is this contract as data
(schemaVersion 1): `engineVersion`, `excluded` (Nexus Workspace /
NovaNexus), `notImplementedCapabilities`, `apps[]` in re-pin order —
each `{consumer, app, language, order, pin, handshakeMinVersion,
requiredCapabilities, optionalCapabilities, status}` with the exact
0.3.11 pin, audio/clipboard **optional-only, never required**, and an
honest status (`not-repinned`; NovaMDM `not-bound`; `re-pinned` is
refused without the host `pinCommit` proving it) — plus
`sourceChecksums` (same file set as the table below; the manifest and
this doc exclude themselves, a file cannot checksum itself).

`validatePinManifest` (TS, `src/pin-manifest.ts`) and
`ValidatePinManifest` (Go, `native/go/pin_manifest.go` — NexusRMM
media is Go and first) validate it fail-closed, bounded (apps ≤32,
capabilities ≤64, strings ≤128): wrong schema/engine version, excluded
app present, duplicate consumer, broken re-pin order, non-exact/range
pin, handshake-version mismatch, required not-implemented or unknown
capability, optional overlapping required or unknown, dishonest
status, missing/unknown/invalid checksum entry. Conformance
`pinManifest` mutation cases are asserted identically in TS and Go;
Rust/C do not parse the manifest (host re-pin tooling, neither ships a
JSON parser) — stated plainly, not parity-claimed. The validator checks
shape and honesty; v0.3.5 `verifyVendoredSources` (TS) /
`VerifyVendoredSources` (Go) then compares the host's hashed vendored
files against `sourceChecksums` — all files, or an explicit subset
(e.g. NexusRMM media vendors only the six `native/go/*.go` non-test
files) — refusing a missing, malformed, mismatched, duplicate,
unknown, or unrequested-extra file, in canonical path order, with the
count verified before any refusal. Conformance `vendoredSources`
cases are asserted identically in TS and Go. v0.3.6 `buildRepinReport`
(TS) / `BuildRepinReport` (Go) then produce the one attestation report
a host attaches to its re-pin PR: exact pin, handshake minimum,
required capabilities (all implemented), available vs unavailable
optional capabilities (media.audio/media.clipboard unavailable, never
granted), vendored files verified, and the status transition —
`re-pinned` only when a valid 40-hex pin commit is presented, unknown
or excluded consumers refused. Conformance `repinReport` cases are
asserted identically in TS and Go. Required capabilities are the planned handshake set per
consumer — a host adapter narrows to what it actually uses, never
widens, and never moves an optional not-implemented capability to
required. **Apps are still not re-pinned to 0.3.11**; the order below
stands, NexusRMM media swap first.

## Exact pin first (v0.3.11)

The handshake proves "at least the minimum"; the pin is exact, so the
adapter first verifies the loaded copy is exactly 0.3.11 —
`verifyExactPin("0.3.11")` (TS) / `VerifyExactPin("0.3.11")` (Go) /
`verify_exact_pin("0.3.11")` (Rust) / `nova_verify_exact_pin("0.3.11", …)`
(C). A canonical version that is not this engine — stale **or**
newer-but-unpinned — refuses with `pin_mismatch`; a range (`^0.3.11`),
`v` prefix, partial version, whitespace, or non-canonical form
(`00.3.11`) refuses with `invalid_pin_request`. Identical in all four
languages, pinned by conformance `exactPin` cases (12) asserted in all
four suites. Then the handshake below negotiates capabilities.

## Handshake first (v0.3.2; optional capabilities v0.3.3)

Before trusting the pin, the host adapter negotiates:

- TypeScript: `negotiateHandshake({ minVersion: "0.3.11", requiredCapabilities: [...], optionalCapabilities: [...] })`
- Go: `NegotiateHandshake(HandshakeRequest{MinVersion: "0.3.11", RequiredCapabilities: [...], OptionalCapabilities: [...]})`
- Rust: `negotiate_handshake(&HandshakeRequest { min_version: Some("0.3.11".into()), required_capabilities: vec![...], optional_capabilities: vec![...] })`
- C: `nova_negotiate_handshake_ex("0.3.11", required, count, optional, opt_count, reason, sizeof(reason), &offending, unavailable, cap, &unavailable_count)`

Fail-closed reasons, identical in all four languages:
`invalid_version_request`, `version_major_mismatch`, `engine_too_old`,
`too_many_required_capabilities`, `unknown_required_capability`,
`capability_not_implemented`. A stale vendored copy, a wrong pin, or a
host requiring `media.audio` / `media.clipboard` /
`media.hardware_encode` refuses at startup with the reason named —
audio/clipboard are validated seams, **not implemented**, and must
never be required or claimed. The adapter logs `engineHello()` /
`Hello()` / `engine_hello()` (exact version + implemented and
not-implemented lists verbatim) at startup.

Optional capabilities (v0.3.3): a host lists what it would use if
present (`optionalCapabilities` / `OptionalCapabilities` /
`optional_capabilities` / the `_ex` optional array). Implemented names
are granted into the negotiated set; not-implemented and unknown
names come back in `unavailableOptionalCapabilities` with
`capability_not_implemented` / `unknown_optional_capability`,
first-request order, de-duplicated — never granted, never failing the
handshake. Required+optional combined bound 64. The RMM shape:
require `media.video` + pacing/TURN/signaling, ask optionally for
`media.audio`/`media.clipboard`, surface unavailable verbatim.

Cross-language parity is pinned by `conformance/vectors.json`
(fixtureVersion 1), asserted identically by the TS, Go, Rust and C
suites: handshake, geometry/scale, AIMD, loss math (TS/Go/Rust; the C
kernel has no RTCStats step), lockout, audit-chain hash (TS/Go/Rust;
the C kernel has no SHA-256), scanner bounds/pattern, and the honest
audio/clipboard seams. A re-pin that changes any vector is a breaking
change, not a patch.

## Re-pin order (one app at a time, adapter-only diffs)

1. **NexusRMM media swap FIRST** — replace the in-tree
   `agent/internal/mediaengine` with the pinned Go module per
   `docs/RMM-MEDIA-SWAP.md` (vendored copy at the exact commit
   preferred). Delete the in-tree copy only after the RMM suite passes
   with identical capability strings (`audio:false` /
   `audio_not_implemented`, `clipboard:false` /
   `clipboard_not_implemented`, `hardwareEncode:false`). Capture stays
   **UNVERIFIED** until a real Windows session shows the screen.
2. Eyeofhorus (TS adapter pin).
3. NexusRMM TS adapter pin.
4. Nexus CRM.
5. NovaMDM (adopts when its owner directs; declared not bound until then).
6. HorusSupport.
7. NovaCloud / Nova Horizon.
8. LightNas / ReForge where they consume it.

Each re-pin: handshake wired in the adapter, host suite green, honest
capability strings surfaced verbatim, host version bump + changelog,
no version advertised before it resolves. Host design, consent, audit,
capture, transport, licensing enforcement (including NexusRMM's
15-device lock, which is RMM's — not Horus's and not the engine's)
stay the host's.

## Source checksums (SHA-256, v0.3.11 tree)

Verify a vendored copy against these before trusting it. Test files,
this manifest, and `pin-manifest.json` are excluded (a file cannot
checksum itself); `conformance/vectors.json` is included so a host can
re-assert parity locally. Same values as `sourceChecksums` in
`pin-manifest.json`.

| File | SHA-256 |
|---|---|
| `LICENSE` | `28c0c13181b7faf2ca8f5aa32242c48f375805f47b4fcb7a0a607f8ec21bb2e0` |
| `conformance/vectors.json` | `2a9925c9aac0d05bbabbbd6b49c34fbfdd2ade3894cc25dab0dc62f40bb3f5bb` |
| `native/c/nova_kernel.c` | `987b1273455fb72f2e82d99cc3593ff6653bf3a36b0405665440f95abd038f99` |
| `native/c/nova_kernel.h` | `f371575d2b9ac10e1f0dfdca3f970db3838946e73bb6f3921f750c0ca5f05e6d` |
| `native/go/handshake.go` | `023fe08f980d9946e0652af25b24571c0274e061349b1b72f2d593c867e1028e` |
| `native/go/media.go` | `8e7cda2fd5dd244032765cb250cbe4e2c5565bbec7cac5d7e5ae5e0cdf5ac174` |
| `native/go/nova.go` | `933eb4a05e9326ce15b2de3dfd6e37a88c7e357121c21baee0821b097209ac41` |
| `native/go/pin_manifest.go` | `754f3891b503955c1443713db38e91353699c0996ad0109d7fa0d047354c0623` |
| `native/go/redact.go` | `692cb8b4584d0c6cca0072461f3adfaa1c83e7ffb53f744b8d8ee47292979946` |
| `native/go/security_engine.go` | `1cd496f228fb7cf7aa82947ce5390b768aded18067b0464fca3aee6ac7f29187` |
| `native/rust/Cargo.toml` | `c9cdcd839d920891260aaeecfeb7e697e5fb994944a09c50a3519cae9bbc640e` |
| `native/rust/nova_engine_ffi.h` | `2a05a40f9f7471fc2357874824c2d37ff0e325f6e79dba21c360ddca7d27100d` |
| `native/rust/src/bin/nova-bench.rs` | `0abd9677c6d8fd6d4a7ff5c7260199f1da2f2d8605a67133fe7fbc56bb663770` |
| `native/rust/src/cache.rs` | `a65a0c5f02c2639c08b39a7e8454b89bb8f017168e87a316ddd22ab5f5c5a4ac` |
| `native/rust/src/ffi.rs` | `72d6fd42a413f1078e14b1683d2d2961f60d782a02f820147dc56e6bfa0c85ad` |
| `native/rust/src/handshake.rs` | `0cb2840270fd059abba9cb00b9d945b7de4e5801af0c3447a18bcccba2eb5dba` |
| `native/rust/src/lib.rs` | `420080ef932389ce3cc71205b361d3a02298f4512e1d12c09610eeb2ed2faf6d` |
| `native/rust/src/media.rs` | `683fa8436f12c91a65908167f505930be65b09ef313a206f5394770c122f40d6` |
| `native/rust/src/security.rs` | `9201d1d614fad68ad286e7367ff708b06a88a776b88e908ed83bbcd521208ba2` |
| `native/rust/src/security_engine.rs` | `3a15d154da94f503697d52fa6f9be1e9c2d5f202b667b53565e161cedec40a3b` |
| `native/rust/src/smart.rs` | `74d60a416a2afcd2ca9d3bff8dd577eb345aa60ee120df257a7a3d2257146708` |
| `package.json` | `dad0307a6537053d6553974c0650381e301924d14604ba9033ad76b90b27aab6` |
| `src/cache.ts` | `eea8e7acd5abea40e4f89da1222cf2ebaf7114540a3c76924fd24c8d2d749037` |
| `src/handshake.ts` | `1236ba629adea4b4223efc44363eaeacd17578c94152d79c639e7611eb5b9d0a` |
| `src/health.ts` | `daa5a8c749c16c95935488da80d91a6290513d1ca8a8e9c22b8628a67ffe9ae8` |
| `src/index.ts` | `8daf04b76467e11578c4c3e7b2a5c6316354db473081d4c936efc98fb7501d6f` |
| `src/licensing.ts` | `b212f47ada1fecbea305ab3bd1eebb2ace957b489fa2375ad6a0bd090888a934` |
| `src/media.ts` | `1bc59c1bae0fa8aab27083ad8f30b0fccf701c5565c3e25b721acefb202e3802` |
| `src/metrics.ts` | `14ad847ab5a5ce0591537af9c5aa38591e61bb94b08e08191472595cbf039357` |
| `src/network.ts` | `90531be6150013dbaadcf7133d8758caee9d34fbc13f1b7971736e6b264f340a` |
| `src/pin-manifest.ts` | `c394e78ebd757071256652a76b49b090da269eda817e0a8d1b286f46e6aa17c2` |
| `src/pipeline.ts` | `66b8910f8eb23db3a4ad4ab0f01141402a6dc96109b8a946d5926f963ca40bbd` |
| `src/resilience.ts` | `f348342ed9dacc6ea48f49687336449f768b87c72a572336bfa903da1db69d9a` |
| `src/scheduler.ts` | `e6b1dcc4a1ad4c989d64f8dc2958a5e10ab1a5a9e24eb22591fa3029b5256f60` |
| `src/security-engine.ts` | `9d92a31bd1fade1a72847f2b5410070e7c64583097d0945e6c309451afadeb7d` |
| `src/security.ts` | `4171a3761493777365c7843d8d5a307559f4f12043d3415716c7875b0b751b05` |
| `src/smart.ts` | `042309e0297dd705fada421e8271a43f8ec7ec7c2659af3fdc59acab02f560c5` |
| `src/updates.ts` | `faa2ea9815d298f78468646e3f21a94db0d29be86a255d4ceff592130d8946f5` |
