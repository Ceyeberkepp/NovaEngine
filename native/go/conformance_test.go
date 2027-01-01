package nova

// Cross-language conformance: asserts ../../conformance/vectors.json
// exactly. The same fixture is asserted by the TS, Rust and C suites,
// so an app re-pin proves parity across ports, not just compilation.

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

type conformanceVectors struct {
	EngineVersion  string   `json:"engineVersion"`
	Capabilities   []string `json:"capabilities"`
	NotImplemented []string `json:"notImplementedCapabilities"`
	Handshake      []struct {
		MinVersion *string  `json:"minVersion"`
		Required   []string `json:"required"`
		Optional   []string `json:"optional"`
		// Flat [capability, reason, ...] pairs (see vectors note).
		UnavailableOptional []string `json:"unavailableOptional"`
		OK                  bool     `json:"ok"`
		Reason              string   `json:"reason"`
		Negotiated          []string `json:"negotiated"`
		Offending           string   `json:"offending"`
	} `json:"handshake"`
	Geometry []struct {
		W, H, MaxWidth, OutW, OutH int
	} `json:"geometry"`
	Scale struct {
		Src      []byte `json:"src"`
		Expected []byte `json:"expected"`
	} `json:"scaleBgra2x2To1x1"`
	AIMD []struct {
		TargetKbps   int     `json:"targetKbps"`
		Loss         float64 `json:"loss"`
		MinKbps      int     `json:"minKbps"`
		MaxKbps      int     `json:"maxKbps"`
		ExpectedKbps int     `json:"expectedKbps"`
	} `json:"aimd"`
	LossFraction []struct {
		PrevReceived int64    `json:"prevReceived"`
		PrevLost     int64    `json:"prevLost"`
		CurReceived  int64    `json:"curReceived"`
		CurLost      int64    `json:"curLost"`
		Expected     *float64 `json:"expected"`
	} `json:"lossFraction"`
	TurnCredentials []struct {
		Username    string   `json:"username"`
		Credential  string   `json:"credential"`
		ExpiresAtMs int64    `json:"expiresAtMs"`
		URLs        []string `json:"urls"`
		NowMs       int64    `json:"nowMs"`
		Expected    bool     `json:"expected"`
	} `json:"turnCredentials"`
	Lockout struct {
		MaxFailures     int   `json:"maxFailures"`
		BaseLockMs      int64 `json:"baseLockMs"`
		MaxLockMs       int64 `json:"maxLockMs"`
		FailureWindowMs int64 `json:"failureWindowMs"`
		Steps           []struct {
			NowMs        int64 `json:"nowMs"`
			Locked       bool  `json:"locked"`
			RetryAfterMs int64 `json:"retryAfterMs"`
			Failures     int   `json:"failures"`
		} `json:"steps"`
	} `json:"lockout"`
	AuditChain struct {
		Seq          int64  `json:"seq"`
		TsMs         int64  `json:"tsMs"`
		Actor        string `json:"actor"`
		Action       string `json:"action"`
		Details      string `json:"details"`
		PrevHash     string `json:"prevHash"`
		ExpectedHash string `json:"expectedHash"`
	} `json:"auditChain"`
	ScannerBounds struct {
		MaxScanBytes      int    `json:"maxScanBytes"`
		MaxFrameDimension int    `json:"maxFrameDimension"`
		MaxFrameBytes     int    `json:"maxFrameBytes"`
		MaxClipboardBytes int    `json:"maxClipboardBytes"`
		PatternHaystack   string `json:"patternHaystack"`
		Pattern           string `json:"pattern"`
		PatternOffset     int    `json:"patternOffset"`
	} `json:"scannerBounds"`
	ExactPin []struct {
		Expected *string `json:"expected"`
		OK       bool    `json:"ok"`
		Reason   string  `json:"reason"`
	} `json:"exactPin"`
	MediaSeams struct {
		AudioValid             AudioChannelRequest  `json:"audioValid"`
		AudioNoConsentValid    bool                 `json:"audioNoConsentValid"`
		ClipboardValid         ClipboardSyncRequest `json:"clipboardValid"`
		ClipboardOversizeValid bool                 `json:"clipboardOversizeValid"`
		AudioReason            string               `json:"audioReason"`
		ClipboardReason        string               `json:"clipboardReason"`
		HardwareEncode         bool                 `json:"hardwareEncode"`
	} `json:"mediaSeams"`
}

