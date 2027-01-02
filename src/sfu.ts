// Nova SFU + Nova Transport — own replacement for WebRTC/LiveKit
// (Gustavo 2027-01-01: "media engine to replace WebRTC and LiveKit").
//
// What this is: Nova's own selective-forwarding unit, signaling protocol,
// relay (TURN replacement), packet format, codec negotiation, data
// channel, and browser client. No RTCPeerConnection, no SDP, no ICE, no
// LiveKit anywhere in this path. Encoded media (H.264/VP8/VP9/AV1 video,
// Opus audio, screen) moves as Nova packets over WebSocket/WebTransport
// (browser) or UDP (native/relay); the SFU forwards packets to
// subscribers, picks simulcast layers per subscriber bandwidth, caches
// recent packets for NACK retransmit, and relays keyframe requests.
//
// Honest browser limits (never hidden):
// - Camera/mic/screen capture still uses the browser's getUserMedia /
//   getDisplayMedia permission APIs — there is no other way to reach
//   devices in a browser. That is capture, not WebRTC transport.
// - Encode/decode in-browser needs WebCodecs (VideoEncoder/VideoDecoder,
//   AudioEncoder/AudioDecoder + MediaStreamTrackProcessor). Chrome/Edge
//   support it; Safari support is partial/version-dependent; Firefox
//   support is incomplete. probeBrowserMedia() reports the real state —
//   when WebCodecs is absent, browser publish/subscribe of encoded media
//   is unavailable and must be shown as such, never faked. Native apps
//   use platform codecs and the same packet/SFU protocol over UDP.
// - WebSocket transport is TCP: head-of-line blocking under loss.
//   WebTransport (HTTP/3 datagrams) is preferred where available;
//   native/relay path is UDP. Congestion control here is AIMD on
//   receiver feedback, not a proven GCC/BBR equivalent.
// - Payload encryption is a seam (host supplies AES-GCM via WebCrypto /
//   native); transport confidentiality relies on WSS/TLS or the relay
//   token. This is not an audited E2EE design yet.

export type NovaTrackKind = "audio" | "video" | "screen" | "data";
export type NovaVideoCodec = "av1" | "vp9" | "h264" | "vp8";
export type NovaAudioCodec = "opus";
export type NovaCodec = NovaVideoCodec | NovaAudioCodec;

export const NOVA_PACKET_MAGIC = 0x4e564d31; // "NVM1"
export const NOVA_PACKET_VERSION = 1;
export const NOVA_PACKET_HEADER_BYTES = 32;
export const NOVA_MAX_PACKET_BYTES = 65_536;
export const NOVA_DEFAULT_MTU = 1_200;

const KIND_CODE: Record<NovaTrackKind, number> = { audio: 1, video: 2, screen: 3, data: 4 };
const CODE_KIND: Record<number, NovaTrackKind> = { 1: "audio", 2: "video", 3: "screen", 4: "data" };

export interface NovaPacket {
  kind: NovaTrackKind;
  trackId: number;
  participantId: number;
  sequence: number;
  timestampMs: number;
  layer: number; // simulcast layer 0=lowest
  keyframe: boolean;
  fragmentIndex: number;
  fragmentCount: number;
  payload: Uint8Array;
}

/** Encode one Nova packet. Throws on out-of-range fields — a malformed
 *  packet must never reach the wire as if it were real media. */
