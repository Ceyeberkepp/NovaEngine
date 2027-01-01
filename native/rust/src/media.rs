//! Nova Media Engine — Rust port (Gustavo 2026-12-29). Semantics mirror
//! `src/media.ts` / Go `media.go`: BGRA frame pipeline scaling, AIMD
//! adaptive bitrate, frame pacing, latest-frame slot, honest capabilities.
//! Codec boundary: libx264 via bundled ffmpeg is a third-party codec named
//! as such; hardware encode false until proven; audio/clipboard not
//! implemented. Transport (Pion peer, own TURN, signaling, data channel,
//! RTCStats) is the host's, built on the Nexus Workspace blocks.

/// Hard frame bounds (v0.3.1), same constants as TS/Go/C.
pub const MAX_FRAME_DIMENSION: u32 = 16_384;
pub const MAX_FRAME_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_CLIPBOARD_BYTES: u32 = 262_144;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Geometry {
    pub width: u32,
    pub height: u32,
}

/// Fit (w,h) within max_width, aspect preserved, even dimensions, no upscale.
pub fn scaled_geometry(w: u32, h: u32, max_width: u32) -> Geometry {
    if w == 0 || h == 0 || w > MAX_FRAME_DIMENSION || h > MAX_FRAME_DIMENSION {
        return Geometry { width: 0, height: 0 };
    }
    let max_width = if max_width == 0 { 1920 } else { max_width.min(MAX_FRAME_DIMENSION) };
    let (mut out_w, mut out_h) = (w, h);
    if w > max_width {
        out_w = max_width;
        out_h = (h as u64 * max_width as u64 / w as u64) as u32;
    }
    out_w &= !1;
    out_h &= !1;
    if out_w < 2 {
        out_w = 2;
    }
    if out_h < 2 {
        out_h = 2;
    }
    Geometry { width: out_w, height: out_h }
}

/// Box-downscale a packed BGRA frame. Err on bad sizes; same-size clones
/// (Rust ownership: no aliasing passthrough like Go/TS).
pub fn scale_bgra(src: &[u8], src_w: u32, src_h: u32, dst: Geometry) -> Result<Vec<u8>, String> {
    if src_w == 0 || src_h == 0 || src_w > MAX_FRAME_DIMENSION || src_h > MAX_FRAME_DIMENSION
        || src.len() != (src_w as usize) * (src_h as usize) * 4 || src.len() > MAX_FRAME_BYTES {
        return Err(format!(
            "mediaengine: bad source frame {}x{}/{} bytes",
            src_w,
            src_h,
            src.len()
        ));
    }
    if dst.width == 0 || dst.height == 0 || dst.width > MAX_FRAME_DIMENSION
        || dst.height > MAX_FRAME_DIMENSION
        || (dst.width as usize) * (dst.height as usize) * 4 > MAX_FRAME_BYTES {
        return Err(format!("mediaengine: bad destination geometry {:?}", dst));
    }
    if dst.width == src_w && dst.height == src_h {
        return Ok(src.to_vec());
    }
    let mut out = vec![0u8; (dst.width as usize) * (dst.height as usize) * 4];
    for y in 0..dst.height {
        let y0 = (y as u64 * src_h as u64 / dst.height as u64) as u32;
        let mut y1 = ((y as u64 + 1) * src_h as u64 / dst.height as u64) as u32;
        if y1 <= y0 {
            y1 = y0 + 1;
        }
        for x in 0..dst.width {
            let x0 = (x as u64 * src_w as u64 / dst.width as u64) as u32;
            let mut x1 = ((x as u64 + 1) * src_w as u64 / dst.width as u64) as u32;
            if x1 <= x0 {
                x1 = x0 + 1;
            }
            let (mut b, mut g, mut r, mut a, mut n) = (0u64, 0u64, 0u64, 0u64, 0u64);
            for sy in y0..y1 {
                let row = (sy * src_w * 4) as usize;
                for sx in x0..x1 {
                    let i = row + (sx * 4) as usize;
                    b += src[i] as u64;
                    g += src[i + 1] as u64;
                    r += src[i + 2] as u64;
                    a += src[i + 3] as u64;
                    n += 1;
                }
            }
            let o = ((y * dst.width + x) * 4) as usize;
            out[o] = (b / n) as u8;
            out[o + 1] = (g / n) as u8;
            out[o + 2] = (r / n) as u8;
            out[o + 3] = (a / n) as u8;
        }
    }
    Ok(out)
}

