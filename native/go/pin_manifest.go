package nova

// Nova Engine machine-readable app re-pin manifest validator (v0.3.4;
// vendored-source verification v0.3.5; re-pin report v0.3.6) —
// Go mirror of src/pin-manifest.ts. NexusRMM media swap is the first
// re-pin and it is Go, so the first consumer can validate
// pin-manifest.json natively. Semantics identical to the TS validator;
// conformance/vectors.json pinManifest cases are asserted by both
// suites. Rust/C do not parse the manifest (host tooling, no JSON
// parser in either). Proprietary; see ../../LICENSE. Not for Nexus
// Workspace/NovaNexus.

import (
	"sort"
	"strings"
)

// PinManifestSchemaVersion is the only manifest schema this engine reads.
const PinManifestSchemaVersion = 1

// MaxPinManifestApps / MaxPinManifestCapabilities bound a manifest
// fail-closed, same bounds as the TS validator.
const MaxPinManifestApps = 32
const MaxPinManifestCapabilities = 64

// MaxVendoredSourcePaths bounds hashed vendored entries presented at once.
const MaxVendoredSourcePaths = 64

// PinManifestExcluded must never appear as consumers: own engine.
var PinManifestExcluded = []string{"Nexus Workspace", "NovaNexus"}

// PinManifestChecksumPaths are the source files whose SHA-256 the
// manifest must carry. pin-manifest.json and docs/PIN-MANIFEST.md are
// excluded (a file cannot checksum itself); test files are excluded.
var PinManifestChecksumPaths = []string{
	"LICENSE",
	"conformance/vectors.json",
	"native/c/nova_kernel.c",
	"native/c/nova_kernel.h",
	"native/go/handshake.go",
	"native/go/media.go",
	"native/go/nova.go",
	"native/go/pin_manifest.go",
	"native/go/redact.go",
	"native/go/security_engine.go",
	"native/rust/Cargo.toml",
	"native/rust/nova_engine_ffi.h",
	"native/rust/src/bin/nova-bench.rs",
	"native/rust/src/cache.rs",
	"native/rust/src/ffi.rs",
	"native/rust/src/handshake.rs",
	"native/rust/src/lib.rs",
	"native/rust/src/media.rs",
	"native/rust/src/security.rs",
	"native/rust/src/security_engine.rs",
	"native/rust/src/smart.rs",
	"package.json",
	"src/agent.ts",
	"src/ai-hardware.ts",
	"src/ai-spill.ts",
	"src/automation.ts",
	"src/cache.ts",
	"src/handshake.ts",
	"src/health.ts",
	"src/index.ts",
	"src/licensing.ts",
	"src/media.ts",
	"src/metrics.ts",
	"src/network.ts",
	"src/pin-manifest.ts",
	"src/pipeline.ts",
	"src/relay-server.ts",
	"src/resilience.ts",
	"src/scheduler.ts",
	"src/security-engine.ts",
	"src/security.ts",
	"src/sfu.ts",
	"src/smart.ts",
	"src/updates.ts",
}

// PinManifestApp is one consumer's re-pin contract. OptionalCapabilities
// may name not-implemented capabilities (media.audio/clipboard): asked
// optionally they are reported unavailable, never granted. PinCommit is
// required iff Status is "re-pinned" — no commit, no claim.
type PinManifestApp struct {
	Consumer             string   `json:"consumer"`
	App                  string   `json:"app"`
	Language             string   `json:"language"`
	Order                int      `json:"order"`
	Pin                  string   `json:"pin"`
	HandshakeMinVersion  string   `json:"handshakeMinVersion"`
	RequiredCapabilities []string `json:"requiredCapabilities"`
	OptionalCapabilities []string `json:"optionalCapabilities"`
	Status               string   `json:"status"`
	PinCommit            string   `json:"pinCommit,omitempty"`
}

// PinManifest is pin-manifest.json at the repo root, as data.
type PinManifest struct {
	SchemaVersion              int               `json:"schemaVersion"`
	EngineVersion              string            `json:"engineVersion"`
	Excluded                   []string          `json:"excluded"`
	NotImplementedCapabilities []string          `json:"notImplementedCapabilities"`
	Apps                       []PinManifestApp  `json:"apps"`
	SourceChecksums            map[string]string `json:"sourceChecksums"`
}