export function encodeNovaPacket(p: NovaPacket): Uint8Array {
  if (!CODE_KIND[KIND_CODE[p.kind]]) throw new Error("nova-media: bad kind");
  for (const [name, v] of [["trackId", p.trackId], ["participantId", p.participantId],
      ["sequence", p.sequence], ["timestampMs", p.timestampMs]] as const)
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new Error(`nova-media: bad ${name}`);
  if (!Number.isInteger(p.layer) || p.layer < 0 || p.layer > 15) throw new Error("nova-media: bad layer");
  if (!Number.isInteger(p.fragmentCount) || p.fragmentCount < 1 || p.fragmentCount > 4096
      || !Number.isInteger(p.fragmentIndex) || p.fragmentIndex < 0 || p.fragmentIndex >= p.fragmentCount)
    throw new Error("nova-media: bad fragment");
  if (!(p.payload instanceof Uint8Array) || p.payload.length > NOVA_MAX_PACKET_BYTES - NOVA_PACKET_HEADER_BYTES)
    throw new Error("nova-media: payload too large");
  const out = new Uint8Array(NOVA_PACKET_HEADER_BYTES + p.payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, NOVA_PACKET_MAGIC);
  dv.setUint8(4, NOVA_PACKET_VERSION);
  dv.setUint8(5, KIND_CODE[p.kind]);
  dv.setUint8(6, (p.keyframe ? 1 : 0) | (p.fragmentCount > 1 ? 2 : 0));
  dv.setUint8(7, p.layer);
  dv.setUint32(8, p.trackId);
  dv.setUint32(12, p.participantId);
  dv.setUint32(16, p.sequence);
  dv.setUint32(20, p.timestampMs);
  dv.setUint16(24, p.fragmentIndex);
  dv.setUint16(26, p.fragmentCount);
  dv.setUint32(28, p.payload.length);
  out.set(p.payload, NOVA_PACKET_HEADER_BYTES);
  return out;
}

/** Decode + validate one Nova packet. Returns null on any malformation. */
export function decodeNovaPacket(buf: Uint8Array): NovaPacket | null {
  if (!(buf instanceof Uint8Array) || buf.length < NOVA_PACKET_HEADER_BYTES
      || buf.length > NOVA_MAX_PACKET_BYTES) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0) !== NOVA_PACKET_MAGIC || dv.getUint8(4) !== NOVA_PACKET_VERSION) return null;
  const kind = CODE_KIND[dv.getUint8(5)];
  if (!kind) return null;
  const flags = dv.getUint8(6);
  const layer = dv.getUint8(7);
  if (layer > 15) return null;
  const fragmentIndex = dv.getUint16(24);
  const fragmentCount = dv.getUint16(26);
  const payloadLength = dv.getUint32(28);
  if (fragmentCount < 1 || fragmentCount > 4096 || fragmentIndex >= fragmentCount) return null;
  if (payloadLength !== buf.length - NOVA_PACKET_HEADER_BYTES) return null;
  return {
    kind, layer, keyframe: (flags & 1) !== 0,
    trackId: dv.getUint32(8), participantId: dv.getUint32(12),
    sequence: dv.getUint32(16), timestampMs: dv.getUint32(20),
    fragmentIndex, fragmentCount,
    payload: buf.slice(NOVA_PACKET_HEADER_BYTES),
  };
}

/** Split an encoded frame into MTU-sized Nova packets. */
export function fragmentFrame(base: Omit<NovaPacket, "fragmentIndex" | "fragmentCount" | "payload">,
    frame: Uint8Array, mtu = NOVA_DEFAULT_MTU): NovaPacket[] {
  if (!(frame instanceof Uint8Array)) throw new Error("nova-media: frame must be bytes");
  const chunk = Math.max(64, Math.min(mtu, NOVA_MAX_PACKET_BYTES) - NOVA_PACKET_HEADER_BYTES);
  const count = Math.max(1, Math.ceil(frame.length / chunk));
  if (count > 4096) throw new Error("nova-media: frame too large to fragment");
  const out: NovaPacket[] = [];
  for (let i = 0; i < count; i++)
    out.push({ ...base, fragmentIndex: i, fragmentCount: count,
      payload: frame.slice(i * chunk, (i + 1) * chunk) });
  return out;
}