/// AIMD adaptive-bitrate controller (RTCP loss driven, cooldown damped).
pub struct BitrateController {
    pub target_kbps: i64,
    pub min_kbps: i64,
    pub max_kbps: i64,
    pub cooldown_ms: i64,
    last_change_ms: Option<i64>,
}

impl BitrateController {
    pub fn new(start_kbps: i64, min_kbps: i64, max_kbps: i64) -> Self {
        let min_kbps = if min_kbps <= 0 { 300 } else { min_kbps };
        let max_kbps = if max_kbps < min_kbps { 8000 } else { max_kbps };
        Self {
            target_kbps: start_kbps.clamp(min_kbps, max_kbps),
            min_kbps,
            max_kbps,
            cooldown_ms: 5000,
            last_change_ms: None,
        }
    }
    /// Loss >10% cuts 30%, >2% cuts 15%, clean probes +10%. Invalid ignored.
    pub fn on_loss_fraction(&mut self, loss: f64, now_ms: i64) -> i64 {
        if !loss.is_finite() || loss < 0.0 {
            return self.target_kbps;
        }
        if let Some(last) = self.last_change_ms {
            if now_ms - last < self.cooldown_ms {
                return self.target_kbps;
            }
        }
        let old = self.target_kbps;
        if loss > 0.10 {
            self.target_kbps = self.target_kbps * 70 / 100;
        } else if loss > 0.02 {
            self.target_kbps = self.target_kbps * 85 / 100;
        } else if loss <= 0.001 {
            self.target_kbps = self.target_kbps * 110 / 100;
        } else {
            return self.target_kbps;
        }
        self.target_kbps = self.target_kbps.clamp(self.min_kbps, self.max_kbps);
        if self.target_kbps != old {
            self.last_change_ms = Some(now_ms);
        }
        self.target_kbps
    }
    pub fn material_change(&self, current_kbps: i64) -> bool {
        if current_kbps <= 0 {
            return true;
        }
        (self.target_kbps - current_kbps).abs() * 100 / current_kbps > 20
    }
}

/// Interval loss fraction from cumulative RTCStats/RTCP counters; None on
/// empty interval or counter reset.
pub fn loss_fraction_from_stats(
    prev_received: i64,
    prev_lost: i64,
    cur_received: i64,
    cur_lost: i64,
) -> Option<f64> {
    let d_recv = cur_received - prev_received;
    let d_lost = cur_lost - prev_lost;
    if d_recv < 0 || d_lost < 0 || d_recv + d_lost <= 0 {
        return None;
    }
    Some(d_lost as f64 / (d_recv + d_lost) as f64)
}

/// Ephemeral, session-scoped TURN credential (own TURN relay): issued
/// only after consent, revoked on every terminal transition by the
/// host. The engine only validates shape/expiry (v0.3.16 Rust parity;
/// TS isTurnCredentialUsable / Go IsTurnCredentialUsable). This does
/// not implement a TURN server, capture, or Opus.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnCredential {
    pub username: String,
    pub credential: String,
    pub expires_at_ms: i64,
    pub urls: Vec<String>,
}

pub fn is_turn_credential_usable(c: Option<&TurnCredential>, now_ms: i64) -> bool {
    let Some(c) = c else { return false };
    !c.username.is_empty()
        && !c.credential.is_empty()
        && !c.urls.is_empty()
        && c.urls.iter().all(|u| {
            u.starts_with("turn:") || u.starts_with("turns:")
                || u.starts_with("stun:") || u.starts_with("stuns:")
        })
        && c.expires_at_ms > now_ms
}

/// Frame pacing: at most max_fps accepted; faster frames dropped+counted.
pub struct FramePacer {
    pub min_interval_ms: f64,
    last_accepted_ms: Option<i64>,
    pub accepted: u64,
    pub dropped: u64,
}

