//! Cross-language conformance: asserts `conformance/vectors.json`
//! exactly. The same fixture is asserted by the TS, Go and C suites, so
//! an app re-pin proves parity across ports, not just compilation.
//! The crate is zero-dependency, so this test carries a minimal JSON
//! reader (test-only; not shipped in the library).

use nova_engine_native::handshake::{
    engine_hello, negotiate_handshake, verify_exact_pin, HandshakeRequest, ENGINE_CAPABILITIES,
    ENGINE_NOT_IMPLEMENTED_CAPABILITIES, MAX_REQUIRED_CAPABILITIES,
};
use nova_engine_native::media::{
    loss_fraction_from_stats, report_media_capabilities, scale_bgra, scaled_geometry,
    validate_audio_channel_request, validate_clipboard_sync_request, AudioChannelRequest,
    BitrateController, ClipboardSyncRequest, Geometry, MAX_CLIPBOARD_BYTES, MAX_FRAME_BYTES,
    MAX_FRAME_DIMENSION,
};
use nova_engine_native::security_engine::{
    audit_entry_hash, BytePatternScanner, LockoutGuard, LockoutOptions, AUDIT_GENESIS_HASH,
    MAX_SCAN_BYTES,
};
use nova_engine_native::NOVA_ENGINE_VERSION;

// ---- minimal JSON reader (objects, arrays, strings, numbers, bool, null) ----
#[derive(Debug, Clone, PartialEq)]
enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}
impl Json {
    fn get(&self, key: &str) -> &Json {
        match self {
            Json::Obj(pairs) => pairs
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v)
                .unwrap_or(&Json::Null),
            _ => &Json::Null,
        }
    }
    fn as_str(&self) -> &str {
        match self {
            Json::Str(s) => s,
            _ => "",
        }
    }
    fn as_i64(&self) -> i64 {
        match self {
            Json::Num(n) => *n as i64,
            _ => 0,
        }
    }
    fn as_f64(&self) -> f64 {
        match self {
            Json::Num(n) => *n,
            _ => f64::NAN,
        }
    }
    fn as_bool(&self) -> bool {
        matches!(self, Json::Bool(true))
    }
    fn as_arr(&self) -> &[Json] {
        match self {
            Json::Arr(a) => a,
            _ => &[],
        }
    }
    fn str_list(&self) -> Vec<String> {
        self.as_arr().iter().map(|j| j.as_str().to_string()).collect()
    }
}
struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl<'a> Parser<'a> {
    fn ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }
    fn value(&mut self) -> Json {
        self.ws();
        match self.bytes[self.pos] {
            b'{' => {
                self.pos += 1;
                let mut pairs = Vec::new();
                loop {
                    self.ws();
                    if self.bytes[self.pos] == b'}' {
                        self.pos += 1;
                        break;
                    }
                    let key = match self.value() {
                        Json::Str(s) => s,
                        _ => panic!("object key must be string"),
                    };
                    self.ws();
                    assert_eq!(self.bytes[self.pos], b':');
                    self.pos += 1;
                    let val = self.value();
                    pairs.push((key, val));
                    self.ws();
                    if self.bytes[self.pos] == b',' {
                        self.pos += 1;
                    }
                }
                Json::Obj(pairs)
            }
            b'[' => {
                self.pos += 1;
                let mut items = Vec::new();
                loop {
                    self.ws();
                    if self.bytes[self.pos] == b']' {
                        self.pos += 1;
                        break;
                    }
                    items.push(self.value());
                    self.ws();
                    if self.bytes[self.pos] == b',' {
                        self.pos += 1;
                    }
                }
                Json::Arr(items)
            }
            b'"' => {
                self.pos += 1;
                let mut s = String::new();
                loop {
                    let c = self.bytes[self.pos];
                    self.pos += 1;
                    match c {
                        b'"' => break,
                        b'\\' => {
                            let e = self.bytes[self.pos];
                            self.pos += 1;
                            s.push(match e {
                                b'n' => '\n',
                                b't' => '\t',
                                b'r' => '\r',
                                other => other as char,
                            });
                        }
                        _ => {
                            // Fixture strings are ASCII; copy UTF-8 byte-wise
                            // via lossy chunking is unnecessary here.
                            s.push(c as char);
                        }
                    }
                }
                Json::Str(s)
            }
            b't' => {
                self.pos += 4;
                Json::Bool(true)
            }
            b'f' => {
                self.pos += 5;
                Json::Bool(false)
            }
            b'n' => {
                self.pos += 4;
                Json::Null
            }
            _ => {
                let start = self.pos;
                while self.pos < self.bytes.len()
                    && matches!(self.bytes[self.pos], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
                {
                    self.pos += 1;
                }
                Json::Num(
                    std::str::from_utf8(&self.bytes[start..self.pos])
                        .unwrap()
                        .parse()
                        .unwrap(),
                )
            }
        }
    }
}
fn vectors() -> Json {
    let raw = include_str!("../../../conformance/vectors.json");
    Parser { bytes: raw.as_bytes(), pos: 0 }.value()
}

