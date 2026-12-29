package nova

// Nova Media Engine — Go port (Gustavo 2026-12-29: Nova Engine is also a
// media engine; built from scratch reusing Nexus Workspace media blocks,
// NexusRMM remote consumes it first). Extracted from the in-tree module
// first built in NexusRMM (agent/internal/mediaengine, phase 58); semantics
// mirror src/media.ts and the Rust/C ports.
//
// Architecture (ours): capture (platform, host) -> frame pipeline (this
// file: BGRA scaling to even dimensions, pacing, stale-frame dropping) ->
// encoder backend (interface seam) -> transport (host: Pion WebRTC peer,
// own TURN relay + ephemeral credentials, opaque signaling relay,
// data-channel control, measured RTCStats — the proven Nexus Workspace
// blocks; Workspace itself is not integrated or reworked) -> input
// injection (platform, host, consent-gated).
//
// Honest codec boundary: H.264 is NOT hand-rolled. Current backend is
// libx264 via bundled ffmpeg — third-party codec, named as such;
// HardwareEncode false until a native OS encoder is proven on a real
// machine. Audio/clipboard not implemented: reported unavailable with
// reasons, never silent no-ops. Proprietary; see ../../LICENSE.

import (
	"fmt"
	"math"
	"strings"
	"sync"
	"time"
)

// Hard frame bounds (v0.3.1), same constants as TS/Rust/C: no real display
// exceeds these; they stop malformed geometry forcing giant allocations.
const (
	MaxFrameDimension = 16384
	MaxFrameBytes     = 256 * 1024 * 1024
	MaxClipboardBytes = 262144
)

// Geometry is a frame size in pixels.
type Geometry struct {
	Width  int
	Height int
}

// ScaledGeometry fits (w,h) within maxWidth, preserving aspect, even
// dimensions (yuv420p requirement), never upscaling.
func ScaledGeometry(w, h, maxWidth int) Geometry {
	if w <= 0 || h <= 0 || w > MaxFrameDimension || h > MaxFrameDimension {
		return Geometry{}
	}
	if maxWidth <= 0 {
		maxWidth = 1920
	}
	if maxWidth > MaxFrameDimension {
		maxWidth = MaxFrameDimension
	}
	outW, outH := w, h
	if w > maxWidth {
		outW = maxWidth
		outH = h * maxWidth / w
	}
	outW &^= 1
	outH &^= 1
	if outW < 2 {
		outW = 2
	}
	if outH < 2 {
		outH = 2
	}
	return Geometry{Width: outW, Height: outH}
}

// ScaleBGRA box-downscales a packed BGRA frame to dst geometry.
// Same-size input is returned as-is (no copy).
func ScaleBGRA(src []byte, srcW, srcH int, dst Geometry) ([]byte, error) {
	if srcW <= 0 || srcH <= 0 || srcW > MaxFrameDimension || srcH > MaxFrameDimension ||
		int64(len(src)) != int64(srcW)*int64(srcH)*4 || len(src) > MaxFrameBytes {
		return nil, fmt.Errorf("mediaengine: bad source frame %dx%d/%d bytes", srcW, srcH, len(src))
	}
	if dst.Width <= 0 || dst.Height <= 0 || dst.Width > MaxFrameDimension || dst.Height > MaxFrameDimension ||
		int64(dst.Width)*int64(dst.Height)*4 > MaxFrameBytes {
		return nil, fmt.Errorf("mediaengine: bad destination geometry %+v", dst)
	}
	if dst.Width == srcW && dst.Height == srcH {
		return src, nil
	}
	out := make([]byte, dst.Width*dst.Height*4)
	for y := 0; y < dst.Height; y++ {
		y0 := y * srcH / dst.Height
		y1 := (y + 1) * srcH / dst.Height
		if y1 <= y0 {
			y1 = y0 + 1
		}
		for x := 0; x < dst.Width; x++ {
			x0 := x * srcW / dst.Width
			x1 := (x + 1) * srcW / dst.Width
			if x1 <= x0 {
				x1 = x0 + 1
			}
			var b, g, r, a, n int
			for sy := y0; sy < y1; sy++ {
				row := sy * srcW * 4
				for sx := x0; sx < x1; sx++ {
					i := row + sx*4
					b += int(src[i])
					g += int(src[i+1])
					r += int(src[i+2])
					a += int(src[i+3])
					n++
				}
			}
			o := (y*dst.Width + x) * 4
			out[o] = byte(b / n)
			out[o+1] = byte(g / n)
			out[o+2] = byte(r / n)
			out[o+3] = byte(a / n)
		}
	}
	return out, nil
}

