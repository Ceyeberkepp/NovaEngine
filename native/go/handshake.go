package nova

// Nova Engine handshake / capability negotiation (v0.5.0; handshake
// introduced v0.3.2, optional capabilities v0.3.3) — Go mirror of
// src/handshake.ts. Semantics identical in TS/Go/Rust/C and pinned by
// ../../conformance/vectors.json, asserted in all four test suites.
//
// A host adapter negotiates before trusting a pinned engine copy: major
// version must match, the host minimum must not be newer than the
// engine, and every required capability must be implemented. Unknown
// names and known-but-not-implemented names (media.audio,
// media.clipboard, media.hardware_encode, feed/YARA/signature-DB seams)
// fail closed with distinct reasons. Proprietary; see ../../LICENSE.
// Not for Nexus Workspace/NovaNexus.

// EngineCapabilities is the canonical implemented set, in canonical
// order: negotiated sets are reported in this order.
var EngineCapabilities = []string{
	"core.pipeline",
	"core.cache",
	"core.scheduler",
	"core.resilience",
	"core.observability",
	"core.network",
	"core.updates",
	"core.licensing",
	"core.smart",
	"core.rate_limit",
	"media.video",
	"media.adaptive_bitrate",
	"media.frame_pacing",
	"media.turn_credentials",
	"media.signaling_validation",
	"media.sfu",
	"media.nova_signaling",
	"media.nova_relay",
	"media.data_channel",
	"security.lockout",
	"security.audit_chain",
	"security.tokens",
	"security.ioc_matcher",
	"security.scanners",
	"security.watermark",
	"security.redaction",
	"ai.agentic_core",
	"ai.automation",
	"ai.hardware_tiering",
	"ai.disk_spill",
}

// EngineNotImplementedCapabilities are known names the engine does not
// implement. Requiring one fails with capability_not_implemented.
// Audio/clipboard stay here until implemented and proven on a real
// machine; feeds/YARA/signature databases are host-loaded seams.
var EngineNotImplementedCapabilities = []string{
	"media.audio",
	"media.clipboard",
	"media.hardware_encode",
	"security.threat_intel_feeds",
	"security.yara",
	"security.signature_databases",
	"ai.bundled_model",
	"ai.speculative_decoding",
}

// MaxRequiredCapabilities bounds a handshake request fail-closed.
// Required + optional combined are bound by the same limit.
const MaxRequiredCapabilities = 64

// MaxOptionalCapabilities bounds the optional list fail-closed.
const MaxOptionalCapabilities = 64

// HandshakeRequest is what a host adapter asks for at startup.
type HandshakeRequest struct {
	// MinVersion is "MAJOR.MINOR.PATCH"; "" accepts any version of the
	// engine major. Major must match exactly; minimum must not be newer
	// than the engine.
	MinVersion string
	// RequiredCapabilities must all be implemented.
	RequiredCapabilities []string
	// OptionalCapabilities (v0.3.3) are granted when implemented;
	// not-implemented (media.audio, media.clipboard, ...) and unknown
	// names are reported unavailable with a reason, never granted, and
	// do not fail the handshake.
	OptionalCapabilities []string
}

// UnavailableOptionalCapability is one optional capability not granted.
type UnavailableOptionalCapability struct {
	Capability string `json:"capability"`
	Reason     string `json:"reason"`
}

// HandshakeResult reports the outcome. EngineVersion is always the
// version actually loaded, even on failure, so a host can log its pin.
type HandshakeResult struct {
	OK                     bool     `json:"ok"`
	Reason                 string   `json:"reason"`
	EngineVersion          string   `json:"engineVersion"`
	NegotiatedCapabilities []string `json:"negotiatedCapabilities"`
	// UnavailableOptionalCapabilities: optional names not granted, in
	// first-request order, de-duplicated. Empty on failure.
	UnavailableOptionalCapabilities []UnavailableOptionalCapability `json:"unavailableOptionalCapabilities"`
	OffendingCapability             string                          `json:"offendingCapability,omitempty"`
}

func parseEngineVersion(v string) (major, minor, patch int, ok bool) {
	parts := 0
	cur := 0
	digits := 0
	vals := [3]int{}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if c == '.' {
			if digits == 0 || parts >= 2 {
				return 0, 0, 0, false
			}
			vals[parts] = cur
			parts++
			cur, digits = 0, 0
			continue
		}
		if c < '0' || c > '9' {
			return 0, 0, 0, false
		}
		digits++
		if digits > 9 {
			return 0, 0, 0, false
		}
		cur = cur*10 + int(c-'0')
	}
	if digits == 0 || parts != 2 {
		return 0, 0, 0, false
	}
	vals[2] = cur
	return vals[0], vals[1], vals[2], true
}

