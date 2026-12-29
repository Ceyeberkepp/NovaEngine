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
}
