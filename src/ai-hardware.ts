// Nova Engine agentic AI — hardware detection, model tiering, dynamic
// memory allocation, and the local-LLM sidecar seam (Gustavo 2027-01-01:
// agentic AI in Nova Engine for every app except Nexus Workspace, which
// keeps its own engine untouched).
//
// Tier rule (Gustavo): basic AI is the default. Advanced local inference
// (7–8B-class model from the multi-family catalog below — Qwen, Llama,
// Mistral, Gemma, Phi, DeepSeek-distill, etc. — quantized GGUF via a
// llama.cpp sidecar on localhost)
// turns on when the host has 16–32 GB RAM; more RAM and/or a GPU selects
// a bigger/faster model. GPU existence/VRAM and RAM are auto-detected.
// Allocation is dynamic so the host app and the AI run together: the app
// and OS keep a reserve, the AI gets what is left, and the plan shrinks
// (context, KV cache, threads, GPU layers) under memory pressure instead
// of starving the app. Disk buffering (mmap model paging, KV/context
// spill, queue spill — src/ai-spill.ts) uses the hard drive so a tight
// host degrades to slower, not dead.
//
// Honesty: this module ships NO model weights and NO inference binary.
// `ai.bundled_model` is a not-implemented capability. Inference happens
// only if the host installs llama.cpp + a GGUF model and runs the
// sidecar; the client below reports not_configured / unreachable
// verbatim and never fabricates a completion. Basic tier is real,
// deterministic code (src/agent.ts BasicAiProvider), not a fake LLM.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statfsSync } from "node:fs";
import { cpus, freemem, platform, totalmem } from "node:os";

export const GB = 1024 ** 3;

export interface GpuInfo {
  present: boolean;
  /** "nvidia" | "amd" | "apple" | "unknown" | null when absent. */
  vendor: string | null;
  name: string | null;
  /** Total VRAM bytes when actually measured, else null (never guessed). */
  vramBytes: number | null;
  /** How presence/VRAM were established, for honest status surfaces. */
  source: string;
}

export interface HardwareInfo {
  totalRamBytes: number;
  freeRamBytes: number;
  cpuCount: number;
  platform: string;
  gpu: GpuInfo;
  /** Free bytes on the model/spill volume when measured, else null. */
  diskFreeBytes: number | null;
}

/** Injectable probes so tiering is testable without the host's hardware. */
export interface HardwareProbes {
  totalRamBytes?: () => number;
  freeRamBytes?: () => number;
  cpuCount?: () => number;
  platformName?: () => string;
  gpu?: () => GpuInfo;
  diskFreeBytes?: (path: string) => number | null;
}

/** Parse `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`
 *  output. memory.total is MiB. Returns null on anything unparseable. */
export function parseNvidiaSmiOutput(text: unknown): GpuInfo | null {
  if (typeof text !== "string") return null;
  const line = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
  if (!line) return null;
  const m = /^(.+?),\s*(\d+(?:\.\d+)?)$/.exec(line);
  if (!m) return null;
  const mib = Number(m[2]);
  if (!Number.isFinite(mib) || mib <= 0) return null;
  return { present: true, vendor: "nvidia", name: m[1].trim(),
           vramBytes: Math.round(mib * 1024 * 1024), source: "nvidia-smi" };
}

function readTrim(path: string): string | null {
  try { return readFileSync(path, "utf8").trim(); } catch { return null; }
}

/** Real GPU probe. Order: nvidia-smi (measured VRAM) → NVIDIA device
 *  nodes (presence only, VRAM unknown) → AMD sysfs (VRAM from
 *  mem_info_vram_total) → DRM render nodes (presence only) → Apple
 *  Silicon unified memory (VRAM = shared, reported null). Absence of
 *  every signal is reported as no GPU — never assumed. */
