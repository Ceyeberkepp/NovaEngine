// Nova Media Engine — the media module of Nova Engine (Gustavo 2026-12-29:
// "nova engine should do all i told also should be a media engine a security
// engine does all"; earlier same day: media engine built from scratch reusing
// Nexus Workspace media building blocks, part of Nova Engine, NexusRMM remote
// consumes it first).
//
// Extracted/ported from the in-tree Go module built in NexusRMM
// (agent/internal/mediaengine, phase 58) so every Nova app consumes ONE media
// engine instead of copies. Semantics match the Go/Rust/C ports in native/.
//
// Architecture (ours end to end):
//   capture (platform, host app) -> frame pipeline (this module: BGRA scaling
//   to even dimensions, pacing, stale-frame dropping) -> encoder backend
//   (interface seam below) -> transport (host: Pion WebRTC peer, own TURN
//   relay with ephemeral credentials, opaque signaling relay, data-channel
//   control, measured RTCStats — the proven Nexus Workspace/NovaNexus blocks
//   this is built on; Workspace itself is NOT integrated or reworked)
//   -> input injection (platform, host, consent-gated).
//
// Honest codec boundary: H.264 encoding is NOT hand-rolled here. The current
// backend is libx264 via a bundled ffmpeg binary — a third-party codec, named
// as such in capability reporting; hardwareEncode is false until a native OS
// encoder (Windows Media Foundation / VideoToolbox / VAAPI) is proven on a
// real machine. Decode is the browser's WebRTC H.264 decoder.
// Audio and clipboard are NOT implemented: seams below report them
// unavailable with reasons, never as silent no-ops.

export interface FrameGeometry { width: number; height: number; }

/** Hard frame bounds (v0.3.1): no real display exceeds these; they stop a
 *  malformed/hostile geometry from forcing a giant allocation or integer
 *  overflow in the native ports. Same constants in Go/Rust/C. */
export const MAX_FRAME_DIMENSION = 16_384;
export const MAX_FRAME_BYTES = 256 * 1024 * 1024;

/** Fit (w,h) within maxWidth, preserving aspect, even dimensions (yuv420p),
 *  never upscaling. Invalid input -> {0,0}. Mirrors Go ScaledGeometry. */
export function scaledGeometry(w: number, h: number, maxWidth = 1920): FrameGeometry {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return { width: 0, height: 0 };
  if (w > MAX_FRAME_DIMENSION || h > MAX_FRAME_DIMENSION) return { width: 0, height: 0 };
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) maxWidth = 1920;
  w = Math.floor(w); h = Math.floor(h); maxWidth = Math.min(Math.floor(maxWidth), MAX_FRAME_DIMENSION);
  let outW = w, outH = h;
  if (w > maxWidth) { outW = maxWidth; outH = Math.floor((h * maxWidth) / w); }
  outW &= ~1; outH &= ~1;
  if (outW < 2) outW = 2;
  if (outH < 2) outH = 2;
  return { width: outW, height: outH };
}

/** Box-downscale a packed BGRA frame to dst geometry. Same-size input is
 *  returned as-is (no copy). Box averaging keeps desktop text legible better
 *  than nearest-neighbour at non-integer ratios. Throws on bad sizes —
 *  a malformed frame must never be encoded as if it were real. */
export function scaleBGRA(src: Uint8Array, srcW: number, srcH: number, dst: FrameGeometry): Uint8Array {
  if (!Number.isInteger(srcW) || !Number.isInteger(srcH) || srcW <= 0 || srcH <= 0
      || srcW > MAX_FRAME_DIMENSION || srcH > MAX_FRAME_DIMENSION
      || src.length !== srcW * srcH * 4 || src.length > MAX_FRAME_BYTES)
    throw new Error(`mediaengine: bad source frame ${srcW}x${srcH}/${src.length} bytes`);
  if (!Number.isInteger(dst.width) || !Number.isInteger(dst.height)
      || dst.width <= 0 || dst.height <= 0
      || dst.width > MAX_FRAME_DIMENSION || dst.height > MAX_FRAME_DIMENSION
      || dst.width * dst.height * 4 > MAX_FRAME_BYTES)
    throw new Error(`mediaengine: bad destination geometry ${dst.width}x${dst.height}`);
  if (dst.width === srcW && dst.height === srcH) return src;
  const out = new Uint8Array(dst.width * dst.height * 4);
  for (let y = 0; y < dst.height; y++) {
    const y0 = Math.floor((y * srcH) / dst.height);
    let y1 = Math.floor(((y + 1) * srcH) / dst.height);
    if (y1 <= y0) y1 = y0 + 1;
    for (let x = 0; x < dst.width; x++) {
      const x0 = Math.floor((x * srcW) / dst.width);
      let x1 = Math.floor(((x + 1) * srcW) / dst.width);
      if (x1 <= x0) x1 = x0 + 1;
      let b = 0, g = 0, r = 0, a = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) {
        const row = sy * srcW * 4;
        for (let sx = x0; sx < x1; sx++) {
          const i = row + sx * 4;
          b += src[i]; g += src[i + 1]; r += src[i + 2]; a += src[i + 3]; n++;
        }
      }
      const o = (y * dst.width + x) * 4;
      out[o] = Math.floor(b / n); out[o + 1] = Math.floor(g / n);
      out[o + 2] = Math.floor(r / n); out[o + 3] = Math.floor(a / n);
    }
  }
  return out;
}

