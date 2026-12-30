package nova

// v0.3.4 pin manifest (Go mirror): shipped ../../pin-manifest.json
// validates, conformance mutation cases refuse with the same reasons
// as the TS validator. Checksum VALUES against the tree are asserted
// in the TS suite; here the shape/honesty contract is asserted.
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
	if Version != "0.3.4" || m.EngineVersion != "0.3.4" {
		t.Fatalf("version %s manifest %s", Version, m.EngineVersion)
	}
	if m.Apps[0].Consumer != "nexusrmm-media" || m.Apps[0].Language != "go" {
		t.Fatalf("first re-pin must be NexusRMM media (Go): %+v", m.Apps[0])
	}
	for _, app := range m.Apps {
		if app.Pin != "0.3.4" || app.HandshakeMinVersion != "0.3.4" {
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