export function detectGpu(): GpuInfo {
  const absent: GpuInfo = { present: false, vendor: null, name: null, vramBytes: null, source: "none-detected" };
  try {
    const out = execFileSync("nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
      { timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const parsed = parseNvidiaSmiOutput(out);
    if (parsed) return parsed;
  } catch { /* no nvidia-smi / no driver: fall through to device nodes */ }
  if (existsSync("/dev/nvidia0") || existsSync("/proc/driver/nvidia/version"))
    return { present: true, vendor: "nvidia", name: null, vramBytes: null, source: "device-node" };
  try {
    for (const card of readdirSync("/sys/class/drm")) {
      if (!/^card\d+$/.test(card)) continue;
      const vram = readTrim(`/sys/class/drm/${card}/device/mem_info_vram_total`);
      if (vram && /^\d+$/.test(vram) && Number(vram) > 0)
        return { present: true, vendor: "amd", name: null, vramBytes: Number(vram), source: "sysfs-amdgpu" };
    }
  } catch { /* no sysfs DRM */ }
  try {
    if (readdirSync("/dev/dri").some((n) => /^renderD\d+$/.test(n)))
      return { present: true, vendor: "unknown", name: null, vramBytes: null, source: "drm-render-node" };
  } catch { /* no /dev/dri */ }
  if (platform() === "darwin" && process.arch === "arm64")
    return { present: true, vendor: "apple", name: null, vramBytes: null, source: "apple-silicon-unified" };
  return absent;
}

export function detectHardware(opts: { diskPath?: string; probes?: HardwareProbes } = {}): HardwareInfo {
  const p = opts.probes ?? {};
  let diskFree: number | null = null;
  if (p.diskFreeBytes) diskFree = p.diskFreeBytes(opts.diskPath ?? ".");
  else if (opts.diskPath) {
    try { const s = statfsSync(opts.diskPath); diskFree = Number(s.bavail) * Number(s.bsize); }
    catch { diskFree = null; }
  }
  return {
    totalRamBytes: (p.totalRamBytes ?? totalmem)(),
    freeRamBytes: (p.freeRamBytes ?? freemem)(),
    cpuCount: (p.cpuCount ?? (() => cpus().length))(),
    platform: (p.platformName ?? platform)(),
    gpu: (p.gpu ?? detectGpu)(),
    diskFreeBytes: diskFree,
  };
}

// ------------------------------------------------------------------ tiers

export type AiTier = "basic" | "advanced" | "advanced-plus" | "workstation";

export type CommercialUse = "allowed" | "allowed-with-conditions" | "not-allowed";

export interface ModelLicense {
  /** License / terms name, e.g. "Apache-2.0", "Meta Llama Community License". */
  name: string;
  url: string;
  commercialUse: CommercialUse;
  /** Download requires accepting terms / an account gate (e.g. HF gated). */
  gatedDownload: boolean;
  attributionRequired: boolean;
  /** Exact attribution text the license requires, when it names one. */
  attributionText: string | null;
  redistribution: "allowed-with-notice" | "conditional" | "not-allowed";
  /** True only when the license itself permits bundling/redistributing the
   *  weights (permissive licenses, with notices). Conditional, gated, or
   *  non-commercial licenses are false: the host must obtain those weights
   *  directly under their own acceptance. The engine bundles NO weights
   *  regardless — this flag is the license ceiling, not a shipping claim. */
  licensePermitsBundling: boolean;
  /** Obligations a host takes on by using this model. */
  obligations: string[];
}

export interface ModelChecksumPin {
  /** Pinned SHA-256 of the exact GGUF file, or null when not yet pinned
   *  from a verified official source. Never invented: a null pin means
   *  install-time verification must refuse until the host pins the hash
   *  from the official source (see verifyPinnedChecksum). */
  sha256: string | null;
  status: "pinned" | "unpinned";
  /** Where the pin came from (official repo/file), null when unpinned. */
  source: string | null;
}

export interface ModelSpec {
  /** Stable catalog id, e.g. "qwen2.5-7b-instruct-q4_k_m". */
  id: string;
  family: string;
  paramsB: number;
  quantization: string;
  /** Approximate GGUF file size / resident weight bytes. */
  weightsBytes: number;
  /** Layers, for GPU offload math. */
  layers: number;
  maxContextTokens: number;
  /** Minimum total host RAM for this model beside a host app. */
  minRamBytes: number;
  /** Tier class this model serves (basic tier runs no local LLM). */
  tier: Exclude<AiTier, "basic">;
  /** Official upstream repo the host obtains weights from. */
  sourceRepo: string;
  license: ModelLicense;
  checksum: ModelChecksumPin;
}

const APACHE: ModelLicense = {
  name: "Apache-2.0", url: "https://www.apache.org/licenses/LICENSE-2.0",
  commercialUse: "allowed", gatedDownload: false, attributionRequired: true,
  attributionText: null, redistribution: "allowed-with-notice",
  licensePermitsBundling: true,
  obligations: ["include Apache-2.0 license text and NOTICE/attribution with any redistribution"],
};
const MIT: ModelLicense = {
  name: "MIT", url: "https://opensource.org/license/mit",
  commercialUse: "allowed", gatedDownload: false, attributionRequired: true,
  attributionText: null, redistribution: "allowed-with-notice",
  licensePermitsBundling: true,
  obligations: ["include MIT copyright and permission notice with any redistribution"],
};
const LLAMA_LICENSE: ModelLicense = {
  name: "Meta Llama Community License",
  url: "https://www.llama.com/llama3_1/license/",
  commercialUse: "allowed-with-conditions", gatedDownload: true,
  attributionRequired: true, attributionText: "Built with Llama",
  redistribution: "conditional", licensePermitsBundling: false,
  obligations: [
    "accept Meta's license before download (gated); host obtains weights directly, never bundled by the engine",
    "display \"Built with Llama\" attribution",
    "commercial use above 700M monthly active users needs a separate Meta license",
    "follow Meta's Acceptable Use Policy; redistribution only under the same license terms",
  ],
};
const GEMMA_TERMS: ModelLicense = {
  name: "Gemma Terms of Use", url: "https://ai.google.dev/gemma/terms",
  commercialUse: "allowed-with-conditions", gatedDownload: true,
  attributionRequired: true, attributionText: null,
  redistribution: "conditional", licensePermitsBundling: false,
  obligations: [
    "accept Google's Gemma Terms before download (gated); host obtains weights directly, never bundled by the engine",
    "follow the Gemma Prohibited Use Policy and pass the terms/notices to downstream users",
    "Google may restrict use that violates the terms; no implied endorsement",
  ],
};
const CC_BY_NC: ModelLicense = {
  name: "CC-BY-NC-4.0", url: "https://creativecommons.org/licenses/by-nc/4.0/",
  commercialUse: "not-allowed", gatedDownload: false, attributionRequired: true,
  attributionText: null, redistribution: "conditional",
  licensePermitsBundling: false,
  obligations: ["non-commercial use only — refused for commercial hosts and never bundled"],
};
const UNPINNED: ModelChecksumPin = { sha256: null, status: "unpinned", source: null };

/** Multi-family catalog (Gustavo 2027-01-01: not only Qwen). Sizing data
 *  for planning only — no weights ship, and the host supplies the actual
 *  GGUF file obtained from `sourceRepo` under that model's license.
 *  Sizes are the well-known Q4_K_M footprints, labelled approximate
 *  wherever surfaced. Every entry carries its license terms and a
 *  checksum pin slot; pins stay null until verified against the official
 *  file, and install verification refuses an unpinned model. */
export const MODEL_CATALOG: readonly ModelSpec[] = [
  // advanced: 16–32 GB RAM, 3–9B class
  { id: "llama-3.2-3b-instruct-q4_k_m", family: "Llama", paramsB: 3, quantization: "Q4_K_M",
    weightsBytes: Math.round(2.0 * GB), layers: 28, maxContextTokens: 131072, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "meta-llama/Llama-3.2-3B-Instruct", license: LLAMA_LICENSE, checksum: UNPINNED },
  { id: "phi-4-mini-instruct-q4_k_m", family: "Phi", paramsB: 3.8, quantization: "Q4_K_M",
    weightsBytes: Math.round(2.5 * GB), layers: 32, maxContextTokens: 131072, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "microsoft/Phi-4-mini-instruct", license: MIT, checksum: UNPINNED },
  { id: "mistral-7b-instruct-v0.3-q4_k_m", family: "Mistral", paramsB: 7, quantization: "Q4_K_M",
    weightsBytes: Math.round(4.4 * GB), layers: 32, maxContextTokens: 32768, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "mistralai/Mistral-7B-Instruct-v0.3", license: APACHE, checksum: UNPINNED },
  { id: "qwen2.5-7b-instruct-q4_k_m", family: "Qwen", paramsB: 7, quantization: "Q4_K_M",
    weightsBytes: Math.round(4.7 * GB), layers: 28, maxContextTokens: 32768, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "Qwen/Qwen2.5-7B-Instruct", license: APACHE, checksum: UNPINNED },
  { id: "llama-3.1-8b-instruct-q4_k_m", family: "Llama", paramsB: 8, quantization: "Q4_K_M",
    weightsBytes: Math.round(4.9 * GB), layers: 32, maxContextTokens: 131072, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "meta-llama/Llama-3.1-8B-Instruct", license: LLAMA_LICENSE, checksum: UNPINNED },
  { id: "deepseek-r1-distill-llama-8b-q4_k_m", family: "DeepSeek", paramsB: 8, quantization: "Q4_K_M",
    weightsBytes: Math.round(4.9 * GB), layers: 32, maxContextTokens: 131072, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "deepseek-ai/DeepSeek-R1-Distill-Llama-8B", license: MIT, checksum: UNPINNED },
  { id: "qwen3-8b-q4_k_m", family: "Qwen", paramsB: 8, quantization: "Q4_K_M",
    weightsBytes: Math.round(5.2 * GB), layers: 36, maxContextTokens: 32768, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "Qwen/Qwen3-8B", license: APACHE, checksum: UNPINNED },
  { id: "gemma-2-9b-it-q4_k_m", family: "Gemma", paramsB: 9, quantization: "Q4_K_M",
    weightsBytes: Math.round(5.8 * GB), layers: 42, maxContextTokens: 8192, minRamBytes: 16 * GB,
    tier: "advanced", sourceRepo: "google/gemma-2-9b-it", license: GEMMA_TERMS, checksum: UNPINNED },
  // advanced-plus: ≥32 GB RAM (or 16 GB + ≥12 GB VRAM), 12–24B class
  { id: "gemma-3-12b-it-q4_k_m", family: "Gemma", paramsB: 12, quantization: "Q4_K_M",
    weightsBytes: Math.round(8.1 * GB), layers: 48, maxContextTokens: 131072, minRamBytes: 32 * GB,
    tier: "advanced-plus", sourceRepo: "google/gemma-3-12b-it", license: GEMMA_TERMS, checksum: UNPINNED },
  { id: "qwen2.5-14b-instruct-q4_k_m", family: "Qwen", paramsB: 14, quantization: "Q4_K_M",
    weightsBytes: Math.round(9.0 * GB), layers: 48, maxContextTokens: 32768, minRamBytes: 32 * GB,
    tier: "advanced-plus", sourceRepo: "Qwen/Qwen2.5-14B-Instruct", license: APACHE, checksum: UNPINNED },
  { id: "phi-4-q4_k_m", family: "Phi", paramsB: 14, quantization: "Q4_K_M",
    weightsBytes: Math.round(9.1 * GB), layers: 40, maxContextTokens: 16384, minRamBytes: 32 * GB,
    tier: "advanced-plus", sourceRepo: "microsoft/phi-4", license: MIT, checksum: UNPINNED },
  { id: "deepseek-r1-distill-qwen-14b-q4_k_m", family: "DeepSeek", paramsB: 14, quantization: "Q4_K_M",
    weightsBytes: Math.round(9.0 * GB), layers: 48, maxContextTokens: 131072, minRamBytes: 32 * GB,
    tier: "advanced-plus", sourceRepo: "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B", license: MIT, checksum: UNPINNED },
  { id: "mistral-small-24b-instruct-q4_k_m", family: "Mistral", paramsB: 24, quantization: "Q4_K_M",
    weightsBytes: Math.round(14.3 * GB), layers: 40, maxContextTokens: 131072, minRamBytes: 32 * GB,
    tier: "advanced-plus", sourceRepo: "mistralai/Mistral-Small-24B-Instruct-2501", license: APACHE, checksum: UNPINNED },
  // workstation: ≥64 GB RAM (or 32 GB + ≥24 GB VRAM), 27B+ class
  { id: "gemma-3-27b-it-q4_k_m", family: "Gemma", paramsB: 27, quantization: "Q4_K_M",
    weightsBytes: Math.round(17.4 * GB), layers: 62, maxContextTokens: 131072, minRamBytes: 64 * GB,
    tier: "workstation", sourceRepo: "google/gemma-3-27b-it", license: GEMMA_TERMS, checksum: UNPINNED },
  { id: "qwen2.5-32b-instruct-q4_k_m", family: "Qwen", paramsB: 32, quantization: "Q4_K_M",
    weightsBytes: Math.round(19.9 * GB), layers: 64, maxContextTokens: 32768, minRamBytes: 64 * GB,
    tier: "workstation", sourceRepo: "Qwen/Qwen2.5-32B-Instruct", license: APACHE, checksum: UNPINNED },
  { id: "deepseek-r1-distill-qwen-32b-q4_k_m", family: "DeepSeek", paramsB: 32, quantization: "Q4_K_M",
    weightsBytes: Math.round(19.9 * GB), layers: 64, maxContextTokens: 131072, minRamBytes: 64 * GB,
    tier: "workstation", sourceRepo: "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B", license: MIT, checksum: UNPINNED },
  { id: "mixtral-8x7b-instruct-q4_k_m", family: "Mistral", paramsB: 46.7, quantization: "Q4_K_M",
    weightsBytes: Math.round(26.4 * GB), layers: 32, maxContextTokens: 32768, minRamBytes: 64 * GB,
    tier: "workstation", sourceRepo: "mistralai/Mixtral-8x7B-Instruct-v0.1", license: APACHE, checksum: UNPINNED },
  { id: "llama-3.3-70b-instruct-q4_k_m", family: "Llama", paramsB: 70, quantization: "Q4_K_M",
    weightsBytes: Math.round(42.5 * GB), layers: 80, maxContextTokens: 131072, minRamBytes: 96 * GB,
    tier: "workstation", sourceRepo: "meta-llama/Llama-3.3-70B-Instruct", license: LLAMA_LICENSE, checksum: UNPINNED },
  // Listed so the license gate is explicit: non-commercial terms mean it
  // is refused for commercial hosts and must never be bundled.
  { id: "command-r-plus-q4_k_m", family: "Command", paramsB: 104, quantization: "Q4_K_M",
    weightsBytes: Math.round(59 * GB), layers: 64, maxContextTokens: 131072, minRamBytes: 128 * GB,
    tier: "workstation", sourceRepo: "CohereForAI/c4ai-command-r-plus", license: CC_BY_NC, checksum: UNPINNED },
] as const;

// ------------------------------------------------------- license checking

export interface ModelSelectionOptions {
  /** Prefer this family (e.g. "Mistral"); no silent substitution if its
   *  models are license-refused — the decision says why instead. */
  preferredFamily?: string;
  /** Prefer this exact catalog id. */
  preferredModelId?: string;
  /** Host use is commercial (default true — Cyverax apps are commercial). */
  commercialUse?: boolean;
  /** Host has accepted / will accept gated-download terms itself
   *  (default false: gated models are refused until the host opts in). */
  allowGatedDownload?: boolean;
  /** Allow conditional commercial licenses (Llama/Gemma terms) when their
   *  other gates pass (default true; obligations are surfaced). */
  allowConditionalLicense?: boolean;
  /** Require a pinned checksum for selection (install path; default
   *  false for planning, since pins are verified at install). */
  requirePinnedChecksum?: boolean;
}

export interface LicenseCheck {
  allowed: boolean;
  /** Refusal reasons; empty when allowed. */
  reasons: string[];
  /** Obligations the host takes on (attribution, notices, terms). */
  obligations: string[];
}

/** Per-model license gate. Fail-closed: non-commercial terms refuse a
 *  commercial host, gated downloads refuse until the host accepts the
 *  terms itself, conditional licenses refuse when not allowed, and an
 *  unpinned checksum refuses when a pin is required. */
export function checkModelLicense(model: ModelSpec,
                                  opts: ModelSelectionOptions = {}): LicenseCheck {
  const lic = model.license;
  const reasons: string[] = [];
  if ((opts.commercialUse ?? true) && lic.commercialUse === "not-allowed")
    reasons.push(`${model.id}: ${lic.name} does not allow commercial use`);
  if (lic.commercialUse === "allowed-with-conditions" &&
      opts.allowConditionalLicense === false)
    reasons.push(`${model.id}: ${lic.name} is conditional and conditional licenses are not allowed here`);
  if (lic.gatedDownload && !opts.allowGatedDownload)
    reasons.push(`${model.id}: gated download under ${lic.name} — host must accept the terms and obtain weights directly (allowGatedDownload)`);
  if (opts.requirePinnedChecksum && model.checksum.status !== "pinned")
    reasons.push(`${model.id}: no pinned SHA-256 checksum yet — pin it from ${model.sourceRepo} before install`);
  return { allowed: reasons.length === 0, reasons, obligations: [...lic.obligations] };
}

/** May the engine/host bundle these weights at all? Only permissive
 *  licenses that allow commercial use and redistribution with notice.
 *  Conditional, gated, or non-commercial weights are never bundled —
 *  the host downloads them under its own acceptance. (The engine in
 *  fact bundles no weights today; this is the ceiling if that changes.) */
export function canBundleModel(model: ModelSpec): boolean {
  return model.license.licensePermitsBundling &&
         model.license.commercialUse === "allowed" &&
         !model.license.gatedDownload &&
         model.license.redistribution === "allowed-with-notice";
}

/** Install-time checksum verification against the pinned hash. Refuses
 *  when no pin exists (catalog or host-supplied) — an unverified GGUF is
 *  never trusted — and on any mismatch. */
export function verifyPinnedChecksum(model: ModelSpec, actualSha256: string,
                                     hostPin?: string | null): { ok: boolean; reason: string } {
  const pin = (hostPin ?? model.checksum.sha256)?.toLowerCase() ?? null;
  if (!pin || !/^[0-9a-f]{64}$/.test(pin))
    return { ok: false, reason: `${model.id}: no pinned SHA-256 (pin it from the official ${model.sourceRepo} file first)` };
  if (!/^[0-9a-f]{64}$/i.test(actualSha256 ?? ""))
    return { ok: false, reason: `${model.id}: actual checksum is not a SHA-256 hex digest` };
  return actualSha256.toLowerCase() === pin
    ? { ok: true, reason: `${model.id}: checksum matches pinned SHA-256` }
    : { ok: false, reason: `${model.id}: checksum mismatch — file does not match the pinned SHA-256, refusing` };
}

export interface TierDecision {
  tier: AiTier;
  /** Selected catalog model, null on basic (no local LLM) or when the
   *  preferred model/family is license-refused (reason says why). */
  model: ModelSpec | null;
  reason: string;
  /** True when a GPU with measured VRAM can hold most/all weights. */
  gpuOffload: boolean;
  /** License obligations for the selected model (attribution etc.). */
  licenseObligations: string[];
}

const DEFAULT_MODEL_BY_TIER: Record<Exclude<AiTier, "basic">, string> = {
  "advanced": "qwen3-8b-q4_k_m",
  "advanced-plus": "qwen2.5-14b-instruct-q4_k_m",
  "workstation": "qwen2.5-32b-instruct-q4_k_m",
};

/** Models in a tier class that fit this host and pass the license gate,
 *  plus the refused ones with reasons (so surfaces can show why a
 *  Llama/Gemma/NC model is not offered). Fit: RAM meets the model's
 *  minimum, or measured VRAM can hold the whole weights file. */
export function eligibleModels(tier: Exclude<AiTier, "basic">, hw: HardwareInfo,
                               opts: ModelSelectionOptions = {}):
  { eligible: ModelSpec[]; refused: { model: ModelSpec; reasons: string[] }[] } {
  const vram = hw.gpu.present && hw.gpu.vramBytes ? hw.gpu.vramBytes : 0;
  const eligible: ModelSpec[] = [];
  const refused: { model: ModelSpec; reasons: string[] }[] = [];
  for (const model of MODEL_CATALOG) {
    if (model.tier !== tier) continue;
    const reasons: string[] = [];
    if (hw.totalRamBytes < model.minRamBytes && vram < model.weightsBytes)
      reasons.push(`${model.id}: needs ${(model.minRamBytes / GB).toFixed(0)} GB RAM (or VRAM for the full weights) beside the app`);
    reasons.push(...checkModelLicense(model, opts).reasons);
    if (reasons.length) refused.push({ model, reasons });
    else eligible.push(model);
  }
  return { eligible, refused };
}

/** Gustavo's tier rule, fail-safe downward: unknown VRAM never upgrades
 *  a tier, and RAM below 16 GB is always basic no matter the GPU claim
 *  (the app still needs room beside the model). Default model per tier
 *  is the Qwen pick; a preferred family/id is honored only when it fits
 *  and passes the license gate — otherwise model is null and the reason
 *  names the refusal (no silent substitution, no license violation). */
export function selectTier(hw: HardwareInfo, opts: ModelSelectionOptions = {}): TierDecision {
  const ramGb = hw.totalRamBytes / GB;
  const vramGb = hw.gpu.present && hw.gpu.vramBytes ? hw.gpu.vramBytes / GB : 0;
  const tier: AiTier =
    ramGb >= 64 || (ramGb >= 32 && vramGb >= 24) ? "workstation"
    : ramGb >= 32 || (ramGb >= 16 && vramGb >= 12) ? "advanced-plus"
    : ramGb >= 16 ? "advanced" : "basic";
  if (tier === "basic")
    return { tier, model: null, licenseObligations: [],
             reason: `${ramGb.toFixed(1)} GB RAM (< 16 GB): basic AI default, no local LLM`,
             gpuOffload: false };
  const gpuOffload = vramGb >= (tier === "workstation" ? 20 : tier === "advanced-plus" ? 10 : 6);
  const { eligible, refused } = eligibleModels(tier, hw, opts);
  const wanted = opts.preferredModelId
    ? MODEL_CATALOG.find((m) => m.id === opts.preferredModelId) ?? null
    : null;
  if (opts.preferredModelId && !wanted)
    return { tier, model: null, gpuOffload, licenseObligations: [],
             reason: `unknown catalog model "${opts.preferredModelId}": no local LLM selected, running basic AI` };
  const pick = wanted
    ? eligible.find((m) => m.id === wanted.id) ?? null
    : opts.preferredFamily
      ? eligible.filter((m) => m.family.toLowerCase() === opts.preferredFamily!.toLowerCase())
                .sort((a, b) => b.paramsB - a.paramsB)[0] ?? null
      : eligible.find((m) => m.id === DEFAULT_MODEL_BY_TIER[tier]) ??
        eligible.sort((a, b) => b.paramsB - a.paramsB)[0] ?? null;
  if (!pick) {
    const why = refused
      .filter(({ model }) => wanted ? model.id === wanted.id
        : opts.preferredFamily ? model.family.toLowerCase() === opts.preferredFamily!.toLowerCase()
        : true)
      .flatMap(({ reasons }) => reasons).slice(0, 3).join("; ");
    return { tier, model: null, gpuOffload, licenseObligations: [],
             reason: `${tier}-capable hardware but no license-eligible model selected${why ? `: ${why}` : ""} — running basic AI` };
  }
  return { tier, model: pick, gpuOffload,
           licenseObligations: checkModelLicense(pick, opts).obligations,
           reason: `${ramGb.toFixed(0)} GB RAM${vramGb ? ` + ${vramGb.toFixed(0)} GB VRAM` : ""}: ` +
                   `${pick.family} ${pick.paramsB}B (${pick.id}, ${pick.license.name})` +
                   `${hw.gpu.present ? " with GPU offload" : " (CPU)"}` };
}

// ------------------------------------------------------------- allocation

export interface AllocationOptions {
  /** RAM reserved for the host app itself (default max(2 GB, 25% total)). */
  appReserveBytes?: number;
  /** RAM reserved for OS/other processes (default 1.5 GB). */
  osReserveBytes?: number;
  /** Hard cap on AI RAM even on huge hosts (default: model + KV + 2 GB). */
  aiCapBytes?: number;
  /** Requested context; shrunk to fit the KV budget. */
  contextTokens?: number;
}

export interface AiAllocation {
  tier: AiTier;
  model: ModelSpec | null;
  /** Bytes the AI may use right now (dynamic: from free RAM, not total). */
  aiBudgetBytes: number;
  appReserveBytes: number;
  osReserveBytes: number;
  contextTokens: number;
  /** Estimated q8 KV-cache bytes at contextTokens. */
  kvCacheBytes: number;
  kvCacheType: "q8_0";
  threads: number;
  /** llama.cpp -ngl value; 0 = CPU only. */
  gpuLayers: number;
  /** mmap the GGUF so the OS pages weights from disk under pressure. */
  useMmap: boolean;
  /** Never mlock on a shared host: it would starve the app. */
  useMlock: false;
  /** True when free RAM forced a smaller context than requested. */
  shrunkUnderPressure: boolean;
  /** False when even the minimum context cannot fit beside the app —
   *  caller must stay on basic AI / queue to disk, not OOM the app. */
  fits: boolean;
  reason: string;
}

const MIN_CONTEXT = 2048;
/** Rough q8 KV bytes per token for 7–32B GQA models (~0.06 MB/token at
 *  8B, scaling with params). Planning estimate, labelled as such. */
export function estimateKvBytes(model: ModelSpec, contextTokens: number): number {
  const perToken = Math.round(model.paramsB * 8192); // q8 KV, GQA
  return perToken * contextTokens;
}

/** Dynamic allocation: budget = min(free RAM, total − reserves), so the
 *  app keeps its reserve even when the AI wants more. Context shrinks
 *  in powers of two until weights+KV fit; below MIN_CONTEXT the plan
 *  reports fits:false instead of pretending. */
export function planAllocation(hw: HardwareInfo, decision: TierDecision,
                               opts: AllocationOptions = {}): AiAllocation {
  const appReserve = opts.appReserveBytes ?? Math.max(2 * GB, Math.floor(hw.totalRamBytes * 0.25));
  const osReserve = opts.osReserveBytes ?? Math.round(1.5 * GB);
  const threads = Math.max(1, Math.min(hw.cpuCount - 1 || 1, 16));
  const base = { tier: decision.tier, model: decision.model, appReserveBytes: appReserve,
                 osReserveBytes: osReserve, kvCacheType: "q8_0" as const, threads,
                 useMmap: true, useMlock: false as const };
  if (!decision.model)
    return { ...base, aiBudgetBytes: 0, contextTokens: 0, kvCacheBytes: 0, gpuLayers: 0,
             shrunkUnderPressure: false, fits: true,
             reason: "no local LLM selected: deterministic basic AI in-process, no model RAM" };
  const model = decision.model;
  const cap = opts.aiCapBytes ?? model.weightsBytes + estimateKvBytes(model, model.maxContextTokens) + 2 * GB;
  const budget = Math.max(0, Math.min(cap, hw.freeRamBytes, hw.totalRamBytes - appReserve - osReserve));
  // GPU-resident weights do not consume the RAM budget (mmap still pages
  // the file, but resident set is the offloaded share's complement).
  const vram = hw.gpu.present && hw.gpu.vramBytes ? hw.gpu.vramBytes : 0;
  const gpuLayers = vram > 0
    ? Math.max(0, Math.min(model.layers, Math.floor(model.layers * Math.min(1, (vram * 0.9) / model.weightsBytes))))
    : 0;
  const ramWeights = Math.round(model.weightsBytes * (1 - gpuLayers / model.layers));
  let context = Math.min(opts.contextTokens ?? 8192, model.maxContextTokens);
  const requested = context;
  while (context > MIN_CONTEXT && ramWeights + estimateKvBytes(model, context) > budget)
    context = Math.floor(context / 2);
  const kv = estimateKvBytes(model, context);
  const fits = ramWeights + kv <= budget;
  return { ...base, aiBudgetBytes: budget, contextTokens: context, kvCacheBytes: kv,
           gpuLayers, shrunkUnderPressure: context < requested, fits,
           reason: fits
             ? `${model.id}: ${(ramWeights / GB).toFixed(1)} GB weights in RAM` +
               `${gpuLayers ? `, ${gpuLayers}/${model.layers} layers on GPU` : " (CPU)"}, ` +
               `${context} ctx, q8 KV ${(kv / GB).toFixed(2)} GB, ${threads} threads, ` +
               `app reserve ${(appReserve / GB).toFixed(1)} GB kept`
             : `${model.id} does not fit beside the app right now ` +
               `(needs ${((ramWeights + kv) / GB).toFixed(1)} GB, budget ${(budget / GB).toFixed(1)} GB): ` +
               `stay on basic AI and spill queue/context to disk` };
}

/** One-call status for host surfaces: measured hardware, tier, plan.
 *  `llmConfigured` is host-supplied truth (model file + sidecar), never
 *  inferred from the tier — a 32 GB host with no model installed is
 *  advanced-capable but basic-running, and says so. */
export function aiStatus(opts: { diskPath?: string; probes?: HardwareProbes;
                                 allocation?: AllocationOptions;
                                 selection?: ModelSelectionOptions;
                                 llmConfigured?: boolean } = {}): {
  hardware: HardwareInfo; decision: TierDecision; allocation: AiAllocation;
  runningMode: "basic" | "advanced-local-llm"; honestNote: string;
} {
  const hardware = detectHardware(opts);
  const decision = selectTier(hardware, opts.selection);
  const allocation = planAllocation(hardware, decision, opts.allocation);
  const runningMode = decision.model && allocation.fits && opts.llmConfigured
    ? "advanced-local-llm" : "basic";
  const honestNote = runningMode === "advanced-local-llm"
    ? `local LLM sidecar configured for ${decision.model!.id}`
    : decision.model
      ? `${decision.tier}-capable hardware, but no local model/sidecar configured or it does not fit: running basic AI`
      : "basic AI (deterministic, in-process); advanced local LLM needs ≥16 GB RAM plus a host-installed GGUF model + llama.cpp sidecar";
  return { hardware, decision, allocation, runningMode, honestNote };
}

// --------------------------------------------------------- llama.cpp seam

export interface LlamaSidecarConfig {
  /** Path to the host-installed GGUF model file. */
  modelPath: string;
  /** llama-server binary (default "llama-server" on PATH). */
  binary?: string;
  port?: number;
  /** Directory for prompt-cache / slot save files (disk buffering). */
  cacheDir?: string;
  /** Draft model for speculative decoding — only when the host really
   *  has one; absent means speculative decoding is OFF, never claimed. */
  draftModelPath?: string;
}

/** Build llama-server argv from an allocation plan. Localhost only,
 *  quantized model, q8 KV, capped threads, mmap paging, prompt cache
 *  on disk. Speculative flags appear only with a real draft model. */
export function buildLlamaCppArgs(config: LlamaSidecarConfig, alloc: AiAllocation): string[] {
  if (!config.modelPath) throw new Error("modelPath required: engine ships no model weights");
  if (!alloc.model) throw new Error("basic tier has no local LLM sidecar");
  if (!alloc.fits) throw new Error(`allocation does not fit: ${alloc.reason}`);
  const args = [
    "-m", config.modelPath,
    "--host", "127.0.0.1",
    "--port", String(config.port ?? 8080),
    "-c", String(alloc.contextTokens),
    "-t", String(alloc.threads),
    "--cache-type-k", "q8_0",
    "--cache-type-v", "q8_0",
    "-ngl", String(alloc.gpuLayers),
    "--mmap",
    "--cache-prompt",
    "--parallel", "1",
  ];
  if (config.cacheDir) args.push("--slot-save-path", config.cacheDir);
  if (config.draftModelPath) args.push("--model-draft", config.draftModelPath);
  return args;
}

export interface LlmCompletionResult {
  ok: boolean;
  status: "ok" | "not_configured" | "unreachable" | "error";
  text: string | null;
  detail: string;
}

/** Minimal llama.cpp sidecar client (OpenAI-compatible chat endpoint on
 *  localhost). No sidecar configured → not_configured; connection
 *  refused → unreachable. It never invents a completion. */
export class LlamaCppClient {
  constructor(private opts: { baseUrl?: string; timeoutMs?: number;
                              fetchImpl?: typeof fetch } = {}) {}
  get configured(): boolean { return !!this.opts.baseUrl; }
  async health(): Promise<LlmCompletionResult> {
    if (!this.opts.baseUrl)
      return { ok: false, status: "not_configured", text: null,
               detail: "no llama.cpp sidecar configured; basic AI only" };
    try {
      const res = await this.call("/health", { method: "GET" });
      return res.ok
        ? { ok: true, status: "ok", text: null, detail: "sidecar healthy" }
        : { ok: false, status: "error", text: null, detail: `sidecar health HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, status: "unreachable", text: null,
               detail: `sidecar unreachable: ${(e as Error).message}` };
    }
  }
  async complete(messages: { role: string; content: string }[],
                 opts: { maxTokens?: number; temperature?: number } = {}): Promise<LlmCompletionResult> {
    if (!this.opts.baseUrl)
      return { ok: false, status: "not_configured", text: null,
               detail: "no llama.cpp sidecar configured; basic AI only" };
    try {
      const res = await this.call("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages, max_tokens: opts.maxTokens ?? 512,
                               temperature: opts.temperature ?? 0.2, cache_prompt: true }),
      });
      if (!res.ok)
        return { ok: false, status: "error", text: null, detail: `sidecar HTTP ${res.status}` };
      const data = await res.json() as { choices?: { message?: { content?: string } }[] };
      const text = data.choices?.[0]?.message?.content ?? null;
      return text === null
        ? { ok: false, status: "error", text: null, detail: "sidecar returned no completion text" }
        : { ok: true, status: "ok", text, detail: "local llama.cpp completion" };
    } catch (e) {
      return { ok: false, status: "unreachable", text: null,
               detail: `sidecar unreachable: ${(e as Error).message}` };
    }
  }
  private call(path: string, init: RequestInit): Promise<Response> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    return fetchImpl(`${this.opts.baseUrl!.replace(/\/$/, "")}${path}`,
      { ...init, signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000) });
  }
}
