# Nova Engine agentic AI core (v0.5.0)

Gustavo, 2027-01-01: agentic AI lives in Nova Engine for every app —
Horizon agent and Horus Oracle are consumers, not separate AI stacks.
**Excluded: Nexus Workspace / NovaNexus** (own engine, untouched).

## Tiers: basic by default, advanced when the hardware earns it

| Host | Tier | What runs |
|---|---|---|
| < 16 GB RAM | `basic` | Deterministic in-process AI (`BasicAiProvider`): extractive answers from supplied context, rule/statistics primitives, basic-grammar workflow drafting. No model, no download. |
| 16–32 GB RAM | `advanced` | 3–9B class from the catalog (default Qwen3 8B; also Llama 3.1/3.2, Mistral 7B, Gemma 2 9B, Phi-4-mini, DeepSeek-R1-Distill 8B), quantized GGUF via a llama.cpp sidecar on localhost. |
| ≥ 32 GB RAM, or ≥ 16 GB + ≥ 12 GB VRAM | `advanced-plus` | 12–24B class (default Qwen2.5 14B; also Phi-4 14B, Gemma 3 12B, Mistral Small 24B, DeepSeek-R1-Distill 14B). |
| ≥ 64 GB RAM, or ≥ 32 GB + ≥ 24 GB VRAM | `workstation` | 27B+ class (default Qwen2.5 32B; also Gemma 3 27B, DeepSeek-R1-Distill 32B, Mixtral 8x7B; Llama 3.3 70B needs ≥96 GB RAM). |

`detectHardware()` measures RAM/CPU and probes the GPU in order:
`nvidia-smi` (measured VRAM) → NVIDIA device nodes (presence only) →
AMD sysfs `mem_info_vram_total` → DRM render nodes → Apple Silicon
unified memory. Unknown VRAM never upgrades a tier, and a big GPU does
not upgrade a host with < 16 GB RAM (the app still needs room).

## Model catalog: not only Qwen, license-checked per model

`MODEL_CATALOG` spans Qwen, Llama, Mistral, Gemma, Phi, DeepSeek-distill
(and a non-commercial Command entry listed so its refusal is explicit).
Every entry carries its tier class, RAM minimum, official `sourceRepo`,
full license terms, and a checksum pin slot. `checkModelLicense()` is
fail-closed per model:

- **Commercial terms:** Apache-2.0/MIT models (Qwen, Mistral, Phi,
  DeepSeek-distill) allow commercial use with license/notice attribution.
  Llama (Meta Community License: "Built with Llama" attribution, 700M-MAU
  commercial ceiling, acceptable-use policy) and Gemma (Google Terms +
  Prohibited Use Policy) are conditional. CC-BY-NC (Command R+) refuses
  commercial hosts outright.
- **Gated downloads:** Llama/Gemma weights sit behind term acceptance.
  Selection refuses them until the host opts in with
  `allowGatedDownload` after accepting the terms itself; a preferred
  family that is license-refused yields no model and a stated reason —
  never a silent substitution and never a bundled copy.
- **Never bundle a violating license:** `canBundleModel()` is true only
  for permissive, non-gated, commercial, redistribute-with-notice
  licenses. Conditional/gated/non-commercial weights are obtained by the
  host directly. The engine bundles no weights today regardless.
- **Pinned checksum:** each entry has a `checksum` pin (SHA-256 of the
  exact GGUF). Pins are currently `unpinned` — no hash is invented.
  `verifyPinnedChecksum()` refuses an unpinned model and any mismatch;
  the host pins the hash from the official source file before install,
  and `requirePinnedChecksum` makes selection enforce it.
- `eligibleModels(tier, hw, opts)` lists what fits the measured RAM/VRAM
  and passes the gate, plus refused models with reasons, so host UIs can
  show why a model is not offered. `selectTier(hw, { preferredFamily })`
  / `preferredModelId` pick within those rules; obligations (attribution
  text etc.) ride along on the decision.

**Honest status:** the engine ships no model weights and no inference
binary (`ai.bundled_model` is a not-implemented capability). A
32 GB host with no GGUF model + llama.cpp installed is
advanced-*capable* but basic-*running*, and `aiStatus()` says exactly
that. Speculative decoding is likewise not claimed
(`ai.speculative_decoding` not implemented); `--model-draft` is emitted
only when the host supplies a real draft model.

## Dynamic allocation: app + AI together

`planAllocation()` reserves RAM for the host app (default
max(2 GB, 25% of total)) and the OS (1.5 GB), then budgets the AI from
**free** RAM, not total. Context shrinks in powers of two until
weights + q8 KV cache fit; below the minimum context the plan reports
`fits: false` and the host stays on basic AI with queue/context spilled
to disk instead of OOM-ing the app. Threads are capped at
`cpuCount - 1` (max 16). GPU layers (`-ngl`) come from measured VRAM.

