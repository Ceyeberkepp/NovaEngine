// Nova Engine agentic AI — disk buffering (Gustavo 2027-01-01: use the
// hard drive so app + AI run together on tight hosts).
//
// Three real, file-backed mechanisms, zero dependencies:
//  - DiskSpillStore: context/KV spill. Large conversation context and
//    intermediate agent state live as files on disk with a small in-RAM
//    index + LRU value cache; RAM holds only the hot set.
//  - DiskQueue: queue spill. Agent/workflow jobs that cannot run now
//    (memory pressure, sidecar busy, awaiting approval) are appended to
//    a durable JSONL queue and survive process restart.
//  - Model paging is the OS's job via mmap (see buildLlamaCppArgs);
//    this module provides the spill directory layout + size accounting
//    so hosts can report honest disk usage.
//
// Safety: keys are hashed before touching the filesystem (no path
// traversal from tenant/tool input), every store is byte-capped with
// oldest-first eviction, and values are JSON only. Not for Nexus
// Workspace/NovaNexus (own engine, untouched).
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
         renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function keyFile(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex") + ".json";
}

export interface SpillStats {
  entries: number;
  bytesOnDisk: number;
  ramCachedEntries: number;
  ramCachedBytes: number;
  evictions: number;
}

/** File-backed KV/context spill with a bounded RAM LRU in front. */
export class DiskSpillStore {
  private ram = new Map<string, { value: unknown; bytes: number }>();
  private ramBytes = 0;
  private evictions = 0;
  private readonly maxDiskBytes: number;
  private readonly maxRamBytes: number;
  private readonly maxValueBytes: number;

  constructor(private dir: string,
              opts: { maxDiskBytes?: number; maxRamBytes?: number; maxValueBytes?: number } = {}) {
    this.maxDiskBytes = opts.maxDiskBytes ?? 512 * 1024 * 1024;
    this.maxRamBytes = opts.maxRamBytes ?? 16 * 1024 * 1024;
    this.maxValueBytes = opts.maxValueBytes ?? 8 * 1024 * 1024;
    mkdirSync(dir, { recursive: true });
  }

  put(key: string, value: unknown): { ok: boolean; reason: string; bytes: number } {
    let json: string;
    try { json = JSON.stringify({ key, value, tsMs: Date.now() }); }
    catch { return { ok: false, reason: "value is not JSON-serializable", bytes: 0 }; }
    const bytes = Buffer.byteLength(json, "utf8");
    if (bytes > this.maxValueBytes)
      return { ok: false, reason: `value ${bytes}B exceeds maxValueBytes ${this.maxValueBytes}`, bytes };
    if (bytes > this.maxDiskBytes)
      return { ok: false, reason: "value exceeds total disk spill budget", bytes };
    const tmp = join(this.dir, keyFile(key) + ".tmp");
    writeFileSync(tmp, json, "utf8");
    renameSync(tmp, join(this.dir, keyFile(key))); // atomic replace
    this.cacheRam(key, value, bytes);
    this.evictDiskIfNeeded(keyFile(key));
    return { ok: true, reason: "stored", bytes };
  }

  get<T = unknown>(key: string): T | null {
    const hit = this.ram.get(key);
    if (hit) { // LRU touch
      this.ram.delete(key); this.ram.set(key, hit);
      return hit.value as T;
    }
    const path = join(this.dir, keyFile(key));
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { key: string; value: T };
      if (parsed.key !== key) return null; // hash collision / tamper: fail closed
      this.cacheRam(key, parsed.value, statSync(path).size);
      return parsed.value;
    } catch { return null; }
  }

  has(key: string): boolean {
    return this.ram.has(key) || existsSync(join(this.dir, keyFile(key)));
  }

  delete(key: string): boolean {
    const hit = this.ram.get(key);
    if (hit) { this.ramBytes -= hit.bytes; this.ram.delete(key); }
    const path = join(this.dir, keyFile(key));
    if (!existsSync(path)) return false;
    rmSync(path, { force: true });
    return true;
  }

  stats(): SpillStats {
    let entries = 0, bytesOnDisk = 0;
    try {
      for (const name of readdirSync(this.dir)) {
        if (!name.endsWith(".json")) continue;
        entries++; bytesOnDisk += statSync(join(this.dir, name)).size;
      }
    } catch { /* dir removed under us: report zeros, do not throw */ }
    return { entries, bytesOnDisk, ramCachedEntries: this.ram.size,
             ramCachedBytes: this.ramBytes, evictions: this.evictions };
  }

  private cacheRam(key: string, value: unknown, bytes: number): void {
    const old = this.ram.get(key);
    if (old) { this.ramBytes -= old.bytes; this.ram.delete(key); }
    if (bytes > this.maxRamBytes) return; // disk-only, by design
    this.ram.set(key, { value, bytes });
    this.ramBytes += bytes;
    while (this.ramBytes > this.maxRamBytes && this.ram.size > 1) {
      const [lruKey, lru] = this.ram.entries().next().value as [string, { bytes: number }];
      this.ram.delete(lruKey); this.ramBytes -= lru.bytes; this.evictions++;
    }
  }

  private evictDiskIfNeeded(keepFile: string): void {
    let files: { name: string; size: number; mtimeMs: number }[] = [];
    try {
      files = readdirSync(this.dir).filter((n) => n.endsWith(".json"))
        .map((name) => { const s = statSync(join(this.dir, name));
                         return { name, size: s.size, mtimeMs: s.mtimeMs }; });
    } catch { return; }
    let total = files.reduce((a, f) => a + f.size, 0);
    files.sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first
    for (const f of files) {
      if (total <= this.maxDiskBytes) break;
      if (f.name === keepFile) continue;
      rmSync(join(this.dir, f.name), { force: true });
      total -= f.size; this.evictions++;
    }
  }
}