/** Reassemble fragmented frames; incomplete frames expire, never emit partial. */
export class NovaFrameReassembler {
  private frames = new Map<string, { parts: (Uint8Array | null)[]; got: number; atMs: number }>();
  completed = 0; droppedExpired = 0; droppedDuplicate = 0;
  constructor(private maxFrames = 128, private ttlMs = 2000) {}
  push(p: NovaPacket, nowMs: number): Uint8Array | null {
    for (const [k, f] of this.frames)
      if (nowMs - f.atMs > this.ttlMs) { this.frames.delete(k); this.droppedExpired++; }
    if (p.fragmentCount === 1) { this.completed++; return p.payload; }
    const key = `${p.trackId}:${p.sequence}:${p.layer}`;
    let f = this.frames.get(key);
    if (!f) {
      if (this.frames.size >= this.maxFrames) return null;
      f = { parts: new Array(p.fragmentCount).fill(null), got: 0, atMs: nowMs };
      this.frames.set(key, f);
    }
    if (f.parts.length !== p.fragmentCount) return null;
    if (f.parts[p.fragmentIndex]) { this.droppedDuplicate++; return null; }
    f.parts[p.fragmentIndex] = p.payload; f.got++;
    if (f.got < p.fragmentCount) return null;
    this.frames.delete(key); this.completed++;
    const total = f.parts.reduce((n, x) => n + (x?.length ?? 0), 0);
    const out = new Uint8Array(total); let o = 0;
    for (const part of f.parts) { out.set(part!, o); o += part!.length; }
    return out;
  }
}

// ---- Codec negotiation -------------------------------------------------

export interface CodecOffer { kind: NovaTrackKind; codecs: NovaCodec[]; }
const VIDEO_PREFERENCE: NovaVideoCodec[] = ["av1", "vp9", "h264", "vp8"];
/** Pick the best common codec. Screen prefers h264/vp9 (text legibility +
 *  hardware paths); camera prefers av1/vp9 efficiency. Null = no common
 *  codec, publish must be refused honestly. */
export function negotiateCodec(kind: NovaTrackKind, publisher: NovaCodec[],
    subscriber: NovaCodec[]): NovaCodec | null {
  if (kind === "audio") return publisher.includes("opus") && subscriber.includes("opus") ? "opus" : null;
  if (kind === "data") return null;
  const pref = kind === "screen" ? (["h264", "vp9", "av1", "vp8"] as NovaVideoCodec[]) : VIDEO_PREFERENCE;
  for (const c of pref) if (publisher.includes(c) && subscriber.includes(c)) return c;
  return null;
}

// ---- SFU room ----------------------------------------------------------

export interface NovaTrack {
  trackId: number; participantId: number; kind: NovaTrackKind;
  codec: NovaCodec | null; layers: number; // simulcast layer count, 1 = single
  muted: boolean;
}
export interface NovaParticipant { participantId: number; identity: string; joinedAtMs: number; }
export interface NovaDelivery { toParticipantId: number; packet: NovaPacket; }
export interface NovaRoomStats {
  participants: number; tracks: number; packetsForwarded: number;
  bytesForwarded: number; packetsDropped: number; retransmits: number;
  keyframeRequests: number; dataMessages: number;
}

interface Subscription { maxLayer: number; bandwidthKbps: number; }

/** Layer a subscriber should receive given bandwidth. Layer bitrates are
 *  estimates the publisher declares; unknown => lowest layer only. */
export function selectLayer(layerBitratesKbps: number[], bandwidthKbps: number, maxLayer: number): number {
  if (!layerBitratesKbps.length) return 0;
  let chosen = 0;
  for (let i = 0; i < layerBitratesKbps.length; i++)
    if (layerBitratesKbps[i] <= bandwidthKbps) chosen = i;
  return Math.min(chosen, Math.max(0, maxLayer), layerBitratesKbps.length - 1);
}

/** Nova SFU room: publish/subscribe/forward. Transport-agnostic — the host
 *  feeds decoded NovaPackets in and sends NovaDelivery[] out over its
 *  WebSocket/WebTransport/UDP sockets. No transcoding: subscribers get
 *  the publisher's encoded packets (simulcast layer selected), exactly
 *  like an SFU should; codec mismatch is refused at subscribe time. */
