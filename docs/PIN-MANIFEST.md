# Nova Engine pin manifest — v0.3.3

How every Cyverax Nova app re-pins to Nova Engine 0.3.3 safely, one app
at a time. **Nexus Workspace / NovaNexus is excluded and untouched** —
it has its own engine; its media blocks are the patterns this engine
reuses, nothing more. Proprietary, not open source; the repository is
public by Gustavo's choice, license text only (`LICENSE`).

## The pin

| Language | Exact pin |
|---|---|
| TypeScript | `"@cyverax/nova-engine": "0.3.3"` — exact, no `^`/`~`, through the host's one adapter module |
| Go | Vendored copy of `native/go/*.go` (not `*_test.go`) at the exact v0.3.3 merge commit, with `nova-engine 0.3.3 <commit>` recorded beside it — **or** a module require on `github.com/Ceyeberkepp/NovaEngine/native/go`, which needs the subdirectory tag `native/go/v0.3.3` for a semver require (a plain repo tag `v0.3.3` does not version the submodule); until that tag exists use the commit pseudo-version and verify with `go mod download`. Never write `v0.3.3` in `go.mod` and assume it resolves |
| Rust | Crate `native/rust` by git rev / path at the same merge commit (`version = "0.3.3"` in its `Cargo.toml`) |
| C | Vendor `native/c/nova_kernel.{c,h}` at the same merge commit |

The merge commit cannot be recorded inside the tree it identifies, so
each host records `nova-engine 0.3.3 <merge-commit>` beside its pin at
re-pin time and verifies the vendored sources against the checksums
below. No tag/release object exists yet (the GitHub connector has no
tag tool) — pin by exact version string + commit, never by release
asset, and never advertise 0.3.3 in a host before its pin resolves and
its suite passes. Installers never fetch the engine at install time;
it ships inside each host build.

## Handshake first (v0.3.2; optional capabilities v0.3.3)

Before trusting the pin, the host adapter negotiates:

- TypeScript: `negotiateHandshake({ minVersion: "0.3.3", requiredCapabilities: [...], optionalCapabilities: [...] })`
- Go: `NegotiateHandshake(HandshakeRequest{MinVersion: "0.3.3", RequiredCapabilities: [...], OptionalCapabilities: [...]})`
- Rust: `negotiate_handshake(&HandshakeRequest { min_version: Some("0.3.3".into()), required_capabilities: vec![...], optional_capabilities: vec![...] })`
- C: `nova_negotiate_handshake_ex("0.3.3", required, count, optional, opt_count, reason, sizeof(reason), &offending, unavailable, cap, &unavailable_count)`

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

## Source checksums (SHA-256, v0.3.3 tree)

Verify a vendored copy against these before trusting it. Test files
and this manifest are excluded; `conformance/vectors.json` is included
so a host can re-assert parity locally.

