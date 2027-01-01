package nova

// v0.3.4 pin manifest + v0.3.5 vendored-source verification (Go
// mirror): shipped ../../pin-manifest.json validates, conformance
// mutation cases refuse with the same reasons as the TS validator.
// Checksum VALUES against the tree are asserted in the TS suite;
// here the shape/honesty contract is asserted.
import (
	"encoding/json"
	"os"
	"testing"
)

func loadPinManifest(t *testing.T) PinManifest {
	t.Helper()
	raw, err := os.ReadFile("../../pin-manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	var m PinManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func clonePinManifest(t *testing.T, m PinManifest) PinManifest {
	t.Helper()
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	var out PinManifest
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestPinManifestShippedValidates(t *testing.T) {
	m := loadPinManifest(t)
	if r := ValidatePinManifest(m); !r.OK || r.Reason != "ok" {
		t.Fatalf("shipped manifest: %+v", r)
	}
	if Version != "0.3.16" || m.EngineVersion != "0.3.16" {
		t.Fatalf("version %s manifest %s", Version, m.EngineVersion)
	}
	if m.Apps[0].Consumer != "nexusrmm-media" || m.Apps[0].Language != "go" {
		t.Fatalf("first re-pin must be NexusRMM media (Go): %+v", m.Apps[0])
	}
	for _, app := range m.Apps {
		if app.Pin != "0.3.16" || app.HandshakeMinVersion != "0.3.16" {
			t.Fatalf("%s pin %s handshake %s", app.Consumer, app.Pin, app.HandshakeMinVersion)
		}
		if app.Status != "not-repinned" && app.Status != "not-bound" {
			t.Fatalf("%s claims status %s", app.Consumer, app.Status)
		}
		for _, cap := range app.RequiredCapabilities {
			if cap == "media.audio" || cap == "media.clipboard" {
				t.Fatalf("%s requires not-implemented %s", app.Consumer, cap)
			}
		}
	}
}

func TestPinManifestConformanceCases(t *testing.T) {
	raw, err := os.ReadFile("../../conformance/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		PinManifest []struct {
			Case   string `json:"case"`
			OK     bool   `json:"ok"`
			Reason string `json:"reason"`
		} `json:"pinManifest"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.PinManifest) == 0 {
		t.Fatal("no pinManifest conformance cases")
	}
	shipped := loadPinManifest(t)
	drop := func(list []string, want string) []string {
		out := []string{}
		for _, s := range list {
			if s != want {
				out = append(out, s)
			}
		}
		return out
	}
	for _, c := range v.PinManifest {
		m := clonePinManifest(t, shipped)
		switch c.Case {
		case "valid":
		case "range_pin":
			m.Apps[0].Pin = "^" + Version
		case "required_audio":
			m.Apps[0].RequiredCapabilities = append(m.Apps[0].RequiredCapabilities, "media.audio")
			m.Apps[0].OptionalCapabilities = drop(m.Apps[0].OptionalCapabilities, "media.audio")
		case "required_clipboard":
			m.Apps[0].RequiredCapabilities = append(m.Apps[0].RequiredCapabilities, "media.clipboard")
			m.Apps[0].OptionalCapabilities = drop(m.Apps[0].OptionalCapabilities, "media.clipboard")
		case "unknown_required":
			m.Apps[0].RequiredCapabilities = append(m.Apps[0].RequiredCapabilities, "core.teleport")
		case "optional_overlap":
			m.Apps[0].OptionalCapabilities = append(m.Apps[0].OptionalCapabilities, m.Apps[0].RequiredCapabilities[0])
		case "unknown_optional":
			m.Apps[0].OptionalCapabilities = append(m.Apps[0].OptionalCapabilities, "media.teleport")
		case "excluded_app":
			m.Apps[1].App = "NovaNexus"
		case "duplicate_consumer":
			m.Apps[1].Consumer = m.Apps[0].Consumer
		case "wrong_engine_version":
			m.EngineVersion = "0.3.3"
		case "missing_checksum":
			delete(m.SourceChecksums, "src/media.ts")
		case "invalid_checksum":
			m.SourceChecksums["src/media.ts"] = "not-a-hash"
		case "repinned_without_commit":
			m.Apps[0].Status = "re-pinned"
		default:
			t.Fatalf("unknown case %s", c.Case)
		}
		r := ValidatePinManifest(m)
		if r.OK != c.OK || r.Reason != c.Reason {
			t.Fatalf("%s: got %+v want ok=%v reason=%s", c.Case, r, c.OK, c.Reason)
		}
	}
}

func TestVendoredSourcesConformanceCases(t *testing.T) {
	raw, err := os.ReadFile("../../conformance/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		VendoredSources []struct {
			Case     string `json:"case"`
			OK       bool   `json:"ok"`
			Reason   string `json:"reason"`
			Verified int    `json:"verified"`
		} `json:"vendoredSources"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.VendoredSources) == 0 {
		t.Fatal("no vendoredSources conformance cases")
	}
	shipped := loadPinManifest(t)
	goSubset := []string{
		"native/go/handshake.go", "native/go/media.go", "native/go/nova.go",
		"native/go/pin_manifest.go", "native/go/redact.go",
		"native/go/security_engine.go",
	}
	zeros := "0000000000000000000000000000000000000000000000000000000000000000"
	for _, c := range v.VendoredSources {
		m := clonePinManifest(t, shipped)
		actual := map[string]string{}
		for k, val := range shipped.SourceChecksums {
			actual[k] = val
		}
		var paths []string
		switch c.Case {
		case "valid_all":
		case "valid_go_subset":
			paths = goSubset
			keep := map[string]bool{}
			for _, p := range paths {
				keep[p] = true
			}
			for k := range actual {
				if !keep[k] {
					delete(actual, k)
				}
			}
		case "checksum_mismatch":
			actual["LICENSE"] = zeros
		case "missing_vendored":
			delete(actual, "LICENSE")
		case "invalid_actual_checksum":
			actual["LICENSE"] = "not-a-hash"
		case "unknown_actual":
			actual["src/evil.ts"] = zeros
		case "extra_known_unrequested":
			paths = goSubset
		case "unknown_requested":
			paths = []string{"src/evil.ts"}
		case "duplicate_requested":
			paths = []string{"LICENSE", "LICENSE"}
		case "empty_requested":
			paths = []string{}
		case "invalid_manifest_range_pin":
			m.Apps[0].Pin = "^" + Version
		default:
			t.Fatalf("unknown case %s", c.Case)
		}
		r := VerifyVendoredSources(m, actual, paths)
		if r.OK != c.OK || r.Reason != c.Reason || r.Verified != c.Verified {
			t.Fatalf("%s: got %+v want ok=%v reason=%s verified=%d",
				c.Case, r, c.OK, c.Reason, c.Verified)
		}
	}
	if r := VerifyVendoredSources(shipped, nil, nil); r.OK {
		t.Fatalf("nil actual must refuse: %+v", r)
	}
}

func TestRepinReportConformanceCases(t *testing.T) {
	raw, err := os.ReadFile("../../conformance/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		RepinReport []struct {
			Case                string   `json:"case"`
			OK                  bool     `json:"ok"`
			Reason              string   `json:"reason"`
			Verified            int      `json:"verified"`
			StatusAfter         string   `json:"statusAfter"`
			UnavailableOptional []string `json:"unavailableOptional"`
		} `json:"repinReport"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.RepinReport) == 0 {
		t.Fatal("no repinReport conformance cases")
	}
	shipped := loadPinManifest(t)
	goSubset := []string{
		"native/go/handshake.go", "native/go/media.go", "native/go/nova.go",
		"native/go/pin_manifest.go", "native/go/redact.go",
		"native/go/security_engine.go",
	}
	commit := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	for _, c := range v.RepinReport {
		actual := map[string]string{}
		for _, p := range goSubset {
			actual[p] = shipped.SourceChecksums[p]
		}
		consumer, pinCommit := "nexusrmm-media", ""
		switch c.Case {
		case "valid_with_commit":
			pinCommit = commit
		case "valid_without_commit":
		case "unknown_consumer":
			consumer = "no-such-consumer"
		case "excluded_consumer":
			consumer = "NovaNexus"
		case "checksum_mismatch":
			actual["native/go/nova.go"] = "0000000000000000000000000000000000000000000000000000000000000000"
		case "invalid_pin_commit":
			pinCommit = "not-a-commit"
		default:
			t.Fatalf("unknown case %s", c.Case)
		}
		r := BuildRepinReport(shipped, consumer, actual, goSubset, pinCommit)
		if r.OK != c.OK || r.Reason != c.Reason || r.Verified != c.Verified ||
			r.StatusAfter != c.StatusAfter {
			t.Fatalf("%s: got %+v want ok=%v reason=%s verified=%d statusAfter=%s",
				c.Case, r, c.OK, c.Reason, c.Verified, c.StatusAfter)
		}
		if len(r.UnavailableOptional) != len(c.UnavailableOptional) {
			t.Fatalf("%s: unavailableOptional %v want %v", c.Case, r.UnavailableOptional, c.UnavailableOptional)
		}
		for i := range c.UnavailableOptional {
			if r.UnavailableOptional[i] != c.UnavailableOptional[i] {
				t.Fatalf("%s: unavailableOptional %v want %v", c.Case, r.UnavailableOptional, c.UnavailableOptional)
			}
		}
		if c.OK && (r.Pin != Version || r.HandshakeMinVersion != Version || r.PinCommit != pinCommit) {
			t.Fatalf("%s: pin/handshake/commit not proven: %+v", c.Case, r)
		}
	}
}