func loadVectors(t *testing.T) conformanceVectors {
	t.Helper()
	raw, err := os.ReadFile("../../conformance/vectors.json")
	if err != nil {
		t.Fatalf("read conformance fixture: %v", err)
	}
	// Geometry keys are lowercase in the fixture; decode via a shadow.
	var v conformanceVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse conformance fixture: %v", err)
	}
	var shadow struct {
		Geometry []struct {
			W        int `json:"w"`
			H        int `json:"h"`
			MaxWidth int `json:"maxWidth"`
			OutW     int `json:"outW"`
			OutH     int `json:"outH"`
		} `json:"geometry"`
		MediaSeams struct {
			AudioValid struct {
				SessionID      string `json:"sessionId"`
				Consent        bool   `json:"consent"`
				Direction      string `json:"direction"`
				Codec          string `json:"codec"`
				SampleRateHz   int    `json:"sampleRateHz"`
				Channels       int    `json:"channels"`
				MaxBitrateKbps int    `json:"maxBitrateKbps"`
			} `json:"audioValid"`
			ClipboardValid struct {
				SessionID string `json:"sessionId"`
				Consent   bool   `json:"consent"`
				Direction string `json:"direction"`
				Format    string `json:"format"`
				MaxBytes  int    `json:"maxBytes"`
			} `json:"clipboardValid"`
		} `json:"mediaSeams"`
	}
	if err := json.Unmarshal(raw, &shadow); err != nil {
		t.Fatalf("parse conformance shadow: %v", err)
	}
	v.Geometry = nil
	for _, g := range shadow.Geometry {
		v.Geometry = append(v.Geometry, struct{ W, H, MaxWidth, OutW, OutH int }{g.W, g.H, g.MaxWidth, g.OutW, g.OutH})
	}
	a := shadow.MediaSeams.AudioValid
	v.MediaSeams.AudioValid = AudioChannelRequest{a.SessionID, a.Consent, a.Direction, a.Codec, a.SampleRateHz, a.Channels, a.MaxBitrateKbps}
	c := shadow.MediaSeams.ClipboardValid
	v.MediaSeams.ClipboardValid = ClipboardSyncRequest{c.SessionID, c.Consent, c.Direction, c.Format, c.MaxBytes}
	return v
}

func TestConformanceVersionAndCapabilities(t *testing.T) {
	v := loadVectors(t)
	if Version != v.EngineVersion {
		t.Fatalf("Version %q != fixture %q", Version, v.EngineVersion)
	}
	if !reflect.DeepEqual(EngineCapabilities, v.Capabilities) {
		t.Fatalf("capabilities drift: %v vs %v", EngineCapabilities, v.Capabilities)
	}
	if !reflect.DeepEqual(EngineNotImplementedCapabilities, v.NotImplemented) {
		t.Fatalf("not-implemented drift: %v vs %v", EngineNotImplementedCapabilities, v.NotImplemented)
	}
	hello := Hello()
	if hello.Version != v.EngineVersion || hello.Engine != "nova-engine" {
		t.Fatalf("hello = %+v", hello)
	}
}

func TestConformanceHandshake(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.Handshake {
		min := ""
		if c.MinVersion != nil {
			min = *c.MinVersion
		}
		r := NegotiateHandshake(HandshakeRequest{MinVersion: min, RequiredCapabilities: c.Required, OptionalCapabilities: c.Optional})
		if r.OK != c.OK || r.Reason != c.Reason || r.EngineVersion != v.EngineVersion {
			t.Fatalf("handshake %+v = %+v", c, r)
		}
		got := r.NegotiatedCapabilities
		if got == nil {
			got = []string{}
		}
		want := c.Negotiated
		if want == nil {
			want = []string{}
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("handshake %+v negotiated %v want %v", c, got, want)
		}
		flat := []string{}
		for _, u := range r.UnavailableOptionalCapabilities {
			flat = append(flat, u.Capability, u.Reason)
		}
		wantFlat := c.UnavailableOptional
		if wantFlat == nil {
			wantFlat = []string{}
		}
		if !reflect.DeepEqual(flat, wantFlat) {
			t.Fatalf("handshake %+v unavailable %v want %v", c, flat, wantFlat)
		}
		if c.Offending != "" && r.OffendingCapability != c.Offending {
			t.Fatalf("handshake %+v offending %q want %q", c, r.OffendingCapability, c.Offending)
		}
	}
	tooMany := make([]string, MaxRequiredCapabilities+1)
	for i := range tooMany {
		tooMany[i] = "core.pipeline"
	}
	if r := NegotiateHandshake(HandshakeRequest{RequiredCapabilities: tooMany}); r.OK || r.Reason != "too_many_required_capabilities" {
		t.Fatalf("oversized handshake = %+v", r)
	} // Required+optional combined >64 fails closed; audio/clipboard as
	// OPTIONAL is ok, never granted, honest reason.
	opt64 := make([]string, MaxOptionalCapabilities)
	for i := range opt64 {
		opt64[i] = "core.cache"
	}
	if r := NegotiateHandshake(HandshakeRequest{RequiredCapabilities: []string{"core.pipeline"}, OptionalCapabilities: opt64}); r.OK || r.Reason != "too_many_required_capabilities" {
		t.Fatalf("combined oversized handshake = %+v", r)
	}
	r := NegotiateHandshake(HandshakeRequest{MinVersion: v.EngineVersion, RequiredCapabilities: []string{"media.video"}, OptionalCapabilities: []string{"media.audio", "media.clipboard"}})
	if !r.OK || !reflect.DeepEqual(r.NegotiatedCapabilities, []string{"media.video"}) ||
		!reflect.DeepEqual(r.UnavailableOptionalCapabilities, []UnavailableOptionalCapability{{"media.audio", "capability_not_implemented"}, {"media.clipboard", "capability_not_implemented"}}) {
		t.Fatalf("optional audio/clipboard handshake = %+v", r)
	}
}

