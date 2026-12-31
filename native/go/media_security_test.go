package nova

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"
	"time"
)

func TestMediaGeometryAndScale(t *testing.T) {
	if got := ScaledGeometry(3840, 2160, 1920); got != (Geometry{1920, 1080}) {
		t.Fatalf("4K scaled = %+v", got)
	}
	if got := ScaledGeometry(1365, 767, 1920); got != (Geometry{1364, 766}) {
		t.Fatalf("odd geometry evened = %+v", got)
	}
	src := []byte{0, 10, 20, 255, 40, 50, 60, 255, 80, 90, 100, 255, 120, 130, 140, 255}
	out, err := ScaleBGRA(src, 2, 2, Geometry{1, 1})
	if err != nil || string(out) != string([]byte{60, 70, 80, 255}) {
		t.Fatalf("scaled = %v err=%v", out, err)
	}
	if _, err := ScaleBGRA(src, 4, 4, Geometry{2, 2}); err == nil {
		t.Fatal("bad source size must error")
	}
}

func TestMediaAIMDAndCapabilities(t *testing.T) {
	c := NewBitrateController(2500, 300, 8000)
	now := time.Now()
	if got := c.OnLossFraction(0.20, now); got != 1750 {
		t.Fatalf("heavy loss cut = %d", got)
	}
	if got := c.OnLossFraction(0.20, now.Add(time.Second)); got != 1750 {
		t.Fatalf("cooldown violated: %d", got)
	}
	if got := c.OnLossFraction(0, now.Add(10*time.Second)); got != 1925 {
		t.Fatalf("clean probe = %d", got)
	}
	caps := ReportMediaCapabilities(nil)
	if caps.Audio || caps.Clipboard || caps.HardwareEncode || caps.AudioReason == "" {
		t.Fatalf("unimplemented features claimed: %+v", caps)
	}
	if loss, ok := LossFractionFromStats(RtpStatsSample{100, 0}, RtpStatsSample{190, 10}); !ok || loss != 0.1 {
		t.Fatalf("loss = %v %v", loss, ok)
	}
	if _, ok := LossFractionFromStats(RtpStatsSample{100, 0}, RtpStatsSample{50, 0}); ok {
		t.Fatal("counter reset must not produce a loss fraction")
	}
	p := NewFramePacer(10)
	if !p.ShouldAccept(now) || p.ShouldAccept(now.Add(50*time.Millisecond)) || !p.ShouldAccept(now.Add(100*time.Millisecond)) {
		t.Fatal("pacer pacing wrong")
	}
	slot := &LatestFrameSlot[string]{}
	slot.Put("a")
	slot.Put("b")
	if v, ok := slot.Take(); !ok || v != "b" || slot.Overwritten != 1 {
		t.Fatalf("slot = %q %v overwritten=%d", v, ok, slot.Overwritten)
	}
	if !IsTurnCredentialUsable(&TurnCredential{Username: "u", Credential: "c", ExpiresAtMs: 2000, URLs: []string{"turn:r:3478"}}, 1000) {
		t.Fatal("valid TURN credential rejected")
	}
	if IsTurnCredentialUsable(&TurnCredential{Username: "u", Credential: "c", ExpiresAtMs: 1000, URLs: []string{"turn:r:3478"}}, 1000) {
		t.Fatal("expired TURN credential accepted")
	}
}