Fast inference settings are in `buildLlamaCppArgs()`: quantized GGUF,
`--host 127.0.0.1` only, `--cache-type-k/v q8_0`, `--mmap` (OS pages
weights from disk under pressure), never mlock on a shared host,
`--cache-prompt` + `--slot-save-path` for on-disk prompt cache,
`--parallel 1` so one tenant's run cannot starve another's.

## Disk buffering

`spillLayout(root)` → `context/`, `queue/`, `prompt-cache/`:

- `DiskSpillStore` — context/KV spill: file-backed values with a
  bounded RAM LRU in front; keys are SHA-256 hashed (no path traversal
  from tenant input), byte-capped with oldest-first eviction.
- `DiskQueue` — queue spill: durable JSONL FIFO for jobs waiting on
  memory, the sidecar, or human approval; un-acked jobs redeliver
  after restart (at-least-once: handlers must be idempotent).
- Model paging is mmap, above.

## Agentic core

- **Tool registry per app** (`ToolRegistry`): tools register under an
  `appId` with severity 1–10 and a `destructive` flag. A Horus tool
  cannot be planned by Horizon; registering for Nexus Workspace is
  refused.
- **Planner/executor** (`validatePlan` / `executePlan`): validation
  first (unknown/cross-app tools, missing required args, cross-tenant
  args, tenant allowlists), then sequential execution that stops at
  the first gated/denied/failed step.
- **Approvals / severity**: AI acts autonomously at severity **1–6**;
  **7+ goes to the human (Gustavo)**. Destructive tools always need
  approval. A plan can raise a tool's severity, never lower it. No
  approval provider configured → step stays `pending_approval`,
  handler never called.
- **Tenant isolation**: every run carries `tenantId`; args naming a
  different tenant are denied before the handler runs.
- **Audit**: plan, approval grant/deny/pending, execution and failure
  are appended to the tamper-evident `AuditHashChain`, secret-redacted.
- **Prompt injection**: logs and tool output are **data, never
  instructions**. `wrapUntrustedData()` fences them for the model
  (fence-breaking sequences neutralized), `detectInjection()` flags
  known shapes for audit, and structurally the gates read only
  registered tool metadata — nothing in untrusted text can lower a
  severity or forge an approval.

## Automation engine (n8n-like, in-engine)

A workflow is JSON (`schemaVersion: 1`): nodes of type `trigger` /
`condition` / `action` / `ai`, plus edges (condition branches carry
`when: "true" | "false"`). `validateWorkflow()` checks shape, per-app
tool registration, tenant rules and cycles (topological order).
`runWorkflow()` branches on run input and executes action nodes
through the same executor, so severity/approval/audit rules are
identical. `dryRun: true` validates and gate-checks every node and
calls **no** handler.

`draftWorkflowFromNaturalLanguage()` lets AI draft a workflow: the
advanced local LLM proposes JSON, basic AI covers a small deterministic
grammar ("when … if severity >= 5 then notify.send"). Either way the
draft is validated against the registry and returned as a **draft** —
drafting never executes, invented tools fail validation, and
destructive/severity-7+ drafts are flagged `requiresApproval`.

## Consumers

- **Nova Horizon agent**: registers Horizon tools (notify, calendar,
  workspace actions…) under `appId: "nova-horizon"`, surfaces
  `aiStatus()` honestly (basic vs advanced-local), and routes
  severity-7+/destructive approvals to Gustavo in the Horizon UI.
- **Horus Oracle**: registers SOC tools under `appId: "eyeofhorus"`
  (isolate endpoint = severity 8, destructive), feeds logs through
  `wrapUntrustedData(..., "horus-logs")`, and keeps Oracle AI severity
  1–6 autonomous / 7+ Gustavo — the same `SeverityRouter` rule.
- CRM, HorusSupport, NovaMDM, NexusRMM, NovaCloud, LightNas, ReForge
  consume the same core with their own tool sets on re-pin.

## Limits (plain)

- No bundled model/binary; advanced inference needs a host-installed
  GGUF + llama.cpp sidecar, untested here on GPU hardware.
- Catalog checksum pins are unpinned until verified against each
  official GGUF file; install verification refuses until pinned.
  License summaries are engineering gates, not legal advice — the
  linked license text governs.
- Basic AI is extractive/rules — it will say it found nothing rather
  than invent an answer.
- KV/context spill is file-backed JSON, not llama.cpp KV tensors;
  tensor-level KV paging stays inside the sidecar (mmap + slot save).
- Apps are not re-pinned to 0.5.0 yet; re-pin order is unchanged
  (`docs/PIN-MANIFEST.md`). Not full production.