// PinManifestResult reports the outcome; Offending names the consumer,
// capability, or path when one can be named.
type PinManifestResult struct {
	OK        bool   `json:"ok"`
	Reason    string `json:"reason"`
	Offending string `json:"offending,omitempty"`
}

func pinManifestNormalize(v string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(v) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func pinManifestContains(list []string, want string) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}

func pinManifestIsHex(v string, n int) bool {
	if len(v) != n {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func pinManifestBounded(v string) bool { return len(v) > 0 && len(v) <= 128 }

// ValidatePinManifest validates a parsed pin-manifest.json against this
// engine build. Pure and fail-closed, identical reasons to the TS
// validator. It verifies shape and honesty; verifying checksum VALUES
// against a vendored tree is VerifyVendoredSources below (the host
// hashes its copied files, the engine compares).
func ValidatePinManifest(m PinManifest) PinManifestResult {
	fail := func(reason, offending string) PinManifestResult {
		return PinManifestResult{OK: false, Reason: reason, Offending: offending}
	}
	if m.SchemaVersion != PinManifestSchemaVersion {
		return fail("unsupported_schema_version", "")
	}
	if m.EngineVersion != Version {
		return fail("engine_version_mismatch", m.EngineVersion)
	}
	if len(m.Excluded) != len(PinManifestExcluded) {
		return fail("excluded_list_mismatch", "")
	}
	for _, name := range PinManifestExcluded {
		if !pinManifestContains(m.Excluded, name) {
			return fail("excluded_list_mismatch", "")
		}
	}
	if len(m.NotImplementedCapabilities) != len(EngineNotImplementedCapabilities) {
		return fail("not_implemented_mismatch", "")
	}
	for _, c := range EngineNotImplementedCapabilities {
		if !pinManifestContains(m.NotImplementedCapabilities, c) {
			return fail("not_implemented_mismatch", "")
		}
	}
	if len(m.Apps) == 0 {
		return fail("invalid_manifest", "")
	}
	if len(m.Apps) > MaxPinManifestApps {
		return fail("too_many_apps", "")
	}
	excludedNorm := map[string]bool{}
	for _, name := range PinManifestExcluded {
		excludedNorm[pinManifestNormalize(name)] = true
	}
	seenConsumers := map[string]bool{}
	seenAppLanguage := map[string]bool{}
	expectedOrder := 1
	for _, entry := range m.Apps {
		if !pinManifestBounded(entry.Consumer) || !pinManifestBounded(entry.App) ||
			!pinManifestContains([]string{"typescript", "go", "rust", "c"}, entry.Language) {
			return fail("invalid_app_entry", entry.Consumer)
		}
		if excludedNorm[pinManifestNormalize(entry.App)] ||
			excludedNorm[pinManifestNormalize(entry.Consumer)] {
			return fail("excluded_app_present", entry.Consumer)
		}
		appLang := entry.App + "\x00" + entry.Language
		if seenConsumers[entry.Consumer] || seenAppLanguage[appLang] {
			return fail("duplicate_app", entry.Consumer)
		}
		seenConsumers[entry.Consumer] = true
		seenAppLanguage[appLang] = true
		if entry.Order != expectedOrder {
			return fail("invalid_repin_order", entry.Consumer)
		}
		expectedOrder++
		if _, _, _, ok := parseEngineVersion(entry.Pin); !ok || entry.Pin != Version {
			return fail("non_exact_pin", entry.Consumer)
		}
		if entry.HandshakeMinVersion != Version {
			return fail("handshake_version_mismatch", entry.Consumer)
		}
		if len(entry.RequiredCapabilities)+len(entry.OptionalCapabilities) >
			MaxPinManifestCapabilities {
			return fail("too_many_capabilities", entry.Consumer)
		}
		required := map[string]bool{}
		for _, cap := range entry.RequiredCapabilities {
			if !pinManifestBounded(cap) {
				return fail("unknown_required_capability", entry.Consumer)
			}
			if required[cap] {
				return fail("duplicate_capability", cap)
			}
			required[cap] = true
			if pinManifestContains(EngineNotImplementedCapabilities, cap) {
				return fail("required_capability_not_implemented", cap)
			}
			if !pinManifestContains(EngineCapabilities, cap) {
				return fail("unknown_required_capability", cap)
			}
		}
		optional := map[string]bool{}
		for _, cap := range entry.OptionalCapabilities {
			if !pinManifestBounded(cap) {
				return fail("unknown_optional_capability", entry.Consumer)
			}
			if optional[cap] {
				return fail("duplicate_capability", cap)
			}
			optional[cap] = true
			if required[cap] {
				return fail("optional_overlaps_required", cap)
			}
			if !pinManifestContains(EngineCapabilities, cap) &&
				!pinManifestContains(EngineNotImplementedCapabilities, cap) {
				return fail("unknown_optional_capability", cap)
			}
		}
		if !pinManifestContains([]string{"not-repinned", "not-bound", "re-pinned"}, entry.Status) {
			return fail("invalid_status", entry.Consumer)
		}
		if entry.Status == "re-pinned" && !pinManifestIsHex(entry.PinCommit, 40) {
			return fail("invalid_status", entry.Consumer)
		}
		if entry.Status != "re-pinned" && entry.PinCommit != "" {
			return fail("invalid_status", entry.Consumer)
		}
	}
	for path := range m.SourceChecksums {
		if !pinManifestContains(PinManifestChecksumPaths, path) {
			return fail("unknown_checksum_path", path)
		}
	}
	for _, path := range PinManifestChecksumPaths {
		value, ok := m.SourceChecksums[path]
		if !ok {
			return fail("missing_checksum", path)
		}
		if !pinManifestIsHex(value, 64) {
			return fail("invalid_checksum", path)
		}
	}
	return PinManifestResult{OK: true, Reason: "ok"}
}

// VendoredSourcesResult reports VerifyVendoredSources; Verified counts
// files proven to match the manifest before any refusal.
type VendoredSourcesResult struct {
	OK        bool   `json:"ok"`
	Reason    string `json:"reason"`
	Offending string `json:"offending,omitempty"`
	Verified  int    `json:"verified"`
}

// VerifyVendoredSources verifies a host's vendored copy against the
// manifest checksums (v0.3.5 — the step docs/RMM-MEDIA-SWAP.md left
// manual). The host hashes the files it copied (SHA-256 hex, keyed by
// the manifest's repo-relative paths); this compares, fail-closed.
// paths nil verifies every checksum path; an explicit subset verifies
// exactly that subset — NexusRMM media vendors only the six
// native/go/*.go non-test files, so it passes those six. An empty,
// duplicated, or unknown subset is refused, as is any actual entry
// outside the requested set (an unrequested extra is never silently
// trusted). Checks run in canonical PinManifestChecksumPaths order, so
// the refusal and Verified count are deterministic; semantics mirror
// TS verifyVendoredSources, conformance vendoredSources cases are
// asserted identically in both suites.
func VerifyVendoredSources(m PinManifest, actual map[string]string, paths []string) VendoredSourcesResult {
	fail := func(reason, offending string, verified int) VendoredSourcesResult {
		return VendoredSourcesResult{OK: false, Reason: reason, Offending: offending, Verified: verified}
	}
	if r := ValidatePinManifest(m); !r.OK {
		return fail(r.Reason, r.Offending, 0)
	}
	requested := PinManifestChecksumPaths
	if paths != nil {
		if len(paths) == 0 || len(paths) > len(PinManifestChecksumPaths) {
			return fail("invalid_vendored_sources", "", 0)
		}
		seen := map[string]bool{}
		for _, path := range paths {
			if !pinManifestBounded(path) {
				return fail("invalid_vendored_sources", "", 0)
			}
			if seen[path] {
				return fail("duplicate_checksum_path", path, 0)
			}
			seen[path] = true
			if !pinManifestContains(PinManifestChecksumPaths, path) {
				return fail("unknown_checksum_path", path, 0)
			}
		}
		requested = nil
		for _, path := range PinManifestChecksumPaths {
			if seen[path] {
				requested = append(requested, path)
			}
		}
	}
	if actual == nil || len(actual) > MaxVendoredSourcePaths {
		return fail("invalid_vendored_sources", "", 0)
	}
	actualPaths := make([]string, 0, len(actual))
	for path := range actual {
		actualPaths = append(actualPaths, path)
	}
	sort.Strings(actualPaths)
	for _, path := range actualPaths {
		if !pinManifestContains(requested, path) {
			return fail("unknown_checksum_path", path, 0)
		}
	}
	verified := 0
	for _, path := range requested {
		value, ok := actual[path]
		if !ok {
			return fail("missing_checksum", path, verified)
		}
		if !pinManifestIsHex(value, 64) {
			return fail("invalid_checksum", path, verified)
		}
		if value != m.SourceChecksums[path] {
			return fail("checksum_mismatch", path, verified)
		}
		verified++
	}
	return VendoredSourcesResult{OK: true, Reason: "ok", Verified: verified}
}

// RepinReport is the host re-pin attestation (v0.3.6): one fail-closed
// structured result proving exact pin, handshake minimum, required
// capabilities implemented, optional audio/clipboard unavailable, and
// the vendored subset checksum-verified. StatusAfter is "re-pinned"
// only when OK and a valid pinCommit was presented.
type RepinReport struct {
	OK                   bool     `json:"ok"`
	Reason               string   `json:"reason"`
	Offending            string   `json:"offending,omitempty"`
	Consumer             string   `json:"consumer,omitempty"`
	App                  string   `json:"app,omitempty"`
	Language             string   `json:"language,omitempty"`
	Order                int      `json:"order,omitempty"`
	EngineVersion        string   `json:"engineVersion"`
	Pin                  string   `json:"pin,omitempty"`
	HandshakeMinVersion  string   `json:"handshakeMinVersion,omitempty"`
	RequiredCapabilities []string `json:"requiredCapabilities"`
	AvailableOptional    []string `json:"availableOptional"`
	UnavailableOptional  []string `json:"unavailableOptional"`
	Verified             int      `json:"verified"`
	StatusBefore         string   `json:"statusBefore,omitempty"`
	StatusAfter          string   `json:"statusAfter,omitempty"`
	PinCommit            string   `json:"pinCommit,omitempty"`
}

// BuildRepinReport mirrors TS buildRepinReport. pinCommit "" means no
// commit presented: the report proves readiness, StatusAfter stays.
// Unknown or excluded consumers are refused. Conformance repinReport
// cases are asserted identically in both suites; Rust/C do not parse
// the manifest — no parity claimed there.
func BuildRepinReport(m PinManifest, consumer string, actual map[string]string, paths []string, pinCommit string) RepinReport {
	base := RepinReport{
		Reason: "invalid_manifest", EngineVersion: Version,
		RequiredCapabilities: []string{}, AvailableOptional: []string{},
		UnavailableOptional: []string{},
	}
	if pinManifestBounded(consumer) {
		base.Consumer = consumer
	}
	fail := func(reason, offending string) RepinReport {
		r := base
		r.OK = false
		r.Reason = reason
		r.Offending = offending
		return r
	}
	if r := ValidatePinManifest(m); !r.OK {
		return fail(r.Reason, r.Offending)
	}
	if !pinManifestBounded(consumer) {
		return fail("unknown_consumer", "")
	}
	for _, name := range PinManifestExcluded {
		if pinManifestNormalize(name) == pinManifestNormalize(consumer) {
			return fail("excluded_app_present", consumer)
		}
	}
	var entry *PinManifestApp
	for i := range m.Apps {
		if m.Apps[i].Consumer == consumer {
			entry = &m.Apps[i]
			break
		}
	}
	if entry == nil {
		return fail("unknown_consumer", consumer)
	}
	base.App = entry.App
	base.Language = entry.Language
	base.Order = entry.Order
	base.Pin = entry.Pin
	base.HandshakeMinVersion = entry.HandshakeMinVersion
	base.RequiredCapabilities = append([]string{}, entry.RequiredCapabilities...)
	for _, cap := range entry.OptionalCapabilities {
		if pinManifestContains(EngineNotImplementedCapabilities, cap) {
			base.UnavailableOptional = append(base.UnavailableOptional, cap)
		} else {
			base.AvailableOptional = append(base.AvailableOptional, cap)
		}
	}
	base.StatusBefore = entry.Status
	base.StatusAfter = entry.Status

	if pinCommit != "" && !pinManifestIsHex(pinCommit, 40) {
		return fail("invalid_status", consumer)
	}
	if entry.Status == "re-pinned" && pinCommit != "" && pinCommit != entry.PinCommit {
		return fail("invalid_status", consumer)
	}
	vendored := VerifyVendoredSources(m, actual, paths)
	base.Verified = vendored.Verified
	if !vendored.OK {
		return fail(vendored.Reason, vendored.Offending)
	}
	commit := pinCommit
	if commit == "" && entry.Status == "re-pinned" {
		commit = entry.PinCommit
	}
	base.OK = true
	base.Reason = "ok"
	base.PinCommit = commit
	if commit != "" {
		base.StatusAfter = "re-pinned"
	}
	return base
}