// NegotiateHandshake fails closed on a malformed version request, major
// mismatch, a minimum newer than the engine, an oversized requirement
// list, an unknown required capability, or a not-implemented one. It
// never grants a capability the engine does not implement.
func NegotiateHandshake(req HandshakeRequest) HandshakeResult {
	fail := func(reason, offending string) HandshakeResult {
		return HandshakeResult{OK: false, Reason: reason, EngineVersion: Version,
			NegotiatedCapabilities:          []string{},
			UnavailableOptionalCapabilities: []UnavailableOptionalCapability{},
			OffendingCapability:             offending}
	}
	eMajor, eMinor, ePatch, _ := parseEngineVersion(Version)
	if req.MinVersion != "" {
		major, minor, patch, ok := parseEngineVersion(req.MinVersion)
		if !ok {
			return fail("invalid_version_request", "")
		}
		if major != eMajor {
			return fail("version_major_mismatch", "")
		}
		if minor > eMinor || (minor == eMinor && patch > ePatch) {
			return fail("engine_too_old", "")
		}
	}
	if len(req.RequiredCapabilities) > MaxRequiredCapabilities ||
		len(req.OptionalCapabilities) > MaxOptionalCapabilities ||
		len(req.RequiredCapabilities)+len(req.OptionalCapabilities) > MaxRequiredCapabilities {
		return fail("too_many_required_capabilities", "")
	}
	implemented := make(map[string]bool, len(EngineCapabilities))
	for _, c := range EngineCapabilities {
		implemented[c] = true
	}
	notImplemented := make(map[string]bool, len(EngineNotImplementedCapabilities))
	for _, c := range EngineNotImplementedCapabilities {
		notImplemented[c] = true
	}
	granted := map[string]bool{}
	for _, cap := range req.RequiredCapabilities {
		if cap == "" || len(cap) > 128 {
			return fail("unknown_required_capability", cap)
		}
		if notImplemented[cap] {
			return fail("capability_not_implemented", cap)
		}
		if !implemented[cap] {
			return fail("unknown_required_capability", cap)
		}
		granted[cap] = true
	}
	unavailable := []UnavailableOptionalCapability{}
	unavailableSeen := map[string]bool{}
	for _, cap := range req.OptionalCapabilities {
		if granted[cap] {
			continue
		}
		if implemented[cap] {
			granted[cap] = true
			continue
		}
		if unavailableSeen[cap] {
			continue
		}
		unavailableSeen[cap] = true
		reason := "unknown_optional_capability"
		if cap != "" && len(cap) <= 128 && notImplemented[cap] {
			reason = "capability_not_implemented"
		}
		unavailable = append(unavailable, UnavailableOptionalCapability{Capability: cap, Reason: reason})
	}
	negotiated := []string{}
	for _, c := range EngineCapabilities {
		if granted[c] {
			negotiated = append(negotiated, c)
		}
	}
	return HandshakeResult{OK: true, Reason: "ok", EngineVersion: Version,
		NegotiatedCapabilities:          negotiated,
		UnavailableOptionalCapabilities: unavailable}
}

// EngineHello is the startup hello a host logs/surfaces verbatim: exact
// version plus implemented and not-implemented capability lists.
// Audio/clipboard appear only under NotImplemented.
type EngineHello struct {
	Engine         string   `json:"engine"`
	Version        string   `json:"version"`
	Capabilities   []string `json:"capabilities"`
	NotImplemented []string `json:"notImplemented"`
}

// ExactPinResult is the exact-pin verification outcome (v0.5.0).
type ExactPinResult struct {
	OK              bool   `json:"ok"`
	Reason          string `json:"reason"`
	EngineVersion   string `json:"engineVersion"`
	ExpectedVersion string `json:"expectedVersion"`
}

// VerifyExactPin proves the loaded engine is EXACTLY the pinned
// version (v0.5.0). The handshake proves "at least the minimum";
// hosts pin exact versions (docs/PIN-MANIFEST.md), so a
// newer-but-unpinned copy is just as wrong as a stale one and must
// refuse at startup. Fail-closed: a range ("^0.5.0"), a "v" prefix, a
// partial version, surrounding whitespace, or a non-canonical form
// ("00.5.0") is invalid_pin_request; a canonical version that is not
// this engine is pin_mismatch. Identical in TS/Rust/C, pinned by
// conformance exactPin cases.
func VerifyExactPin(expectedVersion string) ExactPinResult {
	major, minor, patch, ok := parseEngineVersion(expectedVersion)
	if !ok || expectedVersion != itoa3(major, minor, patch) {
		return ExactPinResult{OK: false, Reason: "invalid_pin_request",
			EngineVersion: Version, ExpectedVersion: expectedVersion}
	}
	if expectedVersion != Version {
		return ExactPinResult{OK: false, Reason: "pin_mismatch",
			EngineVersion: Version, ExpectedVersion: expectedVersion}
	}
	return ExactPinResult{OK: true, Reason: "ok",
		EngineVersion: Version, ExpectedVersion: expectedVersion}
}

func itoa3(major, minor, patch int) string {
	itoa := func(n int) string {
		if n == 0 {
			return "0"
		}
		digits := []byte{}
		for n > 0 {
			digits = append([]byte{byte('0' + n%10)}, digits...)
			n /= 10
		}
		return string(digits)
	}
	return itoa(major) + "." + itoa(minor) + "." + itoa(patch)
}

func Hello() EngineHello {
	return EngineHello{
		Engine:         "nova-engine",
		Version:        Version,
		Capabilities:   append([]string{}, EngineCapabilities...),
		NotImplemented: append([]string{}, EngineNotImplementedCapabilities...),
	}
}