func TestConformanceMediaVectors(t *testing.T) {
	v := loadVectors(t)
	for _, g := range v.Geometry {
		if got := ScaledGeometry(g.W, g.H, g.MaxWidth); got != (Geometry{g.OutW, g.OutH}) {
			t.Fatalf("geometry %+v = %+v", g, got)
		}
	}
	out, err := ScaleBGRA(v.Scale.Src, 2, 2, Geometry{1, 1})
	if err != nil || !reflect.DeepEqual(out, v.Scale.Expected) {
		t.Fatalf("scale = %v err=%v", out, err)
	}
	for _, a := range v.AIMD {
		c := NewBitrateController(a.TargetKbps, a.MinKbps, a.MaxKbps)
		if got := c.OnLossFraction(a.Loss, time.UnixMilli(1000)); got != a.ExpectedKbps {
			t.Fatalf("aimd %+v = %d", a, got)
		}
	}
	for _, l := range v.LossFraction {
		got, ok := LossFractionFromStats(
			RtpStatsSample{l.PrevReceived, l.PrevLost}, RtpStatsSample{l.CurReceived, l.CurLost})
		if l.Expected == nil {
			if ok {
				t.Fatalf("loss %+v = %v, want not-ok", l, got)
			}
		} else if !ok || got != *l.Expected {
			t.Fatalf("loss %+v = %v ok=%v", l, got, ok)
		}
	}
	for _, c := range v.TurnCredentials {
		cred := &TurnCredential{Username: c.Username, Credential: c.Credential,
			ExpiresAtMs: c.ExpiresAtMs, URLs: c.URLs}
		if got := IsTurnCredentialUsable(cred, c.NowMs); got != c.Expected {
			t.Fatalf("turn credential %+v = %v, want %v", c, got, c.Expected)
		}
	}
	if IsTurnCredentialUsable(nil, 1000) {
		t.Fatal("nil TURN credential must not be usable")
	}
}

func TestConformanceSecurityVectors(t *testing.T) {
	v := loadVectors(t)
	g := NewLockoutGuard(LockoutOptions{
		MaxFailures: v.Lockout.MaxFailures, BaseLockMs: v.Lockout.BaseLockMs,
		MaxLockMs: v.Lockout.MaxLockMs, FailureWindowMs: v.Lockout.FailureWindowMs,
	})
	for _, s := range v.Lockout.Steps {
		st := g.RecordFailure("device-01", s.NowMs)
		if st.Locked != s.Locked || st.RetryAfterMs != s.RetryAfterMs || st.Failures != s.Failures {
			t.Fatalf("lockout step %+v = %+v", s, st)
		}
	}
	if AuditGenesisHash != v.AuditChain.PrevHash {
		t.Fatal("genesis hash drift")
	}
	if got := AuditEntryHash(v.AuditChain.Seq, v.AuditChain.TsMs, v.AuditChain.Actor,
		v.AuditChain.Action, v.AuditChain.Details, v.AuditChain.PrevHash); got != v.AuditChain.ExpectedHash {
		t.Fatalf("audit hash = %s want %s", got, v.AuditChain.ExpectedHash)
	}
	if MaxScanBytes != v.ScannerBounds.MaxScanBytes ||
		MaxFrameDimension != v.ScannerBounds.MaxFrameDimension ||
		MaxFrameBytes != v.ScannerBounds.MaxFrameBytes ||
		MaxClipboardBytes != v.ScannerBounds.MaxClipboardBytes {
		t.Fatal("scanner/frame bounds drift")
	}
	scanner := NewBytePatternScanner(0, 0)
	if !scanner.Add("evil", []byte(v.ScannerBounds.Pattern)) {
		t.Fatal("pattern add refused")
	}
	hits, err := scanner.Scan([]byte(v.ScannerBounds.PatternHaystack))
	if err != nil || len(hits) != 1 {
		t.Fatalf("pattern scan hits=%v err=%v", hits, err)
	}
}