/** Adaptive-bitrate policy: AIMD driven by RTCP receiver-report loss
 *  fraction. Bounded [minKbps, maxKbps]; cooldown-damped so the encoder is
 *  not restarted on noise. Host restarts the encoder backend at the new
 *  target when materialChange() reports a material move. */
export class BitrateController {
  targetKbps: number;
  readonly minKbps: number;
  readonly maxKbps: number;
  readonly cooldownMs: number;
  private lastChangeMs: number | null = null;
  constructor(startKbps: number, minKbps = 300, maxKbps = 8000, cooldownMs = 5000) {
    if (!Number.isFinite(minKbps) || minKbps <= 0) minKbps = 300;
    if (!Number.isFinite(maxKbps) || maxKbps < minKbps) maxKbps = 8000;
    if (!Number.isFinite(startKbps)) startKbps = minKbps;
    this.minKbps = Math.floor(minKbps);
    this.maxKbps = Math.floor(maxKbps);
    this.targetKbps = Math.min(this.maxKbps, Math.max(this.minKbps, Math.floor(startKbps)));
    this.cooldownMs = Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : 5000;
  }
  /** Feed one loss observation (0..1). Loss >10% cuts 30%, >2% cuts 15%,
   *  clean intervals probe +10%. Invalid loss is ignored (no change). */
  onLossFraction(loss: number, nowMs: number): number {
    if (!Number.isFinite(loss) || loss < 0) return this.targetKbps;
    if (this.lastChangeMs !== null && nowMs - this.lastChangeMs < this.cooldownMs) return this.targetKbps;
    const old = this.targetKbps;
    if (loss > 0.10) this.targetKbps = Math.floor((this.targetKbps * 70) / 100);
    else if (loss > 0.02) this.targetKbps = Math.floor((this.targetKbps * 85) / 100);
    else if (loss <= 0.001) this.targetKbps = Math.floor((this.targetKbps * 110) / 100);
    else return this.targetKbps;
    this.targetKbps = Math.min(this.maxKbps, Math.max(this.minKbps, this.targetKbps));
    if (this.targetKbps !== old) this.lastChangeMs = nowMs;
    return this.targetKbps;
  }
  /** True when moving from currentKbps to target is worth an encoder restart (>20%). */
  materialChange(currentKbps: number): boolean {
    if (!Number.isFinite(currentKbps) || currentKbps <= 0) return true;
    return (Math.abs(this.targetKbps - currentKbps) * 100) / currentKbps > 20;
  }
}

/** Loss fraction from two cumulative RTCStats/RTCP samples (Workspace block:
 *  measured stats drive adaptation, never invented numbers). Returns null
 *  when the interval has no packets or counters went backwards (reset). */
export interface RtpStatsSample { packetsReceived: number; packetsLost: number; }
export function lossFractionFromStats(prev: RtpStatsSample, cur: RtpStatsSample): number | null {
  const dRecv = cur.packetsReceived - prev.packetsReceived;
  const dLost = cur.packetsLost - prev.packetsLost;
  if (!Number.isFinite(dRecv) || !Number.isFinite(dLost) || dRecv < 0 || dLost < 0) return null;
  const total = dRecv + dLost;
  if (total <= 0) return null;
  return dLost / total;
}

/** Frame pacing + stale-frame dropping: accept at most maxFps frames; frames
 *  arriving faster are dropped (counted), never queued — a remote desktop
 *  wants the newest frame, not a backlog of old ones. */