#[test]
fn conformance_version_and_capabilities() {
    let v = vectors();
    assert_eq!(NOVA_ENGINE_VERSION, v.get("engineVersion").as_str());
    assert_eq!(
        ENGINE_CAPABILITIES.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        v.get("capabilities").str_list()
    );
    assert_eq!(
        ENGINE_NOT_IMPLEMENTED_CAPABILITIES.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        v.get("notImplementedCapabilities").str_list()
    );
    let hello = engine_hello();
    assert_eq!(hello.version, v.get("engineVersion").as_str());
    assert!(hello.not_implemented.contains(&"media.audio"));
    assert!(hello.not_implemented.contains(&"media.clipboard"));
    assert!(!hello.capabilities.contains(&"media.audio"));
}

#[test]
fn conformance_handshake() {
    let v = vectors();
    for c in v.get("handshake").as_arr() {
        let min = match c.get("minVersion") {
            Json::Null => None,
            other => Some(other.as_str().to_string()),
        };
        let r = negotiate_handshake(&HandshakeRequest {
            min_version: min,
            required_capabilities: c.get("required").str_list(),
            optional_capabilities: c.get("optional").str_list(),
        });
        assert_eq!(r.ok, c.get("ok").as_bool(), "{c:?}");
        assert_eq!(r.reason, c.get("reason").as_str(), "{c:?}");
        assert_eq!(r.engine_version, v.get("engineVersion").as_str());
        assert_eq!(
            r.negotiated_capabilities.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            c.get("negotiated").str_list(),
            "{c:?}"
        );
        let flat: Vec<String> = r
            .unavailable_optional_capabilities
            .iter()
            .flat_map(|u| [u.capability.clone(), u.reason.to_string()])
            .collect();
        assert_eq!(flat, c.get("unavailableOptional").str_list(), "{c:?}");
        if let Json::Str(off) = c.get("offending") {
            assert_eq!(r.offending_capability.as_deref(), Some(off.as_str()));
        }
    }
    let too_many = negotiate_handshake(&HandshakeRequest {
        min_version: None,
        required_capabilities: vec!["core.pipeline".to_string(); MAX_REQUIRED_CAPABILITIES + 1],
        optional_capabilities: Vec::new(),
    });
    assert!(!too_many.ok);
    assert_eq!(too_many.reason, "too_many_required_capabilities");
}

#[test]
fn conformance_media_vectors() {
    let v = vectors();
    for g in v.get("geometry").as_arr() {
        assert_eq!(
            scaled_geometry(
                g.get("w").as_i64() as u32,
                g.get("h").as_i64() as u32,
                g.get("maxWidth").as_i64() as u32
            ),
            Geometry {
                width: g.get("outW").as_i64() as u32,
                height: g.get("outH").as_i64() as u32
            },
            "{g:?}"
        );
    }
    let src: Vec<u8> = v
        .get("scaleBgra2x2To1x1")
        .get("src")
        .as_arr()
        .iter()
        .map(|n| n.as_i64() as u8)
        .collect();
    let expected: Vec<u8> = v
        .get("scaleBgra2x2To1x1")
        .get("expected")
        .as_arr()
        .iter()
        .map(|n| n.as_i64() as u8)
        .collect();
    assert_eq!(
        scale_bgra(&src, 2, 2, Geometry { width: 1, height: 1 }).unwrap(),
        expected
    );
    for a in v.get("aimd").as_arr() {
        let mut c = BitrateController::new(
            a.get("targetKbps").as_i64(),
            a.get("minKbps").as_i64(),
            a.get("maxKbps").as_i64(),
        );
        assert_eq!(
            c.on_loss_fraction(a.get("loss").as_f64(), 1000),
            a.get("expectedKbps").as_i64(),
            "{a:?}"
        );
    }
    for l in v.get("lossFraction").as_arr() {
        let got = loss_fraction_from_stats(
            l.get("prevReceived").as_i64(),
            l.get("prevLost").as_i64(),
            l.get("curReceived").as_i64(),
            l.get("curLost").as_i64(),
        );
        match l.get("expected") {
            Json::Null => assert_eq!(got, None, "{l:?}"),
            other => assert_eq!(got, Some(other.as_f64()), "{l:?}"),
        }
    }
}