// BitrateController is the AIMD adaptive-bitrate policy driven by RTCP
// receiver-report loss fraction. Bounded [MinKbps, MaxKbps], cooldown
// damped. Host restarts the encoder at the new target on MaterialChange.
type BitrateController struct {
	mu         sync.Mutex
	TargetKbps int
	MinKbps    int
	MaxKbps    int
	lastChange time.Time
	Cooldown   time.Duration
}

func NewBitrateController(startKbps, minKbps, maxKbps int) *BitrateController {
	if minKbps <= 0 {
		minKbps = 300
	}
	if maxKbps < minKbps {
		maxKbps = 8000
	}
	if startKbps < minKbps {
		startKbps = minKbps
	}
	if startKbps > maxKbps {
		startKbps = maxKbps
	}
	return &BitrateController{TargetKbps: startKbps, MinKbps: minKbps, MaxKbps: maxKbps, Cooldown: 5 * time.Second}
}

// OnLossFraction feeds one RTCP loss observation (0..1). Loss >10% cuts
// 30%, >2% cuts 15%, clean intervals probe +10%. Invalid loss ignored.
func (c *BitrateController) OnLossFraction(loss float64, now time.Time) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if math.IsNaN(loss) || loss < 0 {
		return c.TargetKbps
	}
	if now.Sub(c.lastChange) < c.Cooldown && !c.lastChange.IsZero() {
		return c.TargetKbps
	}
	old := c.TargetKbps
	switch {
	case loss > 0.10:
		c.TargetKbps = c.TargetKbps * 70 / 100
	case loss > 0.02:
		c.TargetKbps = c.TargetKbps * 85 / 100
	case loss <= 0.001:
		c.TargetKbps = c.TargetKbps * 110 / 100
	default:
		return c.TargetKbps
	}
	if c.TargetKbps < c.MinKbps {
		c.TargetKbps = c.MinKbps
	}
	if c.TargetKbps > c.MaxKbps {
		c.TargetKbps = c.MaxKbps
	}
	if c.TargetKbps != old {
		c.lastChange = now
	}
	return c.TargetKbps
}

func (c *BitrateController) Target() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.TargetKbps
}

// MaterialChange reports whether moving from currentKbps to target is
// worth an encoder restart (>20% delta).
func (c *BitrateController) MaterialChange(currentKbps int) bool {
	t := c.Target()
	if currentKbps <= 0 {
		return true
	}
	delta := t - currentKbps
	if delta < 0 {
		delta = -delta
	}
	return delta*100/currentKbps > 20
}

// RtpStatsSample is a cumulative RTCStats/RTCP counter pair.
type RtpStatsSample struct {
	PacketsReceived int64
	PacketsLost     int64
}

// LossFractionFromStats computes interval loss from cumulative counters.
// ok=false when the interval is empty or counters went backwards (reset) —
// adaptation runs on measured stats, never invented numbers.
func LossFractionFromStats(prev, cur RtpStatsSample) (float64, bool) {
	dRecv := cur.PacketsReceived - prev.PacketsReceived
	dLost := cur.PacketsLost - prev.PacketsLost
	if dRecv < 0 || dLost < 0 || dRecv+dLost <= 0 {
		return 0, false
	}
	return float64(dLost) / float64(dRecv+dLost), true
}

// FramePacer accepts at most maxFps frames; faster frames are dropped
// (counted), never queued — newest frame wins for remote desktop.
type FramePacer struct {
	mu             sync.Mutex
	MinInterval    time.Duration
	lastAccepted   time.Time
	hasLast        bool
	AcceptedFrames int64
	DroppedFrames  int64
}

func NewFramePacer(maxFps float64) *FramePacer {
	if math.IsNaN(maxFps) || maxFps <= 0 {
		maxFps = 15
	}
	if maxFps > 240 {
		maxFps = 240
	}
	return &FramePacer{MinInterval: time.Duration(float64(time.Second) / maxFps)}
}

func (p *FramePacer) ShouldAccept(now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.hasLast || now.Sub(p.lastAccepted) >= p.MinInterval {
		p.lastAccepted = now
		p.hasLast = true
		p.AcceptedFrames++
		return true
	}
	p.DroppedFrames++
	return false
}

// LatestFrameSlot has capacity exactly 1: a newer frame overwrites (and
// counts) an unconsumed stale one instead of queueing it.
type LatestFrameSlot[T any] struct {
	mu          sync.Mutex
	frame       T
	has         bool
	Overwritten int64
}

func (s *LatestFrameSlot[T]) Put(frame T) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.has {
		s.Overwritten++
	}
	s.frame = frame
	s.has = true
}

func (s *LatestFrameSlot[T]) Take() (T, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.has {
		var zero T
		return zero, false
	}
	f := s.frame
	var zero T
	s.frame = zero
	s.has = false
	return f, true
}

// EncoderBackend is the codec seam. Name must identify the real codec
// honestly; Hardware only when proven on this machine.
type EncoderBackend interface {
	Name() string
	Hardware() bool
}