export class NovaSfuRoom {
  readonly roomId: string;
  private participants = new Map<number, NovaParticipant>();
  private tracks = new Map<number, NovaTrack>();
  private layerBitrates = new Map<number, number[]>();
  private subscriptions = new Map<string, Subscription>(); // `${sub}:${track}`
  private retransmitCache = new Map<string, NovaPacket>(); // `${track}:${seq}:${frag}:${layer}`
  private dataSeen = new Set<string>();
  private stats: NovaRoomStats = { participants: 0, tracks: 0, packetsForwarded: 0,
    bytesForwarded: 0, packetsDropped: 0, retransmits: 0, keyframeRequests: 0, dataMessages: 0 };
  constructor(roomId: string, private opts: { maxParticipants?: number; retransmitCacheSize?: number } = {}) {
    if (!roomId || roomId.length > 128) throw new Error("nova-media: bad roomId");
    this.roomId = roomId;
  }
  join(participantId: number, identity: string, nowMs: number): { ok: boolean; reason?: string } {
    if (!Number.isInteger(participantId) || participantId <= 0 || !identity || identity.length > 128)
      return { ok: false, reason: "invalid_participant" };
    if (this.participants.has(participantId)) return { ok: false, reason: "already_joined" };
    if (this.participants.size >= (this.opts.maxParticipants ?? 500))
      return { ok: false, reason: "room_full" };
    this.participants.set(participantId, { participantId, identity, joinedAtMs: nowMs });
    return { ok: true };
  }
  leave(participantId: number): void {
    this.participants.delete(participantId);
    for (const [id, t] of this.tracks) if (t.participantId === participantId) this.unpublish(id);
    for (const k of [...this.subscriptions.keys()])
      if (k.startsWith(`${participantId}:`)) this.subscriptions.delete(k);
  }
  publish(track: NovaTrack, layerBitratesKbps: number[] = []): { ok: boolean; reason?: string } {
    if (!this.participants.has(track.participantId)) return { ok: false, reason: "not_joined" };
    if (this.tracks.has(track.trackId)) return { ok: false, reason: "track_exists" };
    if (!Number.isInteger(track.layers) || track.layers < 1 || track.layers > 4)
      return { ok: false, reason: "invalid_layers" };
    if (track.kind !== "data" && !track.codec) return { ok: false, reason: "codec_required" };
    this.tracks.set(track.trackId, { ...track });
    this.layerBitrates.set(track.trackId,
      layerBitratesKbps.length ? layerBitratesKbps.slice(0, track.layers) : [0]);
    return { ok: true };
  }
  unpublish(trackId: number): void {
    this.tracks.delete(trackId); this.layerBitrates.delete(trackId);
    // Stale packets must never retransmit after the track is gone.
    for (const k of [...this.retransmitCache.keys()])
      if (k.startsWith(`${trackId}:`)) this.retransmitCache.delete(k);
    for (const k of [...this.subscriptions.keys()])
      if (k.endsWith(`:${trackId}`)) this.subscriptions.delete(k);
  }
  setMuted(trackId: number, muted: boolean): boolean {
    const t = this.tracks.get(trackId); if (!t) return false; t.muted = muted; return true;
  }
  subscribe(subscriberId: number, trackId: number,
      opts: { codecs: NovaCodec[]; maxLayer?: number; bandwidthKbps?: number }):
      { ok: boolean; reason?: string; codec?: NovaCodec | null } {
    const track = this.tracks.get(trackId);
    if (!this.participants.has(subscriberId)) return { ok: false, reason: "not_joined" };
    if (!track) return { ok: false, reason: "unknown_track" };
    if (track.participantId === subscriberId) return { ok: false, reason: "own_track" };
    let codec: NovaCodec | null = null;
    if (track.kind !== "data") {
      codec = negotiateCodec(track.kind, track.codec ? [track.codec] : [], opts.codecs);
      if (!codec) return { ok: false, reason: "no_common_codec" };
    }
    this.subscriptions.set(`${subscriberId}:${trackId}`, {
      maxLayer: opts.maxLayer ?? track.layers - 1,
      bandwidthKbps: opts.bandwidthKbps ?? Number.POSITIVE_INFINITY,
    });
    return { ok: true, codec };
  }
  unsubscribe(subscriberId: number, trackId: number): void {
    this.subscriptions.delete(`${subscriberId}:${trackId}`);
  }
  /** Update a subscriber's measured bandwidth (receiver feedback). */
  setSubscriberBandwidth(subscriberId: number, trackId: number, kbps: number): void {
    const s = this.subscriptions.get(`${subscriberId}:${trackId}`);
    if (s && Number.isFinite(kbps) && kbps > 0) s.bandwidthKbps = kbps;
  }
  /** Forward one published packet to subscribed participants whose
   *  selected simulcast layer matches. Returns deliveries to send. */
  forward(packet: NovaPacket): NovaDelivery[] {
    const track = this.tracks.get(packet.trackId);
    if (!track || track.participantId !== packet.participantId || track.kind !== packet.kind
        || track.muted || packet.layer >= track.layers) {
      this.stats.packetsDropped++; return [];
    }
    const cacheKey = `${packet.trackId}:${packet.sequence}:${packet.fragmentIndex}:${packet.layer}`;
    this.retransmitCache.set(cacheKey, packet);
    const cap = this.opts.retransmitCacheSize ?? 4096;
    while (this.retransmitCache.size > cap)
      this.retransmitCache.delete(this.retransmitCache.keys().next().value as string);
    const deliveries: NovaDelivery[] = [];
    for (const [key, sub] of this.subscriptions) {
      const [subId, trackId] = key.split(":").map(Number);
      if (trackId !== packet.trackId) continue;
      const wanted = selectLayer(this.layerBitrates.get(packet.trackId) ?? [0],
        sub.bandwidthKbps, sub.maxLayer);
      if (packet.layer !== wanted) continue;
      deliveries.push({ toParticipantId: subId, packet });
      this.stats.packetsForwarded++;
      this.stats.bytesForwarded += packet.payload.length + NOVA_PACKET_HEADER_BYTES;
    }
    return deliveries;
  }
  /** NACK: return cached packets for retransmit, missing ones counted.
   *  When `layer` is given, only that simulcast layer is returned — a
   *  subscriber decoding one layer must never receive the other layers'
   *  fragments (found 2027-01-01: one seq NACK returned all 3 layers).
   *  Omitting `layer` keeps the legacy all-layers behavior for callers
   *  that genuinely need every layer; per-subscriber hosts should use
   *  nackForSubscriber(), which derives the layer from the subscription. */
  nack(trackId: number, sequences: number[], layer?: number):
      { packets: NovaPacket[]; missing: number } {
    const packets: NovaPacket[] = []; let missing = 0;
    const layerOk = layer === undefined || (Number.isInteger(layer) && layer >= 0);
    for (const seq of [...new Set(sequences.slice(0, 256))]) {
      const found: NovaPacket[] = [];
      if (layerOk)
        for (const [k, p] of this.retransmitCache)
          if (k.startsWith(`${trackId}:${seq}:`)
              && (layer === undefined || p.layer === layer)) found.push(p);
      if (!found.length) { missing++; continue; }
      found.sort((a, b) => a.layer - b.layer || a.fragmentIndex - b.fragmentIndex);
      packets.push(...found);
    }
    this.stats.retransmits += packets.length;
    return { packets, missing };
  }
  /** NACK on behalf of one subscriber: retransmits only the simulcast
   *  layer that subscriber is currently selected to receive (same
   *  selectLayer rule as forward()). Unknown subscription => every
   *  sequence counts missing and nothing is sent — never fall back to
   *  all layers for a subscriber we cannot place. */
  nackForSubscriber(subscriberId: number, trackId: number, sequences: number[]):
      { packets: NovaPacket[]; missing: number; layer: number | null } {
    const sub = this.subscriptions.get(`${subscriberId}:${trackId}`);
    if (!sub) return { packets: [], missing: Math.min(sequences.length, 256), layer: null };
    const layer = selectLayer(this.layerBitrates.get(trackId) ?? [0],
      sub.bandwidthKbps, sub.maxLayer);
    return { ...this.nack(trackId, sequences, layer), layer };
  }
  /** Keyframe request (PLI equivalent): returns publisher to notify. */
  requestKeyframe(trackId: number): number | null {
    const t = this.tracks.get(trackId);
    if (!t) return null;
    this.stats.keyframeRequests++;
    return t.participantId;
  }
  /** Data channel: reliable messages deduped by (sender, seq); unreliable
   *  forwarded as-is. Delivered to every other participant. */
  sendData(fromParticipantId: number, seq: number, payload: Uint8Array,
      reliable: boolean): NovaDelivery[] {
    if (!this.participants.has(fromParticipantId) || payload.length > 65_536) return [];
    const key = `${fromParticipantId}:${seq}`;
    if (reliable) {
      if (this.dataSeen.has(key)) return [];
      this.dataSeen.add(key);
      if (this.dataSeen.size > 65_536) this.dataSeen.clear();
    }
    this.stats.dataMessages++;
    const packet: NovaPacket = { kind: "data", trackId: 0, participantId: fromParticipantId,
      sequence: seq, timestampMs: 0, layer: 0, keyframe: false,
      fragmentIndex: 0, fragmentCount: 1, payload };
    return [...this.participants.keys()]
      .filter((id) => id !== fromParticipantId)
      .map((id) => ({ toParticipantId: id, packet }));
  }
  listParticipants(): NovaParticipant[] { return [...this.participants.values()]; }
  listTracks(): NovaTrack[] { return [...this.tracks.values()].map((t) => ({ ...t })); }
  roomStats(): NovaRoomStats {
    return { ...this.stats, participants: this.participants.size, tracks: this.tracks.size };
  }
}