func TestConformanceMediaSeamsHonest(t *testing.T) {
	v := loadVectors(t)
	if !ValidateAudioChannelRequest(v.MediaSeams.AudioValid) {
		t.Fatal("valid audio request refused")
	}
	noConsent := v.MediaSeams.AudioValid
	noConsent.Consent = false
	if ValidateAudioChannelRequest(noConsent) != v.MediaSeams.AudioNoConsentValid {
		t.Fatal("audio without consent must be invalid")
	}
	if !ValidateClipboardSyncRequest(v.MediaSeams.ClipboardValid) {
		t.Fatal("valid clipboard request refused")
	}
	oversize := v.MediaSeams.ClipboardValid
	oversize.MaxBytes = MaxClipboardBytes + 1
	if ValidateClipboardSyncRequest(oversize) != v.MediaSeams.ClipboardOversizeValid {
		t.Fatal("oversize clipboard must be invalid")
	}
	caps := ReportMediaCapabilities(nil)
	if caps.Audio || caps.AudioReason != v.MediaSeams.AudioReason ||
		caps.Clipboard || caps.ClipboardReason != v.MediaSeams.ClipboardReason ||
		caps.HardwareEncode != v.MediaSeams.HardwareEncode {
		t.Fatalf("capabilities dishonest: %+v", caps)
	}
}

func TestConformanceExactPin(t *testing.T) {
	v := loadVectors(t)
	if len(v.ExactPin) < 10 {
		t.Fatalf("exactPin cases = %d, want >= 10", len(v.ExactPin))
	}
	for _, c := range v.ExactPin {
		expected := ""
		if c.Expected != nil {
			expected = *c.Expected
		}
		r := VerifyExactPin(expected)
		if r.OK != c.OK || r.Reason != c.Reason || r.EngineVersion != v.EngineVersion || r.ExpectedVersion != expected {
			t.Fatalf("exactPin %q = %+v, want ok=%v reason=%q", expected, r, c.OK, c.Reason)
		}
	}
}

func TestConformanceUpdateRollout(t *testing.T) {
	if CompareVersions("0.10.0", "0.9.9") <= 0 {
		t.Fatal("0.10.0 > 0.9.9")
	}
	if CompareVersions("v1.2.3", "1.2.3") != 0 || CompareVersions("1.0.0-beta", "1.0.0") != 0 {
		t.Fatal("equal versions")
	}
	if CompareVersions("0.3.12", "0.3.16") >= 0 {
		t.Fatal("0.3.12 < 0.3.16")
	}
	if RolloutBucket("i1", "app", "1.0.0") != 48 ||
		RolloutBucket("install-1", "NexusRMM", "0.1.67") != 4 ||
		RolloutBucket("install-42", "HorusSupport", "0.50.0") != 41 {
		t.Fatal("rollout buckets")
	}
	if InRollout("i1", "app", "1.0.0", 48) || !InRollout("i1", "app", "1.0.0", 49) ||
		InRollout("i1", "app", "1.0.0", 0) || !InRollout("i1", "app", "1.0.0", 100) {
		t.Fatal("inRollout gates")
	}
}

func TestConformanceSafeRedirect(t *testing.T) {
	cases := []struct{ in, fb, want string }{
		{"/dashboard", "/home", "/dashboard"},
		{"/dashboard?next=%2Fhome", "/home", "/dashboard?next=%2Fhome"},
		{"//evil.example", "/home", "/home"},
		{"/\\evil.example", "/home", "/home"},
		{"/\t/evil.example", "/home", "/home"},
		{"/%2fevil.example", "/home", "/home"},
		{"/%5Cevil.example", "/home", "/home"},
		{"https://evil.example", "/home", "/home"},
		{"", "/home", "/home"},
		{"", "//evil.example", "/"},
		{"/ok path", "/home", "/home"},
	}
	for _, c := range cases {
		if got := SafeRedirectPath(c.in, c.fb); got != c.want {
			t.Fatalf("SafeRedirectPath(%q,%q)=%q want %q", c.in, c.fb, got, c.want)
		}
		if IsSafeRedirectPath(c.in) != (c.want == c.in && c.in != "") {
			t.Fatalf("IsSafeRedirectPath(%q) mismatch", c.in)
		}
	}
}
