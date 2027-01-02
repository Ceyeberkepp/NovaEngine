import { test } from "node:test";
import assert from "node:assert/strict";
import {
  encodeNovaPacket, decodeNovaPacket, fragmentFrame, NovaFrameReassembler,
  negotiateCodec, selectLayer, NovaSfuRoom, NovaRelay, validateNovaSignal,
  probeBrowserMedia, reportSfuCapabilities,
} from "../dist/index.js";

const pkt = (over = {}) => ({
  kind: "video", trackId: 10, participantId: 1, sequence: 1, timestampMs: 100,
  layer: 0, keyframe: true, fragmentIndex: 0, fragmentCount: 1,
  payload: new Uint8Array([1, 2, 3]), ...over,
});

test("packet encode/decode roundtrip + malformed refused", () => {
  const wire = encodeNovaPacket(pkt());
  const back = decodeNovaPacket(wire);
  assert.equal(back.kind, "video"); assert.equal(back.keyframe, true);
  assert.deepEqual([...back.payload], [1, 2, 3]);
  assert.equal(decodeNovaPacket(new Uint8Array([1, 2, 3])), null);
  const bad = wire.slice(); bad[0] = 0;
  assert.equal(decodeNovaPacket(bad), null);
  assert.throws(() => encodeNovaPacket(pkt({ layer: 99 })));
});

test("fragment + reassemble, incomplete never emits", () => {
  const frame = new Uint8Array(5000).map((_, i) => i % 251);
  const parts = fragmentFrame(
    { kind: "screen", trackId: 7, participantId: 2, sequence: 9, timestampMs: 0, layer: 1, keyframe: false },
    frame, 1200);
  assert.ok(parts.length > 1);
  const r = new NovaFrameReassembler();
  let out = null;
  for (const p of [...parts].reverse()) out = r.push(p, 1000) ?? out;
  assert.deepEqual([...out], [...frame]);
  const r2 = new NovaFrameReassembler();
  assert.equal(r2.push(parts[0], 0), null);
  assert.equal(r2.push(parts[1], 100000), null); // expired, no partial
});

test("codec negotiation honest", () => {
  assert.equal(negotiateCodec("video", ["vp8", "h264"], ["h264"]), "h264");
  assert.equal(negotiateCodec("screen", ["av1", "h264"], ["av1", "h264"]), "h264");
  assert.equal(negotiateCodec("audio", ["opus"], ["opus"]), "opus");
  assert.equal(negotiateCodec("video", ["vp8"], ["av1"]), null);
});

test("SFU publish/subscribe/forward simulcast + nack + keyframe + data", () => {
  const room = new NovaSfuRoom("room1");
  assert.equal(room.join(1, "alice", 0).ok, true);
  assert.equal(room.join(2, "bob", 0).ok, true);
  assert.equal(room.join(3, "carol", 0).ok, true);
  assert.equal(room.publish({ trackId: 10, participantId: 1, kind: "video",
    codec: "vp9", layers: 3, muted: false }, [200, 800, 2500]).ok, true);
  // bob: full bandwidth -> top layer; carol: 500kbps -> layer 0
  assert.equal(room.subscribe(2, 10, { codecs: ["vp9"] }).ok, true);
  assert.equal(room.subscribe(3, 10, { codecs: ["vp9"], bandwidthKbps: 500 }).ok, true);
  assert.equal(room.subscribe(2, 10, { codecs: ["av1"] }).ok, false); // no common codec path checked on re-subscribe shape
  room.subscribe(2, 10, { codecs: ["vp9"] });
  const top = room.forward(pkt({ layer: 2, sequence: 5 }));
  assert.deepEqual(top.map((d) => d.toParticipantId), [2]);
  const low = room.forward(pkt({ layer: 0, sequence: 6 }));
  assert.deepEqual(low.map((d) => d.toParticipantId), [3]);
  // muted + wrong publisher dropped
  room.setMuted(10, true);
  assert.equal(room.forward(pkt({ layer: 0, sequence: 7 })).length, 0);
  room.setMuted(10, false);
  assert.equal(room.forward(pkt({ participantId: 9, sequence: 8 })).length, 0);
  // nack retransmit from cache
  const nack = room.nack(10, [5, 999]);
  assert.equal(nack.packets.length, 1); assert.equal(nack.missing, 1);
  assert.equal(room.requestKeyframe(10), 1);
  // data reliable dedup
  const d1 = room.sendData(1, 1, new Uint8Array([9]), true);
  assert.equal(d1.length, 2);
  assert.equal(room.sendData(1, 1, new Uint8Array([9]), true).length, 0);
  assert.equal(selectLayer([200, 800, 2500], 1000, 2), 1);
  const stats = room.roomStats();
  assert.equal(stats.participants, 3); assert.ok(stats.packetsForwarded >= 2);
  room.leave(1);
  assert.equal(room.listTracks().length, 0);
});