// ---- Signaling (own protocol, no SDP/ICE) ------------------------------

export type NovaSignalType = "join" | "publish" | "unpublish" | "subscribe"
  | "unsubscribe" | "mute" | "keyframe" | "nack" | "feedback" | "data" | "leave" | "ping";
export interface NovaSignal { type: NovaSignalType; roomId: string; participantId: number;
  [k: string]: unknown; }

const SIGNAL_TYPES: NovaSignalType[] = ["join", "publish", "unpublish", "subscribe",
  "unsubscribe", "mute", "keyframe", "nack", "feedback", "data", "leave", "ping"];
/** Validate one signaling message. Host authenticates the participant
 *  (session/token) before applying; this only proves shape. */
export function validateNovaSignal(m: unknown): NovaSignal | null {
  if (!m || typeof m !== "object") return null;
  const o = m as Record<string, unknown>;
  if (typeof o.type !== "string" || !SIGNAL_TYPES.includes(o.type as NovaSignalType)) return null;
  if (typeof o.roomId !== "string" || !o.roomId || o.roomId.length > 128) return null;
  if (!Number.isInteger(o.participantId) || (o.participantId as number) <= 0) return null;
  return o as NovaSignal;
}

// ---- Relay (own TURN replacement) ---------------------------------------

export interface NovaRelayAllocation {
  allocationId: string; participantId: number; expiresAtMs: number;
  permittedPeers: Set<number>; channels: Map<number, number>; // channel -> peer
  bytesRelayed: number; quotaBytes: number;
}
/** Nova Relay allocation manager: ephemeral, token-issued by host after
 *  auth+consent, peer-permissioned, channel-bound, quota-bounded, expiring.
 *  The UDP server adapter (relay-server export) moves the bytes; this
 *  core decides who may relay to whom. Replaces TURN for Nova transport. */