| File | SHA-256 |
|---|---|
| `LICENSE` | `28c0c13181b7faf2ca8f5aa32242c48f375805f47b4fcb7a0a607f8ec21bb2e0` |
| `conformance/vectors.json` | `9a5272f217e4474e04dd6ce196fac3e71389b948fb15c507bf56e561fe65670f` |
| `native/c/nova_kernel.c` | `3b53b63ba32a7280f016c91b0e83f25fd890381c48ef976fc74ac0fe5df42490` |
| `native/c/nova_kernel.h` | `80909ece434aca1d8cb21728e7ce3a25e7cf00e18b33bc5cd845c1513e8d09c8` |
| `native/go/handshake.go` | `fe20ac1ce559145a1bd272d4f9bdbcd4335ed938d68e53541ee0cac2bc2f9f87` |
| `native/go/media.go` | `e40a7090afaf535f0e5c312276a2f2acc8d7a1498ff21c69d15ccef0ecda4d92` |
| `native/go/nova.go` | `56ce4e2156c916a7352cf33d79561643e795b961aed55691485db258bc26f32a` |
| `native/go/redact.go` | `8afff226707b3f8e9c9923e31fcc2e2636165d114094512b0ec8fd70816cc114` |
| `native/go/security_engine.go` | `1cd496f228fb7cf7aa82947ce5390b768aded18067b0464fca3aee6ac7f29187` |
| `native/rust/Cargo.toml` | `6f795a1458807c62fdf4d851ba53d1191896889b5815c69f0be78e80dec2aaa8` |
| `native/rust/nova_engine_ffi.h` | `2a05a40f9f7471fc2357874824c2d37ff0e325f6e79dba21c360ddca7d27100d` |
| `native/rust/src/bin/nova-bench.rs` | `0abd9677c6d8fd6d4a7ff5c7260199f1da2f2d8605a67133fe7fbc56bb663770` |
| `native/rust/src/cache.rs` | `a65a0c5f02c2639c08b39a7e8454b89bb8f017168e87a316ddd22ab5f5c5a4ac` |
| `native/rust/src/ffi.rs` | `5f3b82423a2790ca98249b29101478251e20ec59870aefba026912f1ca1a6096` |
| `native/rust/src/handshake.rs` | `e5e902859a0fa38e4985ceb42d2f59472c062cd19a3f7872f34dd7a86de62e15` |
| `native/rust/src/lib.rs` | `1c68d0350f34b86edcc18f7a58a08ba888659c805f4b9d812b3fe120ba82a77a` |
| `native/rust/src/media.rs` | `aa1d75f1e8660e7d6601f2205fa0ce0e6c192c6da4a23055bc012d39a90e9ce1` |
| `native/rust/src/security.rs` | `9201d1d614fad68ad286e7367ff708b06a88a776b88e908ed83bbcd521208ba2` |
| `native/rust/src/security_engine.rs` | `3a15d154da94f503697d52fa6f9be1e9c2d5f202b667b53565e161cedec40a3b` |
| `native/rust/src/smart.rs` | `74d60a416a2afcd2ca9d3bff8dd577eb345aa60ee120df257a7a3d2257146708` |
| `package.json` | `f0da80ac882c218c0b93f58de9ab24973637d96999340039789b57856678a91a` |
| `src/cache.ts` | `eea8e7acd5abea40e4f89da1222cf2ebaf7114540a3c76924fd24c8d2d749037` |
| `src/handshake.ts` | `893ffc4ba4a66ee22d667667a659e44f64f718071de37d5c99f72fa30dc62feb` |
| `src/health.ts` | `daa5a8c749c16c95935488da80d91a6290513d1ca8a8e9c22b8628a67ffe9ae8` |
| `src/index.ts` | `d7e8c10ca6134aa545c0e38539af7ef37dfd20f0209290a83d0ecd33accf4bff` |
| `src/licensing.ts` | `b212f47ada1fecbea305ab3bd1eebb2ace957b489fa2375ad6a0bd090888a934` |
| `src/media.ts` | `ba05532eaded80c2b380bdf3cfad4066dc5d0beb824f4352c18fbc697918c210` |
| `src/metrics.ts` | `14ad847ab5a5ce0591537af9c5aa38591e61bb94b08e08191472595cbf039357` |
| `src/network.ts` | `90531be6150013dbaadcf7133d8758caee9d34fbc13f1b7971736e6b264f340a` |
| `src/pipeline.ts` | `66b8910f8eb23db3a4ad4ab0f01141402a6dc96109b8a946d5926f963ca40bbd` |
| `src/resilience.ts` | `f348342ed9dacc6ea48f49687336449f768b87c72a572336bfa903da1db69d9a` |
| `src/scheduler.ts` | `e6b1dcc4a1ad4c989d64f8dc2958a5e10ab1a5a9e24eb22591fa3029b5256f60` |
| `src/security-engine.ts` | `9d92a31bd1fade1a72847f2b5410070e7c64583097d0945e6c309451afadeb7d` |
| `src/security.ts` | `4171a3761493777365c7843d8d5a307559f4f12043d3415716c7875b0b751b05` |
| `src/smart.ts` | `042309e0297dd705fada421e8271a43f8ec7ec7c2659af3fdc59acab02f560c5` |
| `src/updates.ts` | `faa2ea9815d298f78468646e3f21a94db0d29be86a255d4ceff592130d8946f5` |