// ------------------------------------------------------------- disk queue

export interface QueuedJob<T = unknown> {
  id: string;
  enqueuedAtMs: number;
  payload: T;
}

/** Durable FIFO queue spill: append-only JSONL + ack offsets, so jobs
 *  queued under memory pressure or awaiting approval survive restart.
 *  A job is removed only by ack(); un-acked jobs redeliver after a
 *  crash (at-least-once — handlers must be idempotent, stated plainly). */
export class DiskQueue<T = unknown> {
  private readonly file: string;
  private readonly ackFile: string;
  private readonly maxBytes: number;
  private seq = 0;

  constructor(dir: string, opts: { maxBytes?: number } = {}) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "queue.jsonl");
    this.ackFile = join(dir, "queue.acked.json");
    this.maxBytes = opts.maxBytes ?? 256 * 1024 * 1024;
  }

  enqueue(payload: T, id?: string): { ok: boolean; reason: string; job: QueuedJob<T> | null } {
    const job: QueuedJob<T> = {
      id: id ?? `job-${Date.now()}-${++this.seq}`,
      enqueuedAtMs: Date.now(), payload,
    };
    let line: string;
    try { line = JSON.stringify(job) + "\n"; }
    catch { return { ok: false, reason: "payload is not JSON-serializable", job: null }; }
    const current = existsSync(this.file) ? statSync(this.file).size : 0;
    if (current + Buffer.byteLength(line) > this.maxBytes)
      return { ok: false, reason: "disk queue full (maxBytes); job NOT queued", job: null };
    appendFileSync(this.file, line, "utf8");
    return { ok: true, reason: "queued", job };
  }

  /** All un-acked jobs in FIFO order. Corrupt lines are skipped and
   *  counted, never silently treated as jobs. */
  pending(): { jobs: QueuedJob<T>[]; corruptLines: number } {
    if (!existsSync(this.file)) return { jobs: [], corruptLines: 0 };
    const acked = this.ackedIds();
    const jobs: QueuedJob<T>[] = [];
    let corruptLines = 0;
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const job = JSON.parse(line) as QueuedJob<T>;
        if (typeof job.id !== "string") { corruptLines++; continue; }
        if (!acked.has(job.id)) jobs.push(job);
      } catch { corruptLines++; }
    }
    return { jobs, corruptLines };
  }

  ack(id: string): void {
    const acked = this.ackedIds();
    acked.add(id);
    writeFileSync(this.ackFile, JSON.stringify([...acked]), "utf8");
    this.compactIfNeeded(acked);
  }

  stats(): { pending: number; bytesOnDisk: number; corruptLines: number } {
    const { jobs, corruptLines } = this.pending();
    return { pending: jobs.length, corruptLines,
             bytesOnDisk: existsSync(this.file) ? statSync(this.file).size : 0 };
  }

  private ackedIds(): Set<string> {
    try {
      const parsed = JSON.parse(readFileSync(this.ackFile, "utf8")) as unknown;
      return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
    } catch { return new Set(); }
  }

  /** Rewrite the queue without acked jobs once acks dominate, so the
   *  file cannot grow forever on a long-lived host. */
  private compactIfNeeded(acked: Set<string>): void {
    if (!existsSync(this.file) || acked.size < 100) return;
    const { jobs } = this.pending();
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, jobs.map((j) => JSON.stringify(j)).join("\n") + (jobs.length ? "\n" : ""), "utf8");
    renameSync(tmp, this.file);
    writeFileSync(this.ackFile, "[]", "utf8");
  }
}

/** Standard spill layout under one host-chosen root, so every app puts
 *  context, queue and prompt-cache in the same predictable place. */
export function spillLayout(rootDir: string): {
  root: string; contextDir: string; queueDir: string; promptCacheDir: string;
} {
  const layout = { root: rootDir, contextDir: join(rootDir, "context"),
                   queueDir: join(rootDir, "queue"),
                   promptCacheDir: join(rootDir, "prompt-cache") };
  for (const d of Object.values(layout)) mkdirSync(d, { recursive: true });
  return layout;
}