impl FramePacer {
    pub fn new(max_fps: f64) -> Self {
        let fps = if max_fps.is_finite() && max_fps > 0.0 {
            max_fps.min(240.0)
        } else {
            15.0
        };
        Self { min_interval_ms: 1000.0 / fps, last_accepted_ms: None, accepted: 0, dropped: 0 }
    }
    pub fn should_accept(&mut self, now_ms: i64) -> bool {
        match self.last_accepted_ms {
            None => {
                self.last_accepted_ms = Some(now_ms);
                self.accepted += 1;
                true
            }
            Some(last) if (now_ms - last) as f64 >= self.min_interval_ms => {
                self.last_accepted_ms = Some(now_ms);
                self.accepted += 1;
                true
            }
            _ => {
                self.dropped += 1;
                false
            }
        }
    }
}

/// Latest-frame slot, capacity exactly 1; stale frames overwritten+counted.
pub struct LatestFrameSlot<T> {
    frame: Option<T>,
    pub overwritten: u64,
}

impl<T> Default for LatestFrameSlot<T> {
    fn default() -> Self {
        Self { frame: None, overwritten: 0 }
    }
}

impl<T> LatestFrameSlot<T> {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn put(&mut self, frame: T) {
        if self.frame.is_some() {
            self.overwritten += 1;
        }
        self.frame = Some(frame);
    }
    pub fn take(&mut self) -> Option<T> {
        self.frame.take()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaCapabilities {
    pub video: bool,
    pub audio: bool,
    pub audio_reason: Option<&'static str>,
    pub clipboard: bool,
    pub clipboard_reason: Option<&'static str>,
    pub encoder: &'static str,
    pub hardware_encode: bool,
    pub adaptive_bitrate: bool,
}

/// Honest capabilities for the current (software libx264) backend.
pub fn report_media_capabilities() -> MediaCapabilities {
    MediaCapabilities {
        video: true,
        audio: false,
        audio_reason: Some("audio_not_implemented"),
        clipboard: false,
        clipboard_reason: Some("clipboard_not_implemented"),
        encoder: "libx264 (bundled ffmpeg, software)",
        hardware_encode: false,
        adaptive_bitrate: true,
    }
}

/// Typed audio/clipboard seam validation (v0.3.1): consent must be explicit,
/// shapes are fixed now; channels themselves are still NOT implemented and
/// `report_media_capabilities` stays false with reasons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioChannelRequest {
    pub session_id: String,
    pub consent: bool,
    pub direction: String, // "host_to_client" | "client_to_host"
    pub codec: String,     // "opus" only
    pub sample_rate_hz: u32,
    pub channels: u32,
    pub max_bitrate_kbps: u32,
}
pub fn validate_audio_channel_request(r: &AudioChannelRequest) -> bool {
    !r.session_id.is_empty()
        && r.session_id.len() <= 128
        && r.consent
        && (r.direction == "host_to_client" || r.direction == "client_to_host")
        && r.codec == "opus"
        && matches!(r.sample_rate_hz, 8000 | 16000 | 24000 | 44100 | 48000)
        && matches!(r.channels, 1 | 2)
        && (16..=256).contains(&r.max_bitrate_kbps)
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardSyncRequest {
    pub session_id: String,
    pub consent: bool,
    pub direction: String, // host_to_client | client_to_host | bidirectional
    pub format: String,    // "text/plain" only
    pub max_bytes: u32,
}
pub fn validate_clipboard_sync_request(r: &ClipboardSyncRequest) -> bool {
    !r.session_id.is_empty()
        && r.session_id.len() <= 128
        && r.consent
        && matches!(r.direction.as_str(), "host_to_client" | "client_to_host" | "bidirectional")
        && r.format == "text/plain"
        && r.max_bytes >= 1
        && r.max_bytes <= MAX_CLIPBOARD_BYTES
}


// ---- Clipboard sync core + audio PCM pipeline (v0.3.9 Rust parity) ----
// Mirror of src/media.ts / native/go/media.go. Real sync/packet logic;
// NOT an OS clipboard, microphone capture, or Opus encoder (host/platform
// pieces, still not implemented, so report_media_capabilities stays
// audio/clipboard false and media.audio/media.clipboard stay
// notImplemented in the handshake).

/// FNV-1a 32-bit over UTF-8 bytes, 8-hex. Echo suppression only.
pub fn clipboard_text_hash(text: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for b in text.as_bytes() {
        hash ^= u32::from(*b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardMessage {
    pub session_id: String,
    pub seq: u64,
    pub origin: String, // "host" | "client"
    pub format: String, // "text/plain"
    pub text: String,
    pub hash: String,
    pub byte_length: usize,
}

fn clipboard_direction_allows(direction: &str, from: &str) -> bool {
    match direction {
        "bidirectional" => true,
        "host_to_client" => from == "host",
        "client_to_host" => from == "client",
        _ => false,
    }
}

/// Consent/direction/size-gated clipboard text sync for one session.
/// Unchanged offers suppressed, echoes/stale/hash tampering refused.
pub struct ClipboardSync {
    req: ClipboardSyncRequest,
    local_origin: String,
    seq: u64,
    last_remote_seq: u64,
    last_hash: Option<String>,
}

impl ClipboardSync {
    pub fn new(req: ClipboardSyncRequest, local_origin: &str) -> Result<Self, &'static str> {
        if !validate_clipboard_sync_request(&req)
            || (local_origin != "host" && local_origin != "client")
        {
            return Err("invalid_clipboard_request");
        }
        Ok(Self { req, local_origin: local_origin.into(), seq: 0, last_remote_seq: 0, last_hash: None })
    }
    pub fn last_seq(&self) -> u64 { self.seq }
    pub fn offer_local(&mut self, text: &str) -> Result<ClipboardMessage, &'static str> {
        if !clipboard_direction_allows(&self.req.direction, &self.local_origin) {
            return Err("clipboard_direction_denied");
        }
        let byte_length = text.len();
        if byte_length > self.req.max_bytes as usize {
            return Err("clipboard_too_large");
        }
        let hash = clipboard_text_hash(text);
        if self.last_hash.as_deref() == Some(hash.as_str()) {
            return Err("clipboard_unchanged");
        }
        self.seq += 1;
        self.last_hash = Some(hash.clone());
        Ok(ClipboardMessage {
            session_id: self.req.session_id.clone(), seq: self.seq,
            origin: self.local_origin.clone(), format: "text/plain".into(),
            text: text.into(), hash, byte_length,
        })
    }
    pub fn accept_remote(&mut self, m: &ClipboardMessage) -> Result<(String, u64), &'static str> {
        if m.session_id != self.req.session_id || m.format != "text/plain"
            || m.seq < 1 || (m.origin != "host" && m.origin != "client") {
            return Err("invalid_clipboard_message");
        }
        if m.origin == self.local_origin {
            return Err("clipboard_wrong_origin");
        }
        if !clipboard_direction_allows(&self.req.direction, &m.origin) {
            return Err("clipboard_direction_denied");
        }
        if m.text.len() > self.req.max_bytes as usize || m.byte_length != m.text.len() {
            return Err("clipboard_too_large");
        }
        if m.hash != clipboard_text_hash(&m.text) {
            return Err("clipboard_hash_mismatch");
        }
        if m.seq <= self.last_remote_seq {
            return Err("clipboard_stale");
        }
        self.last_remote_seq = m.seq;
        if self.last_hash.as_deref() == Some(m.hash.as_str()) {
            return Err("clipboard_echo");
        }
        self.last_hash = Some(m.hash.clone());
        Ok((m.text.clone(), m.seq))
    }
}

pub const AUDIO_FRAME_MS: [u32; 4] = [10, 20, 40, 60];

/// Exact PCM16 byte count for one frame, or 0 when unsupported.
pub fn expected_pcm_bytes(sample_rate_hz: u32, channels: u32, frame_ms: u32) -> usize {
    if !AUDIO_FRAME_MS.contains(&frame_ms) || !matches!(channels, 1 | 2) {
        return 0;
    }
    let samples = u64::from(sample_rate_hz) * u64::from(frame_ms);
    if samples % 1000 != 0 || samples == 0 {
        return 0;
    }
    (samples / 1000) as usize * channels as usize * 2
}

#[derive(Debug, Clone, PartialEq)]
pub struct AudioPacket {
    pub session_id: String,
    pub seq: u64,
    pub timestamp_ms: u64,
    pub frame_ms: u32,
    pub sample_rate_hz: u32,
    pub channels: u32,
    /// Raw PCM16LE copy. NOT Opus — host encoder still owns that.
    pub pcm: Vec<u8>,
    pub encoded: bool, // always false here
    pub rms_dbfs: f64,
    pub peak: f64, // 0..1
    pub silence: bool,
}

/// Validates + sequences host-captured PCM16 frames and meters them.
/// Capture and Opus encoding remain host pieces, not implemented here.
pub struct AudioPacketizer {
    req: AudioChannelRequest,
    seq: u64,
}

impl AudioPacketizer {
    pub fn new(req: AudioChannelRequest) -> Result<Self, &'static str> {
        if !validate_audio_channel_request(&req) {
            return Err("invalid_audio_request");
        }
        Ok(Self { req, seq: 0 })
    }
    pub fn last_seq(&self) -> u64 { self.seq }
    pub fn push(&mut self, pcm: &[u8], frame_ms: u32, timestamp_ms: u64)
        -> Result<AudioPacket, &'static str> {
        let expected = expected_pcm_bytes(self.req.sample_rate_hz, self.req.channels, frame_ms);
        if expected == 0 || pcm.len() != expected {
            return Err("invalid_audio_frame");
        }
        let mut sum_squares = 0.0f64;
        let mut peak = 0.0f64;
        for pair in pcm.chunks_exact(2) {
            let v = f64::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0;
            sum_squares += v * v;
            peak = peak.max(v.abs());
        }
        let rms = (sum_squares / (pcm.len() / 2) as f64).sqrt();
        let rms_dbfs = if rms > 0.0 { 20.0 * rms.log10() } else { f64::NEG_INFINITY };
        self.seq += 1;
        Ok(AudioPacket {
            session_id: self.req.session_id.clone(), seq: self.seq,
            timestamp_ms, frame_ms, sample_rate_hz: self.req.sample_rate_hz,
            channels: self.req.channels, pcm: pcm.to_vec(), encoded: false,
            rms_dbfs, peak, silence: rms_dbfs < -60.0,
        })
    }
}