export class NovaRelay {
  private allocations = new Map<string, NovaRelayAllocation>();
  constructor(private opts: { ttlMs?: number; quotaBytes?: number } = {}) {}
  allocate(allocationId: string, participantId: number, nowMs: number):
      { ok: boolean; reason?: string; allocation?: NovaRelayAllocation } {
    if (!allocationId || allocationId.length > 128 || !Number.isInteger(participantId) || participantId <= 0)
      return { ok: false, reason: "invalid_allocation" };
    if (this.allocations.has(allocationId)) return { ok: false, reason: "allocation_exists" };
    const allocation: NovaRelayAllocation = {
      allocationId, participantId,
      expiresAtMs: nowMs + (this.opts.ttlMs ?? 10 * 60_000),
      permittedPeers: new Set(), channels: new Map(),
      bytesRelayed: 0, quotaBytes: this.opts.quotaBytes ?? 512 * 1024 * 1024,
    };
    this.allocations.set(allocationId, allocation);
    return { ok: true, allocation };
  }
  refresh(allocationId: string, nowMs: number): boolean {
    const a = this.live(allocationId, nowMs); if (!a) return false;
    a.expiresAtMs = nowMs + (this.opts.ttlMs ?? 10 * 60_000); return true;
  }
  permit(allocationId: string, peerId: number, nowMs: number): boolean {
    const a = this.live(allocationId, nowMs); if (!a) return false;
    a.permittedPeers.add(peerId); return true;
  }
  bindChannel(allocationId: string, channel: number, peerId: number, nowMs: number): boolean {
    const a = this.live(allocationId, nowMs);
    if (!a || !Number.isInteger(channel) || channel < 0x4000 || channel > 0x7fff) return false;
    if (!a.permittedPeers.has(peerId)) return false;
    a.channels.set(channel, peerId); return true;
  }
  /** Decide a relay send. Only permitted peers, live allocation, in quota. */
  relay(allocationId: string, peerId: number, bytes: number, nowMs: number):
      { ok: boolean; reason?: string } {
    const a = this.live(allocationId, nowMs);
    if (!a) return { ok: false, reason: "allocation_expired" };
    if (!a.permittedPeers.has(peerId)) return { ok: false, reason: "peer_not_permitted" };
    if (!Number.isInteger(bytes) || bytes <= 0 || a.bytesRelayed + bytes > a.quotaBytes)
      return { ok: false, reason: "quota_exceeded" };
    a.bytesRelayed += bytes;
    return { ok: true };
  }
  release(allocationId: string): void { this.allocations.delete(allocationId); }
  private live(allocationId: string, nowMs: number): NovaRelayAllocation | null {
    const a = this.allocations.get(allocationId);
    if (!a) return null;
    if (nowMs >= a.expiresAtMs) { this.allocations.delete(allocationId); return null; }
    return a;
  }
}