export class FramePacer {
  private lastAcceptedMs: number | null = null;
  accepted = 0;
  dropped = 0;
  readonly minIntervalMs: number;
  constructor(maxFps = 15) {
    const fps = Number.isFinite(maxFps) && maxFps > 0 ? Math.min(maxFps, 240) : 15;
    this.minIntervalMs = 1000 / fps;
  }
  shouldAccept(nowMs: number): boolean {
    if (this.lastAcceptedMs === null || nowMs - this.lastAcceptedMs >= this.minIntervalMs) {
      this.lastAcceptedMs = nowMs; this.accepted++; return true;
    }
    this.dropped++; return false;
  }
  reset(): void { this.lastAcceptedMs = null; this.accepted = 0; this.dropped = 0; }
}

/** Latest-frame slot: capacity exactly 1. Putting a newer frame overwrites
 *  (and counts) an unconsumed stale one instead of queueing it. */
export class LatestFrameSlot<T> {
  private frame: T | null = null;
  overwritten = 0;
  put(frame: T): void { if (this.frame !== null) this.overwritten++; this.frame = frame; }
  take(): T | null { const f = this.frame; this.frame = null; return f; }
  get hasFrame(): boolean { return this.frame !== null; }
  clear(): void { this.frame = null; }
}

/** Codec seam. name() must identify the real codec honestly (e.g.
 *  "libx264 (bundled ffmpeg, software)"), never a generic "hardware" claim
 *  without proof on the machine. */
export interface EncoderBackend {
  name(): string;
  hardware(): boolean;
}
export const softwareX264Backend: EncoderBackend = {
  name: () => "libx264 (bundled ffmpeg, software)",
  hardware: () => false,
};

export interface MediaCapabilities {
  video: boolean;
  audio: boolean; audioReason?: string;
  clipboard: boolean; clipboardReason?: string;
  encoder: string;
  hardwareEncode: boolean;
  adaptiveBitrate: boolean;
}
/** Honest capability report for console/hello. Audio/clipboard stay false
 *  with reasons until implemented and proven on a real machine. */
export function reportMediaCapabilities(backend: EncoderBackend = softwareX264Backend): MediaCapabilities {
  return {
    video: true,
    audio: false, audioReason: "audio_not_implemented",
    clipboard: false, clipboardReason: "clipboard_not_implemented",
    encoder: backend.name(),
    hardwareEncode: backend.hardware(),
    adaptiveBitrate: true,
  };
}

// ---- Transport seams (host implements; shapes shared so every app agrees) ----

/** Ephemeral, session-scoped TURN credential (own TURN relay, Workspace
 *  pattern): issued only after consent, revoked on every terminal
 *  transition by the host. The engine only validates shape/expiry. */
export interface TurnCredential { username: string; credential: string; expiresAtMs: number; urls: string[]; }
export function isTurnCredentialUsable(c: TurnCredential | null | undefined, nowMs: number): boolean {
  return !!c && typeof c.username === "string" && c.username.length > 0
    && typeof c.credential === "string" && c.credential.length > 0
    && Array.isArray(c.urls) && c.urls.length > 0 && c.urls.every(u => typeof u === "string" && /^(turns?|stuns?):/.test(u))
    && Number.isFinite(c.expiresAtMs) && c.expiresAtMs > nowMs;
}

export type SignalingMessageType = "offer" | "answer" | "ice" | "bye" | "control";
export interface SignalingMessage { type: SignalingMessageType; sessionId: string; payload: string; }
/** Validate an opaque signaling-relay message: known type, bounded payload.
 *  The relay forwards; it never interprets SDP/ICE beyond this shape. */
export function validateSignalingMessage(m: unknown, maxPayloadBytes = 65_536): SignalingMessage | null {
  if (!m || typeof m !== "object") return null;
  const o = m as Record<string, unknown>;
  const types: SignalingMessageType[] = ["offer", "answer", "ice", "bye", "control"];
  if (typeof o.type !== "string" || !types.includes(o.type as SignalingMessageType)) return null;
  if (typeof o.sessionId !== "string" || o.sessionId.length === 0 || o.sessionId.length > 128) return null;
  if (typeof o.payload !== "string" || o.payload.length > maxPayloadBytes) return null;
  return { type: o.type as SignalingMessageType, sessionId: o.sessionId, payload: o.payload };
}

// ---- Audio / clipboard seams: designed, NOT implemented, never faked ----

/** Typed audio/clipboard request shapes (v0.3.1 seam tightening): hosts
 *  validate + consent-gate requests NOW, so when native capture/clipboard
 *  lands the wire shape does not change. Validation is real; the channels
 *  themselves are still NOT implemented and never report success. */