/// Bounded in-order jitter buffer: duplicate/late/overflow drops counted,
/// pop releases only the next expected sequence, skip_gap is the host's
/// explicit decision to abandon a missing packet.
pub struct AudioJitterBuffer {
    packets: std::collections::BTreeMap<u64, AudioPacket>,
    expected: Option<u64>,
    capacity: usize,
    pub pushed: u64,
    pub dropped_duplicate: u64,
    pub dropped_late: u64,
    pub dropped_overflow: u64,
    pub popped: u64,
}

impl AudioJitterBuffer {
    pub fn new(capacity_packets: usize) -> Self {
        Self {
            packets: Default::default(), expected: None,
            capacity: if capacity_packets == 0 { 50 } else { capacity_packets.min(1000) },
            pushed: 0, dropped_duplicate: 0, dropped_late: 0,
            dropped_overflow: 0, popped: 0,
        }
    }
    pub fn buffered(&self) -> usize { self.packets.len() }
    pub fn push(&mut self, packet: AudioPacket) -> Result<(), &'static str> {
        if packet.seq < 1 {
            return Err("invalid_audio_packet");
        }
        if let Some(expected) = self.expected {
            if packet.seq < expected {
                self.dropped_late += 1;
                return Err("audio_packet_late");
            }
        }
        if self.packets.contains_key(&packet.seq) {
            self.dropped_duplicate += 1;
            return Err("audio_packet_duplicate");
        }
        if self.packets.len() >= self.capacity {
            self.dropped_overflow += 1;
            return Err("audio_jitter_overflow");
        }
        if self.expected.is_none() {
            self.expected = Some(packet.seq);
        }
        self.packets.insert(packet.seq, packet);
        self.pushed += 1;
        Ok(())
    }
    pub fn pop(&mut self) -> Option<AudioPacket> {
        let expected = self.expected?;
        let packet = self.packets.remove(&expected)?;
        self.expected = Some(expected + 1);
        self.popped += 1;
        Some(packet)
    }
    pub fn skip_gap(&mut self) -> u64 {
        let (Some(expected), Some((&lowest, _))) = (self.expected, self.packets.iter().next())
        else { return 0 };
        let skipped = lowest.saturating_sub(expected);
        self.expected = Some(lowest);
        skipped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn geometry_and_scale() {
        assert_eq!(scaled_geometry(3840, 2160, 1920), Geometry { width: 1920, height: 1080 });
        assert_eq!(scaled_geometry(1365, 767, 1920), Geometry { width: 1364, height: 766 });
        let src: Vec<u8> = vec![0, 10, 20, 255, 40, 50, 60, 255, 80, 90, 100, 255, 120, 130, 140, 255];
        assert_eq!(scale_bgra(&src, 2, 2, Geometry { width: 1, height: 1 }).unwrap(), vec![60, 70, 80, 255]);
        assert!(scale_bgra(&src, 4, 4, Geometry { width: 2, height: 2 }).is_err());
    }

    #[test]
    fn aimd_pacer_slot_caps() {
        let mut c = BitrateController::new(2500, 300, 8000);
        assert_eq!(c.on_loss_fraction(0.20, 1000), 1750);
        assert_eq!(c.on_loss_fraction(0.20, 2000), 1750);
        assert_eq!(c.on_loss_fraction(0.0, 11000), 1925);
        assert!(c.material_change(2500) && !c.material_change(2000));
        assert_eq!(loss_fraction_from_stats(100, 0, 190, 10), Some(0.1));
        assert_eq!(loss_fraction_from_stats(100, 0, 50, 0), None);
        let mut p = FramePacer::new(10.0);
        assert!(p.should_accept(0) && !p.should_accept(50) && p.should_accept(100));
        let mut slot = LatestFrameSlot::new();
        slot.put("a");
        slot.put("b");
        assert_eq!(slot.take(), Some("b"));
        assert_eq!(slot.overwritten, 1);
        let caps = report_media_capabilities();
        assert!(!caps.audio && !caps.clipboard && !caps.hardware_encode);
    }

    #[test]
    fn frame_bounds_and_seam_validation() {
        assert_eq!(scaled_geometry(20000, 100, 1920), Geometry { width: 0, height: 0 });
        let src = vec![0u8; 16];
        assert!(scale_bgra(&src, 2, 2, Geometry { width: 20000, height: 2 }).is_err());
        let audio = AudioChannelRequest {
            session_id: "s1".into(), consent: true, direction: "host_to_client".into(),
            codec: "opus".into(), sample_rate_hz: 48000, channels: 2, max_bitrate_kbps: 128,
        };
        assert!(validate_audio_channel_request(&audio));
        assert!(!validate_audio_channel_request(&AudioChannelRequest { consent: false, ..audio.clone() }));
        assert!(!validate_audio_channel_request(&AudioChannelRequest { sample_rate_hz: 11025, ..audio }));
        let clip = ClipboardSyncRequest {
            session_id: "s1".into(), consent: true, direction: "bidirectional".into(),
            format: "text/plain".into(), max_bytes: MAX_CLIPBOARD_BYTES,
        };
        assert!(validate_clipboard_sync_request(&clip));
        assert!(!validate_clipboard_sync_request(&ClipboardSyncRequest { max_bytes: MAX_CLIPBOARD_BYTES + 1, ..clip.clone() }));
        assert!(!validate_clipboard_sync_request(&ClipboardSyncRequest { format: "text/html".into(), ..clip }));
    }
    #[test]
    fn clipboard_sync_core_rust_parity() {
        let req = |dir: &str| ClipboardSyncRequest {
            session_id: "s1".into(), consent: true, direction: dir.into(),
            format: "text/plain".into(), max_bytes: 16,
        };
        let mut host = ClipboardSync::new(req("bidirectional"), "host").unwrap();
        let mut client = ClipboardSync::new(req("bidirectional"), "client").unwrap();
        let msg = host.offer_local("hello").unwrap();
        assert_eq!(msg.seq, 1);
        assert_eq!(msg.hash, clipboard_text_hash("hello"));
        assert_eq!(host.offer_local("hello"), Err("clipboard_unchanged"));
        assert_eq!(client.accept_remote(&msg).unwrap(), ("hello".to_string(), 1));
        assert_eq!(client.accept_remote(&msg), Err("clipboard_stale"));
        // Echo of text we just offered is refused, never re-applied.
        let echo = ClipboardMessage { origin: "client".into(), seq: 9, ..msg.clone() };
        assert_eq!(host.accept_remote(&echo), Err("clipboard_echo"));
        let mut tampered = msg.clone();
        tampered.origin = "client".into(); tampered.seq = 10; tampered.hash = "deadbeef".into();
        assert_eq!(host.accept_remote(&tampered), Err("clipboard_hash_mismatch"));
        assert_eq!(host.offer_local("xxxxxxxxxxxxxxxxx"), Err("clipboard_too_large"));
        let mut one_way = ClipboardSync::new(req("host_to_client"), "client").unwrap();
        assert_eq!(one_way.offer_local("x"), Err("clipboard_direction_denied"));
        assert!(ClipboardSync::new(req("bidirectional"), "peer").is_err());
        let caps = report_media_capabilities();
        assert!(!caps.clipboard && caps.clipboard_reason == Some("clipboard_not_implemented"));
    }

    #[test]
    fn audio_pcm_pipeline_rust_parity() {
        let req = AudioChannelRequest {
            session_id: "s1".into(), consent: true, direction: "host_to_client".into(),
            codec: "opus".into(), sample_rate_hz: 48000, channels: 2, max_bitrate_kbps: 128,
        };
        assert_eq!(expected_pcm_bytes(48000, 2, 20), 3840);
        assert_eq!(expected_pcm_bytes(48000, 2, 15), 0);
        assert_eq!(expected_pcm_bytes(44100, 1, 10), 882);
        let mut p = AudioPacketizer::new(req).unwrap();
        let silent = p.push(&vec![0u8; 3840], 20, 0).unwrap();
        assert!(silent.silence && !silent.encoded && silent.seq == 1);
        assert_eq!(p.push(&vec![0u8; 100], 20, 20), Err("invalid_audio_frame"));
        let loud_pcm: Vec<u8> = (0..1920).flat_map(|_| 16384i16.to_le_bytes()).collect();
        let loud = p.push(&loud_pcm, 20, 40).unwrap();
        assert!(!loud.silence && (loud.peak - 0.5).abs() < 1e-9);
        let mut jb = AudioJitterBuffer::new(2);
        let pkt = |seq: u64| AudioPacket { seq, ..silent.clone() };
        assert!(jb.push(pkt(2)).is_ok());
        assert!(jb.push(pkt(4)).is_ok());
        assert_eq!(jb.push(pkt(4)), Err("audio_packet_duplicate"));
        assert_eq!(jb.push(pkt(5)), Err("audio_jitter_overflow"));
        assert_eq!(jb.pop().unwrap().seq, 2);
        assert!(jb.pop().is_none());
        assert_eq!(jb.skip_gap(), 1);
        assert_eq!(jb.pop().unwrap().seq, 4);
        assert_eq!(jb.push(pkt(3)), Err("audio_packet_late"));
        let caps = report_media_capabilities();
        assert!(!caps.audio && caps.audio_reason == Some("audio_not_implemented"));
    }

    #[test]
    fn turn_credential_usable_parity() {
        let ok = TurnCredential { username: "u".into(), credential: "c".into(),
            expires_at_ms: 2000, urls: vec!["turn:relay.example:3478".into(), "stuns:relay.example:5349".into()] };
        assert!(is_turn_credential_usable(Some(&ok), 1000));
        assert!(!is_turn_credential_usable(Some(&ok), 2000));
        assert!(!is_turn_credential_usable(None, 1000));
        let mut bad = ok.clone(); bad.urls = vec!["https://relay.example".into()];
        assert!(!is_turn_credential_usable(Some(&bad), 1000));
        let mut empty = ok.clone(); empty.username = String::new();
        assert!(!is_turn_credential_usable(Some(&empty), 1000));
        let mut no_urls = ok.clone(); no_urls.urls = Vec::new();
        assert!(!is_turn_credential_usable(Some(&no_urls), 1000));
    }
}