func TestLockoutGuard(t *testing.T) {
	g := NewLockoutGuard(LockoutOptions{MaxFailures: 3, BaseLockMs: 1000, MaxLockMs: 10000, FailureWindowMs: 5000})
	g.RecordFailure("a", 0)
	g.RecordFailure("a", 100)
	if st := g.RecordFailure("a", 200); !st.Locked || st.RetryAfterMs != 1000 {
		t.Fatalf("third failure = %+v", st)
	}
	if st := g.RecordFailure("a", 1300); !st.Locked || st.RetryAfterMs != 2000 {
		t.Fatalf("probation relock doubles: %+v", st)
	}
	g.RecordSuccess("a")
	if st := g.Check("a", 1400); st.Failures != 0 || st.Locked {
		t.Fatalf("success must clear: %+v", st)
	}
	// Bounded fail-closed.
	g2 := NewLockoutGuard(LockoutOptions{MaxFailures: 5, MaxKeys: 2, FailureWindowMs: 60000})
	g2.RecordFailure("victim", 0)
	g2.RecordFailure("other", 0)
	if st := g2.RecordFailure("newkey", 100); !st.Locked {
		t.Fatal("full table must fail closed for new key")
	}
	if st := g2.Check("victim", 100); st.Failures != 1 {
		t.Fatalf("victim failures evicted: %+v", st)
	}
}

func TestAuditChainAndTokens(t *testing.T) {
	chain := NewAuditHashChain(3)
	chain.Append("op", "login", "password=hunter2 ok", 1000)
	chain.Append("op", "enroll", "device 1", 2000)
	chain.Append("op", "remote.start", "session s1", 3000)
	chain.Append("op", "remote.end", "session s1", 4000)
	if !chain.Verify() || len(chain.Entries()) != 3 {
		t.Fatal("trimmed chain must verify from anchor")
	}
	tampered := chain.Entries()
	tampered[1].Details = "forged"
	if VerifyAuditChain(tampered, chain.Anchor()) {
		t.Fatal("tampered chain verified")
	}
	auth := &TokenClaims{Kind: TokenAuth, Purpose: "login", IssuedAtMs: 0, ExpiresAtMs: 60000}
	if ok, _ := ValidateTokenClaims(auth, TokenAuth, "login", 1000); !ok {
		t.Fatal("valid auth token rejected")
	}
	if ok, _ := ValidateTokenClaims(auth, TokenSession, "login", 1000); ok {
		t.Fatal("auth token accepted as session token")
	}
	tok, err := GenerateOpaqueToken(32)
	if err != nil || !VerifyOpaqueToken(tok, HashOpaqueToken(tok)) || VerifyOpaqueToken(tok+"x", HashOpaqueToken(tok)) {
		t.Fatal("opaque token verify wrong")
	}
}

type boomScanner struct{}

func (boomScanner) Name() string                   { return "boom" }
func (boomScanner) Scan([]byte) ([]ScanHit, error) { return nil, errors.New("down") }

func TestIocAndScanners(t *testing.T) {
	if got := NormalizeIndicator(IndicatorDomain, "Evil[.]Example.COM."); got != "evil.example.com" {
		t.Fatalf("normalize = %q", got)
	}
	if NormalizeIndicator(IndicatorIP, "010.0.0.1") != "" {
		t.Fatal("leading-zero IP accepted")
	}
	ioc := NewIocMatcher(0)
	ioc.Add(IndicatorDomain, "evil.example", "feed-a")
	if ind, ok := ioc.Match(IndicatorDomain, "cdn.evil.example"); !ok || ind.Value != "evil.example" {
		t.Fatalf("subdomain match = %+v %v", ind, ok)
	}
	if _, ok := ioc.Match(IndicatorURL, "https://cdn.evil.example/payload"); !ok {
		t.Fatal("URL host match missed")
	}
	data := []byte("hello EVIL-PATTERN world")
	sum := sha256.Sum256(data)
	hs := NewHashSignatureScanner(0)
	hs.Add(hex.EncodeToString(sum[:]), "sig-1")
	ps := NewBytePatternScanner(0, 0)
	ps.Add("pat-1", []byte("EVIL-PATTERN"))
	hits, errored, clean := ScanWithScanners([]SignatureScanner{hs, ps}, data)
	if len(hits) != 2 || len(errored) != 0 || clean {
		t.Fatalf("scan = %v %v %v", hits, errored, clean)
	}
	if _, errored, clean := ScanWithScanners([]SignatureScanner{boomScanner{}}, []byte("fine")); len(errored) != 1 || clean {
		t.Fatal("errored scanner must never be clean")
	}
	wm := CreateWatermark("secret", "licensee-1")
	if !VerifyWatermark("secret", "licensee-1", wm) || VerifyWatermark("secret", "licensee-2", wm) {
		t.Fatal("watermark verify wrong")
	}
	if Version != "0.3.11" {
		t.Fatalf("version = %s", Version)
	}
}

