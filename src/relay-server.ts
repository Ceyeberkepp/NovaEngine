// Nova Relay UDP server (Node only; import via "@cyverax/nova-engine/relay-server").
// Own TURN replacement: clients allocate with a host-issued token, permit
// peers, then send Nova packets; the relay forwards only permitted,
// in-quota, unexpired traffic. Control messages are JSON datagrams
// prefixed "NVC1"; media datagrams are raw Nova packets (NVM1) prefixed
// with allocation id length+bytes so the relay can authorize the sender.
// Honest limits: single-process, no clustering, token auth is host-issued
// opaque compare (host must issue unguessable tokens + TLS signaling).
import { createSocket, type Socket } from "node:dgram";
import { NovaRelay, decodeNovaPacket } from "./sfu.js";

export interface NovaRelayServer {
  port: number;
  close(): Promise<void>;
  relay: NovaRelay;
}

export async function startNovaRelayServer(opts: {
  port?: number; host?: string;
  /** Return participantId for a valid host-issued token, else null. */
  authenticate: (token: string) => number | null;
  ttlMs?: number; quotaBytes?: number;
}): Promise<NovaRelayServer> {
  const relay = new NovaRelay({ ttlMs: opts.ttlMs, quotaBytes: opts.quotaBytes });
  const peers = new Map<number, { address: string; port: number }>(); // participant -> endpoint
  const socket: Socket = createSocket("udp4");
  socket.on("message", (msg, rinfo) => {
    const now = Date.now();
    if (msg.length > 4 && msg.subarray(0, 4).toString() === "NVC1") {
      let cmd: Record<string, unknown>;
      try { cmd = JSON.parse(msg.subarray(4).toString()); } catch { return; }
      const participantId = typeof cmd.token === "string" ? opts.authenticate(cmd.token) : null;
      if (!participantId) return;
      peers.set(participantId, { address: rinfo.address, port: rinfo.port });
      const allocationId = String(cmd.allocationId ?? "");
      if (cmd.op === "allocate") relay.allocate(allocationId, participantId, now);
      else if (cmd.op === "permit" && Number.isInteger(cmd.peerId))
        relay.permit(allocationId, cmd.peerId as number, now);
      else if (cmd.op === "refresh") relay.refresh(allocationId, now);
      else if (cmd.op === "release") relay.release(allocationId);
      return;
    }
    // Media: [allocIdLen u8][allocId][peerId u32][nova packet]
    if (msg.length < 1) return;
    const idLen = msg[0];
    if (msg.length < 1 + idLen + 4) return;
    const allocationId = msg.subarray(1, 1 + idLen).toString();
    const peerId = msg.readUInt32BE(1 + idLen);
    const packet = msg.subarray(1 + idLen + 4);
    if (!decodeNovaPacket(new Uint8Array(packet))) return;
    const decision = relay.relay(allocationId, peerId, packet.length, now);
    if (!decision.ok) return;
    const dest = peers.get(peerId);
    if (!dest) return;
    socket.send(packet, dest.port, dest.address);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(opts.port ?? 3478, opts.host ?? "0.0.0.0", resolve);
  });
  const address = socket.address();
  return {
    port: typeof address === "object" && address ? address.port : (opts.port ?? 3478),
    relay,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}