export type MediaDirection = "host_to_client" | "client_to_host" | "bidirectional";
export interface AudioChannelRequest {
  sessionId: string;
  consent: true;
  direction: "host_to_client" | "client_to_host";
  codec: "opus";
  sampleRateHz: 8000 | 16000 | 24000 | 44100 | 48000;
  channels: 1 | 2;
  maxBitrateKbps: number; // 16..256
}
export interface ClipboardSyncRequest {
  sessionId: string;
  consent: true;
  direction: MediaDirection;
  format: "text/plain";
  maxBytes: number; // 1..MAX_CLIPBOARD_BYTES
}
export const MAX_CLIPBOARD_BYTES = 262_144;
export type MediaRequestValidation<T> =
  | { ok: true; request: T }
  | { ok: false; reason: string };
function validSessionId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 128;
}
/** Validate an audio request. Consent must be explicit true — a missing or
 *  truthy-non-boolean consent is refused, never assumed. */
export function validateAudioChannelRequest(m: unknown): MediaRequestValidation<AudioChannelRequest> {
  if (!m || typeof m !== "object") return { ok: false, reason: "invalid_audio_request" };
  const o = m as Record<string, unknown>;
  const rates = [8000, 16000, 24000, 44100, 48000];
  if (!validSessionId(o.sessionId) || o.consent !== true
      || (o.direction !== "host_to_client" && o.direction !== "client_to_host")
      || o.codec !== "opus"
      || typeof o.sampleRateHz !== "number" || !rates.includes(o.sampleRateHz)
      || (o.channels !== 1 && o.channels !== 2)
      || typeof o.maxBitrateKbps !== "number" || !Number.isInteger(o.maxBitrateKbps)
      || o.maxBitrateKbps < 16 || o.maxBitrateKbps > 256)
    return { ok: false, reason: "invalid_audio_request" };
  return { ok: true, request: o as unknown as AudioChannelRequest };
}
/** Validate a clipboard request. Text only, bounded size, explicit consent;
 *  file transfer is a separate signed host feature, not a clipboard format. */
export function validateClipboardSyncRequest(m: unknown): MediaRequestValidation<ClipboardSyncRequest> {
  if (!m || typeof m !== "object") return { ok: false, reason: "invalid_clipboard_request" };
  const o = m as Record<string, unknown>;
  if (!validSessionId(o.sessionId) || o.consent !== true
      || (o.direction !== "host_to_client" && o.direction !== "client_to_host" && o.direction !== "bidirectional")
      || o.format !== "text/plain"
      || typeof o.maxBytes !== "number" || !Number.isInteger(o.maxBytes)
      || o.maxBytes < 1 || o.maxBytes > MAX_CLIPBOARD_BYTES)
    return { ok: false, reason: "invalid_clipboard_request" };
  return { ok: true, request: o as unknown as ClipboardSyncRequest };
}
export interface AudioChannel {
  start(request?: unknown): Promise<{ ok: false; reason: "audio_not_implemented" | "invalid_audio_request" }>;
}
export interface ClipboardChannel {
  sync(request?: unknown): Promise<{ ok: false; reason: "clipboard_not_implemented" | "invalid_clipboard_request" }>;
}
export const unimplementedAudioChannel: AudioChannel = {
  async start(request?: unknown) {
    if (request !== undefined && !validateAudioChannelRequest(request).ok)
      return { ok: false, reason: "invalid_audio_request" };
    return { ok: false, reason: "audio_not_implemented" };
  },
};
export const unimplementedClipboardChannel: ClipboardChannel = {
  async sync(request?: unknown) {
    if (request !== undefined && !validateClipboardSyncRequest(request).ok)
      return { ok: false, reason: "invalid_clipboard_request" };
    return { ok: false, reason: "clipboard_not_implemented" };
  },
};

/** One-call media engine facade for host adapters. */
export function createMediaEngine(opts: {
  startKbps?: number; minKbps?: number; maxKbps?: number; maxFps?: number; maxWidth?: number;
  backend?: EncoderBackend;
} = {}) {
  const backend = opts.backend ?? softwareX264Backend;
  return {
    backend,
    bitrate: new BitrateController(opts.startKbps ?? 2500, opts.minKbps, opts.maxKbps),
    pacer: new FramePacer(opts.maxFps ?? 15),
    maxWidth: opts.maxWidth ?? 1920,
    geometry: (w: number, h: number) => scaledGeometry(w, h, opts.maxWidth ?? 1920),
    scale: scaleBGRA,
    capabilities: () => reportMediaCapabilities(backend),
    audio: unimplementedAudioChannel,
    clipboard: unimplementedClipboardChannel,
    validateAudioRequest: validateAudioChannelRequest,
    validateClipboardRequest: validateClipboardSyncRequest,
  };
}
export type MediaEngine = ReturnType<typeof createMediaEngine>;