// SoftwareX264Backend is the current backend: libx264 through the bundled
// ffmpeg binary. Third-party codec; engine is ours.
type SoftwareX264Backend struct{}

func (SoftwareX264Backend) Name() string   { return "libx264 (bundled ffmpeg, software)" }
func (SoftwareX264Backend) Hardware() bool { return false }

// MediaCapabilities is the honest feature report for console/hello.
type MediaCapabilities struct {
	Video           bool   `json:"video"`
	Audio           bool   `json:"audio"`
	AudioReason     string `json:"audioReason,omitempty"`
	Clipboard       bool   `json:"clipboard"`
	ClipboardReason string `json:"clipboardReason,omitempty"`
	Encoder         string `json:"encoder"`
	HardwareEncode  bool   `json:"hardwareEncode"`
	AdaptiveBitrate bool   `json:"adaptiveBitrate"`
}

func ReportMediaCapabilities(backend EncoderBackend) MediaCapabilities {
	if backend == nil {
		backend = SoftwareX264Backend{}
	}
	return MediaCapabilities{
		Video: true, Audio: false, AudioReason: "audio_not_implemented",
		Clipboard: false, ClipboardReason: "clipboard_not_implemented",
		Encoder: backend.Name(), HardwareEncode: backend.Hardware(), AdaptiveBitrate: true,
	}
}

// TurnCredential is an ephemeral, session-scoped TURN credential (own TURN
// relay, Workspace pattern): issued after consent, revoked by the host on
// every terminal transition. Engine validates shape/expiry only.
type TurnCredential struct {
	Username    string
	Credential  string
	ExpiresAtMs int64
	URLs        []string
}

func IsTurnCredentialUsable(c *TurnCredential, nowMs int64) bool {
	if c == nil || c.Username == "" || c.Credential == "" || len(c.URLs) == 0 || c.ExpiresAtMs <= nowMs {
		return false
	}
	for _, u := range c.URLs {
		if !strings.HasPrefix(u, "turn:") && !strings.HasPrefix(u, "turns:") &&
			!strings.HasPrefix(u, "stun:") && !strings.HasPrefix(u, "stuns:") {
			return false
		}
	}
	return true
}

// SignalingMessage is an opaque signaling-relay message; the relay
// forwards it and never interprets SDP/ICE beyond this shape.
type SignalingMessage struct {
	Type      string
	SessionID string
	Payload   string
}

func ValidateSignalingMessage(m SignalingMessage, maxPayloadBytes int) bool {
	if maxPayloadBytes <= 0 {
		maxPayloadBytes = 65536
	}
	switch m.Type {
	case "offer", "answer", "ice", "bye", "control":
	default:
		return false
	}
	return m.SessionID != "" && len(m.SessionID) <= 128 && len(m.Payload) <= maxPayloadBytes
}

// AudioChannelRequest / ClipboardSyncRequest are the typed seam shapes
// (v0.3.1): hosts validate + consent-gate now so the wire shape is fixed
// before native audio/clipboard lands. Validation is real; the channels
// are still NOT implemented (ReportMediaCapabilities stays false with
// reasons) and no function here reports audio/clipboard success.
type AudioChannelRequest struct {
	SessionID      string
	Consent        bool   // must be explicitly true; never assumed
	Direction      string // "host_to_client" | "client_to_host"
	Codec          string // "opus" only
	SampleRateHz   int    // 8000|16000|24000|44100|48000
	Channels       int    // 1|2
	MaxBitrateKbps int    // 16..256
}

func ValidateAudioChannelRequest(r AudioChannelRequest) bool {
	if r.SessionID == "" || len(r.SessionID) > 128 || !r.Consent {
		return false
	}
	if r.Direction != "host_to_client" && r.Direction != "client_to_host" {
		return false
	}
	if r.Codec != "opus" || (r.Channels != 1 && r.Channels != 2) {
		return false
	}
	switch r.SampleRateHz {
	case 8000, 16000, 24000, 44100, 48000:
	default:
		return false
	}
	return r.MaxBitrateKbps >= 16 && r.MaxBitrateKbps <= 256
}

type ClipboardSyncRequest struct {
	SessionID string
	Consent   bool   // must be explicitly true
	Direction string // "host_to_client" | "client_to_host" | "bidirectional"
	Format    string // "text/plain" only; files are a separate host feature
	MaxBytes  int    // 1..MaxClipboardBytes
}

func ValidateClipboardSyncRequest(r ClipboardSyncRequest) bool {
	if r.SessionID == "" || len(r.SessionID) > 128 || !r.Consent {
		return false
	}
	switch r.Direction {
	case "host_to_client", "client_to_host", "bidirectional":
	default:
		return false
	}
	return r.Format == "text/plain" && r.MaxBytes >= 1 && r.MaxBytes <= MaxClipboardBytes
}