test("relay allocation/permit/quota/expiry", () => {
  const relay = new NovaRelay({ ttlMs: 1000, quotaBytes: 100 });
  assert.equal(relay.allocate("a1", 1, 0).ok, true);
  assert.equal(relay.relay("a1", 2, 10, 0).ok, false); // not permitted
  assert.equal(relay.permit("a1", 2, 0), true);
  assert.equal(relay.bindChannel("a1", 0x4000, 2, 0), true);
  assert.equal(relay.relay("a1", 2, 60, 0).ok, true);
  assert.equal(relay.relay("a1", 2, 60, 0).ok, false); // quota
  assert.equal(relay.relay("a1", 2, 10, 2000).ok, false); // expired
});

test("signaling validation + browser probe honest", () => {
  assert.ok(validateNovaSignal({ type: "join", roomId: "r", participantId: 1 }));
  assert.equal(validateNovaSignal({ type: "offer", roomId: "r", participantId: 1 }), null); // no SDP
  const none = probeBrowserMedia({});
  assert.equal(none.canPublishEncoded, false);
  assert.equal(none.reason, "webcodecs_unavailable");
  const caps = reportSfuCapabilities(none);
  assert.equal(caps.webrtc, false); assert.equal(caps.livekit, false);
  assert.equal(caps.sfu, true); assert.equal(caps.browserPublishEncoded, false);
  const full = probeBrowserMedia({
    navigator: { mediaDevices: { getUserMedia() {}, getDisplayMedia() {} } },
    VideoEncoder: function () {}, VideoDecoder: function () {},
    AudioEncoder: function () {}, AudioDecoder: function () {},
    MediaStreamTrackProcessor: function () {}, WebTransport: function () {},
  });
  assert.equal(full.canPublishEncoded, true);
});

test("nack is layer-filtered; per-subscriber nack follows selected layer", () => {
  const room = new NovaSfuRoom("nack-room");
  room.join(1, "pub", 0); room.join(2, "low", 0); room.join(3, "high", 0);
  room.publish({ trackId: 10, participantId: 1, kind: "screen", codec: "h264", layers: 3, muted: false }, [200, 800, 2500]);
  room.subscribe(2, 10, { codecs: ["h264"], bandwidthKbps: 300 });
  room.subscribe(3, 10, { codecs: ["h264"], bandwidthKbps: 5000 });
  const frags = [2, 5, 11];
  for (let layer = 0; layer < 3; layer++)
    for (let f = 0; f < frags[layer]; f++)
      room.forward({ kind: "screen", trackId: 10, participantId: 1, sequence: 5, timestampMs: 0,
        layer, keyframe: f === 0, fragmentIndex: f, fragmentCount: frags[layer],
        payload: new Uint8Array([layer, f]) });
  assert.equal(room.nack(10, [5]).packets.length, 18); // legacy all-layers
  assert.equal(room.nack(10, [5], 0).packets.length, 2);
  assert.equal(room.nack(10, [5], 2).packets.length, 11);
  assert.ok(room.nack(10, [5], 1).packets.every((p) => p.layer === 1));
  const low = room.nackForSubscriber(2, 10, [5]);
  assert.equal(low.layer, 0); assert.equal(low.packets.length, 2);
  const high = room.nackForSubscriber(3, 10, [5, 999]);
  assert.equal(high.layer, 2); assert.equal(high.packets.length, 11); assert.equal(high.missing, 1);
  const unk = room.nackForSubscriber(99, 10, [5]);
  assert.equal(unk.layer, null); assert.equal(unk.packets.length, 0);
  assert.equal(room.nack(10, [5, 5], 0).packets.length, 2);
  room.unpublish(10);
  assert.equal(room.nack(10, [5]).packets.length, 0);
});