func TestV031FrameBoundsAndSeamValidation(t *testing.T) {
	if got := ScaledGeometry(20000, 100, 1920); got != (Geometry{}) {
		t.Fatalf("oversize geometry = %+v", got)
	}
	src := make([]byte, 16)
	if _, err := ScaleBGRA(src, 2, 2, Geometry{20000, 2}); err == nil {
		t.Fatal("oversize destination must error")
	}
	audio := AudioChannelRequest{SessionID: "s1", Consent: true, Direction: "host_to_client",
		Codec: "opus", SampleRateHz: 48000, Channels: 2, MaxBitrateKbps: 128}
	if !ValidateAudioChannelRequest(audio) {
		t.Fatal("valid audio request rejected")
	}
	audio.Consent = false
	if ValidateAudioChannelRequest(audio) {
		t.Fatal("audio without consent accepted")
	}
	clip := ClipboardSyncRequest{SessionID: "s1", Consent: true, Direction: "bidirectional",
		Format: "text/plain", MaxBytes: MaxClipboardBytes}
	if !ValidateClipboardSyncRequest(clip) {
		t.Fatal("valid clipboard request rejected")
	}
	clip.MaxBytes = MaxClipboardBytes + 1
	if ValidateClipboardSyncRequest(clip) {
		t.Fatal("oversize clipboard accepted")
	}
	if ReportMediaCapabilities(nil).Audio {
		t.Fatal("audio claimed implemented")
	}
}

func TestV031ScannerHardening(t *testing.T) {
	data := []byte("hello EVIL-PATTERN world")
	sum := sha256.Sum256(data)
	hs := NewHashSignatureScanner(1)
	if !hs.Add(hex.EncodeToString(sum[:]), "sig-1") || !hs.Add(hex.EncodeToString(sum[:]), "sig-1") {
		t.Fatal("idempotent duplicate refused")
	}
	if hs.Add(hex.EncodeToString(sum[:]), "sig-2") {
		t.Fatal("conflicting re-attribution accepted")
	}
	other := sha256.Sum256([]byte("x"))
	if hs.Add(hex.EncodeToString(other[:]), "  ") {
		t.Fatal("blank id accepted")
	}
	ps := NewBytePatternScanner(0, 0)
	pat := []byte("EVIL-PATTERN")
	if !ps.Add("pat-1", pat) {
		t.Fatal("pattern add refused")
	}
	for i := range pat {
		pat[i] = 'X'
	}
	if hits, err := ps.Scan(data); err != nil || len(hits) != 1 {
		t.Fatalf("caller mutation changed signature: %v %v", hits, err)
	}
	if ps.Add("pat-1", []byte("OTHER")) || ps.Add("pat-2", []byte("EVIL-PATTERN")) || ps.Add("", []byte("X")) {
		t.Fatal("conflicting/blank pattern accepted")
	}
	ps.MaxScanBytes = 4
	if _, err := ps.Scan(data); err == nil {
		t.Fatal("oversize scan must error")
	}
	if _, errored, clean := ScanWithScannersBounded([]SignatureScanner{hs, ps}, data, 4); len(errored) != 2 || clean {
		t.Fatal("oversize aggregate must error every scanner, never clean")
	}
}