#[test]
fn conformance_security_vectors() {
    let v = vectors();
    let lock = v.get("lockout");
    let mut g = LockoutGuard::new(LockoutOptions {
        max_failures: lock.get("maxFailures").as_i64(),
        base_lock_ms: lock.get("baseLockMs").as_i64(),
        max_lock_ms: lock.get("maxLockMs").as_i64(),
        failure_window_ms: lock.get("failureWindowMs").as_i64(),
        max_keys: 100_000,
    });
    for s in lock.get("steps").as_arr() {
        let st = g.record_failure("device-01", s.get("nowMs").as_i64());
        assert_eq!(st.locked, s.get("locked").as_bool(), "{s:?}");
        assert_eq!(st.retry_after_ms, s.get("retryAfterMs").as_i64(), "{s:?}");
        assert_eq!(st.failures, s.get("failures").as_i64(), "{s:?}");
    }
    let audit = v.get("auditChain");
    assert_eq!(AUDIT_GENESIS_HASH, audit.get("prevHash").as_str());
    assert_eq!(
        audit_entry_hash(
            audit.get("seq").as_i64(),
            audit.get("tsMs").as_i64(),
            audit.get("actor").as_str(),
            audit.get("action").as_str(),
            audit.get("details").as_str(),
            audit.get("prevHash").as_str(),
        ),
        audit.get("expectedHash").as_str()
    );
    let bounds = v.get("scannerBounds");
    assert_eq!(MAX_SCAN_BYTES as i64, bounds.get("maxScanBytes").as_i64());
    assert_eq!(MAX_FRAME_DIMENSION as i64, bounds.get("maxFrameDimension").as_i64());
    assert_eq!(MAX_FRAME_BYTES as i64, bounds.get("maxFrameBytes").as_i64());
    assert_eq!(MAX_CLIPBOARD_BYTES as i64, bounds.get("maxClipboardBytes").as_i64());
    let mut scanner = BytePatternScanner::new(0, 0);
    assert!(scanner.add("evil", bounds.get("pattern").as_str().as_bytes()));
    let hits = scanner
        .scan_checked(bounds.get("patternHaystack").as_str().as_bytes())
        .unwrap();
    assert_eq!(hits.len(), 1);
}

#[test]
fn conformance_media_seams_honest() {
    let v = vectors();
    let seams = v.get("mediaSeams");
    let a = seams.get("audioValid");
    let audio = AudioChannelRequest {
        session_id: a.get("sessionId").as_str().to_string(),
        consent: a.get("consent").as_bool(),
        direction: a.get("direction").as_str().to_string(),
        codec: a.get("codec").as_str().to_string(),
        sample_rate_hz: a.get("sampleRateHz").as_i64() as u32,
        channels: a.get("channels").as_i64() as u32,
        max_bitrate_kbps: a.get("maxBitrateKbps").as_i64() as u32,
    };
    assert!(validate_audio_channel_request(&audio));
    let no_consent = AudioChannelRequest { consent: false, ..audio.clone() };
    assert_eq!(
        validate_audio_channel_request(&no_consent),
        seams.get("audioNoConsentValid").as_bool()
    );
    let c = seams.get("clipboardValid");
    let clip = ClipboardSyncRequest {
        session_id: c.get("sessionId").as_str().to_string(),
        consent: c.get("consent").as_bool(),
        direction: c.get("direction").as_str().to_string(),
        format: c.get("format").as_str().to_string(),
        max_bytes: c.get("maxBytes").as_i64() as u32,
    };
    assert!(validate_clipboard_sync_request(&clip));
    let oversize = ClipboardSyncRequest {
        max_bytes: MAX_CLIPBOARD_BYTES + 1,
        ..clip.clone()
    };
    assert_eq!(
        validate_clipboard_sync_request(&oversize),
        seams.get("clipboardOversizeValid").as_bool()
    );
    let caps = report_media_capabilities();
    assert!(!caps.audio);
    assert_eq!(caps.audio_reason, Some(seams.get("audioReason").as_str()));
    assert!(!caps.clipboard);
    assert_eq!(caps.clipboard_reason, Some(seams.get("clipboardReason").as_str()));
    assert_eq!(caps.hardware_encode, seams.get("hardwareEncode").as_bool());
}

#[test]
fn conformance_exact_pin() {
    let v = vectors();
    let cases = v.get("exactPin").as_arr();
    assert!(cases.len() >= 10, "exactPin cases = {}", cases.len());
    for c in cases {
        let expected = match c.get("expected") {
            Json::Null => "",
            other => other.as_str(),
        };
        let r = verify_exact_pin(expected);
        assert_eq!(r.ok, c.get("ok").as_bool(), "{c:?}");
        assert_eq!(r.reason, c.get("reason").as_str(), "{c:?}");
        assert_eq!(r.engine_version, v.get("engineVersion").as_str());
        assert_eq!(r.expected_version, expected);
    }
}