// ---- Browser capability probe (honest limits) ---------------------------

export interface BrowserMediaProbe {
  capture: boolean;          // getUserMedia present
  screenCapture: boolean;    // getDisplayMedia present
  webCodecsVideo: boolean;   // VideoEncoder + VideoDecoder
  webCodecsAudio: boolean;   // AudioEncoder + AudioDecoder
  trackProcessor: boolean;   // MediaStreamTrackProcessor
  webTransport: boolean;
  canPublishEncoded: boolean;
  canSubscribeEncoded: boolean;
  reason?: string;
}
/** Probe a browser-like global. Never assumes support: every flag is a
 *  real feature test. canPublishEncoded requires capture + WebCodecs +
 *  track processor; without them the UI must say unavailable. */
export function probeBrowserMedia(g: Record<string, unknown> =
    (typeof globalThis !== "undefined" ? globalThis as Record<string, unknown> : {})): BrowserMediaProbe {
  const nav = (g.navigator ?? {}) as Record<string, unknown>;
  const md = (nav.mediaDevices ?? {}) as Record<string, unknown>;
  const capture = typeof md.getUserMedia === "function";
  const screenCapture = typeof md.getDisplayMedia === "function";
  const webCodecsVideo = typeof g.VideoEncoder === "function" && typeof g.VideoDecoder === "function";
  const webCodecsAudio = typeof g.AudioEncoder === "function" && typeof g.AudioDecoder === "function";
  const trackProcessor = typeof g.MediaStreamTrackProcessor === "function";
  const webTransport = typeof g.WebTransport === "function";
  const canPublishEncoded = capture && webCodecsVideo && trackProcessor;
  const canSubscribeEncoded = webCodecsVideo;
  return { capture, screenCapture, webCodecsVideo, webCodecsAudio, trackProcessor,
    webTransport, canPublishEncoded, canSubscribeEncoded,
    ...(canPublishEncoded ? {} : { reason: "webcodecs_unavailable" }) };
}

/** Capability report for the SFU path, honest per surface. */
export function reportSfuCapabilities(probe: BrowserMediaProbe = probeBrowserMedia()) {
  return {
    sfu: true, signaling: "nova", relay: "nova-relay",
    webrtc: false, livekit: false,
    codecs: ["av1", "vp9", "h264", "vp8", "opus"] as NovaCodec[],
    simulcast: true, dataChannel: true, screenShare: probe.screenCapture,
    browserPublishEncoded: probe.canPublishEncoded,
    browserSubscribeEncoded: probe.canSubscribeEncoded,
    ...(probe.reason ? { browserReason: probe.reason } : {}),
  };
}