func TestClipboardSyncCore(t *testing.T) {
	req := ClipboardSyncRequest{SessionID: "s1", Consent: true, Direction: "bidirectional", Format: "text/plain", MaxBytes: 16}
	host, reason := NewClipboardSync(req, "host")
	if reason != "" {
		t.Fatalf("host sync: %s", reason)
	}
	client, _ := NewClipboardSync(req, "client")
	msg, reason := host.OfferLocal("hello")
	if reason != "" || msg.Seq != 1 || msg.Hash != ClipboardTextHash("hello") {
		t.Fatalf("offer: %+v %s", msg, reason)
	}
	text, reason := client.AcceptRemote(msg)
	if reason != "" || text != "hello" {
		t.Fatalf("accept: %q %s", text, reason)
	}
	if _, reason := host.OfferLocal("hello"); reason != "clipboard_unchanged" {
		t.Fatalf("unchanged: %s", reason)
	}
	if _, reason := client.AcceptRemote(msg); reason != "clipboard_stale" {
		t.Fatalf("stale: %s", reason)
	}
	echo := msg
	echo.Seq = 2
	echo.Origin = "client"
	if _, reason := host.AcceptRemote(echo); reason != "clipboard_echo" {
		t.Fatalf("echo: %s", reason)
	}
	if _, reason := host.OfferLocal("xxxxxxxxxxxxxxxxx"); reason != "clipboard_too_large" {
		t.Fatalf("too large: %s", reason)
	}
	if _, reason := NewClipboardSync(ClipboardSyncRequest{SessionID: "s1", Direction: "bidirectional", Format: "text/plain", MaxBytes: 16}, "host"); reason == "" {
		t.Fatal("no consent must refuse")
	}
	if ReportMediaCapabilities(SoftwareX264Backend{}).Clipboard {
		t.Fatal("clipboard capability must stay false until host adapter proven")
	}
}

func TestAudioPacketizerAndJitter(t *testing.T) {
	if ExpectedPCMBytes(48000, 1, 20) != 1920 || ExpectedPCMBytes(48000, 1, 15) != 0 {
		t.Fatal("expected PCM bytes wrong")
	}
	req := AudioChannelRequest{SessionID: "s1", Consent: true, Direction: "host_to_client", Codec: "opus", SampleRateHz: 48000, Channels: 1, MaxBitrateKbps: 64}
	packetizer, reason := NewAudioPacketizer(req)
	if reason != "" {
		t.Fatalf("packetizer: %s", reason)
	}
	silence, reason := packetizer.Push(make([]byte, 1920), 20, 1000)
	if reason != "" || !silence.Silence || silence.Encoded || silence.Seq != 1 {
		t.Fatalf("silence packet: %+v %s", silence, reason)
	}
	loud := make([]byte, 1920)
	for i := 0; i+1 < len(loud); i += 2 {
		loud[i+1] = 0x40
	}
	tone, _ := packetizer.Push(loud, 20, 1020)
	if tone.Silence || tone.Peak < 0.49 || tone.Peak > 0.51 {
		t.Fatalf("tone packet: %+v", tone)
	}
	if _, reason := packetizer.Push(make([]byte, 100), 20, 1040); reason != "invalid_audio_frame" {
		t.Fatalf("bad frame: %s", reason)
	}
	jb := NewAudioJitterBuffer(3)
	if reason := jb.Push(AudioPacket{Seq: 2}); reason != "" {
		t.Fatalf("jb push: %s", reason)
	}
	if packet, ok := jb.Pop(); !ok || packet.Seq != 2 {
		t.Fatalf("jb pop: %+v %v", packet, ok)
	}
	if reason := jb.Push(AudioPacket{Seq: 2}); reason != "audio_packet_late" {
		t.Fatalf("jb late: %s", reason)
	}
	_ = jb.Push(AudioPacket{Seq: 4})
	if reason := jb.Push(AudioPacket{Seq: 4}); reason != "audio_packet_duplicate" {
		t.Fatalf("jb duplicate: %s", reason)
	}
	if _, ok := jb.Pop(); ok {
		t.Fatal("gap at 3 must hold pop")
	}
	if jb.SkipGap() != 1 {
		t.Fatal("skip gap must report 1")
	}
	if packet, ok := jb.Pop(); !ok || packet.Seq != 4 {
		t.Fatalf("jb pop after skip: %+v %v", packet, ok)
	}
	if ReportMediaCapabilities(SoftwareX264Backend{}).Audio {
		t.Fatal("audio capability must stay false until capture/encode proven")
	}
}
