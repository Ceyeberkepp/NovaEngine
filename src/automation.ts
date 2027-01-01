// Nova Engine automation engine (Gustavo 2027-01-01): n8n-like
// primitives inside Nova Engine so every app (Horizon, Horus Oracle,
// CRM, Support, MDM, RMM, Cloud...) gets the same workflow runtime
// instead of bolting on an external automation server. Nexus
// Workspace/NovaNexus excluded/untouched.
//
// Model: a workflow is JSON — nodes (trigger / condition / action / ai)
// plus edges. Actions call tools from the per-app ToolRegistry, so the
// agent rules apply unchanged: tenant isolation, severity 1–6
// autonomous / 7+ human, destructive always approval-gated, audit
// chain. AI may DRAFT a workflow from natural language, but a draft is
// only data until validateWorkflow passes and a human approves any
// destructive node; dry-run shows effects without calling handlers.
import { executePlan, validatePlan, type AgentContext, type ApprovalProvider,
         type PlanStep, type ToolRegistry } from "./agent.js";
import { AuditHashChain } from "./security-engine.js";
import type { AiProvider } from "./agent.js";

export const WORKFLOW_SCHEMA_VERSION = 1;
export const MAX_WORKFLOW_NODES = 100;

export type NodeType = "trigger" | "condition" | "action" | "ai";
export interface WorkflowNode {
  id: string;
  type: NodeType;
  /** trigger: "manual" | "schedule" | "webhook" | "event" (+ config). */
  triggerKind?: string;
  /** condition: field/operator/value evaluated against run input. */
  condition?: { field: string; operator: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "exists"; value?: unknown };
  /** action: registered tool name for the owning app. */
  tool?: string;
  args?: Record<string, unknown>;
  severity?: number;
  /** ai: prompt template; output feeds later nodes as data. */
  prompt?: string;
  label?: string;
}
export interface WorkflowEdge { from: string; to: string; /** condition branch */ when?: "true" | "false"; }
export interface Workflow {
  schemaVersion: number;
  id: string;
  name: string;
  appId: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface WorkflowValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** True when any action node is destructive or severity 7+. */
  requiresApproval: boolean;
  maxSeverity: number;
  /** Topological execution order when valid. */
  order: string[];
}

const NODE_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function validateWorkflow(registry: ToolRegistry, wf: Workflow,
                                 ctx: AgentContext): WorkflowValidation {
  const errors: string[] = [], warnings: string[] = [];
  let requiresApproval = false, maxSeverity = 0;
  const fail = (order: string[] = []): WorkflowValidation =>
    ({ ok: false, errors, warnings, requiresApproval, maxSeverity, order });
  if (!wf || typeof wf !== "object") { errors.push("workflow is not an object"); return fail(); }
  if (wf.schemaVersion !== WORKFLOW_SCHEMA_VERSION)
    errors.push(`unsupported schemaVersion ${wf.schemaVersion} (expected ${WORKFLOW_SCHEMA_VERSION})`);
  if (!wf.id || !wf.name) errors.push("workflow id and name required");
  if (wf.appId !== ctx.appId)
    errors.push(`workflow appId "${wf.appId}" != run app "${ctx.appId}" (workflows are per app)`);
  if (!Array.isArray(wf.nodes) || wf.nodes.length === 0) { errors.push("workflow has no nodes"); return fail(); }
  if (wf.nodes.length > MAX_WORKFLOW_NODES) errors.push(`workflow exceeds ${MAX_WORKFLOW_NODES} nodes`);
  if (!Array.isArray(wf.edges)) { errors.push("edges must be an array"); return fail(); }

  const byId = new Map<string, WorkflowNode>();
  for (const node of wf.nodes) {
    if (!node || typeof node.id !== "string" || !NODE_ID.test(node.id)) {
      errors.push(`invalid node id "${node?.id}"`); continue;
    }
    if (byId.has(node.id)) { errors.push(`duplicate node id "${node.id}"`); continue; }
    byId.set(node.id, node);
    if (!["trigger", "condition", "action", "ai"].includes(node.type))
      errors.push(`node "${node.id}": unknown type "${node.type}"`);
    if (node.type === "trigger" && !node.triggerKind)
      errors.push(`node "${node.id}": trigger needs triggerKind`);
    if (node.type === "condition" && (!node.condition || !node.condition.field || !node.condition.operator))
      errors.push(`node "${node.id}": condition needs field + operator`);
    if (node.type === "ai" && !node.prompt)
      errors.push(`node "${node.id}": ai node needs a prompt`);
    if (node.type === "action") {
      if (!node.tool) { errors.push(`node "${node.id}": action needs a tool`); continue; }
      const tool = registry.get(ctx.appId, node.tool);
      if (!tool) { errors.push(`node "${node.id}": tool "${node.tool}" not registered for app "${ctx.appId}"`); continue; }
      const severity = Math.max(tool.severity,
        Number.isFinite(node.severity) ? Math.floor(node.severity!) : tool.severity);
      maxSeverity = Math.max(maxSeverity, severity);
      if (tool.destructive || severity >= 7) requiresApproval = true;
      const planCheck = validatePlan(registry,
        { id: wf.id, goal: wf.name, steps: [{ tool: node.tool, args: node.args, severity: node.severity }] }, ctx);
      for (const e of planCheck.errors) errors.push(`node "${node.id}": ${e}`);
    }
  }
  const triggers = wf.nodes.filter((n) => n.type === "trigger");
  if (triggers.length === 0) warnings.push("no trigger node: workflow can only be run manually");
  if (triggers.length > 1) warnings.push("multiple trigger nodes: host decides which fires");

  const indegree = new Map<string, number>([...byId.keys()].map((id) => [id, 0]));
  const adjacency = new Map<string, string[]>([...byId.keys()].map((id) => [id, []]));
  for (const edge of wf.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) {
      errors.push(`edge ${edge.from} -> ${edge.to} references an unknown node`); continue;
    }
    if (edge.from === edge.to) { errors.push(`node "${edge.from}" edges to itself`); continue; }
    adjacency.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, indegree.get(edge.to)! + 1);
  }
  // Kahn topological sort; leftovers = cycle.
  const queue = [...indegree].filter(([, d]) => d === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of adjacency.get(id)!) {
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (order.length !== byId.size) errors.push("workflow graph has a cycle");
  if (errors.length) return fail(order);
  return { ok: true, errors, warnings, requiresApproval, maxSeverity, order };
}

export function evaluateCondition(
  cond: NonNullable<WorkflowNode["condition"]>, input: Record<string, unknown>): boolean {
  const actual = cond.field.split(".").reduce<unknown>(
    (acc, part) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[part] : undefined), input);
  switch (cond.operator) {
    case "exists": return actual !== undefined && actual !== null;
    case "eq": return actual === cond.value;
    case "ne": return actual !== cond.value;
    case "gt": return typeof actual === "number" && typeof cond.value === "number" && actual > cond.value;
    case "gte": return typeof actual === "number" && typeof cond.value === "number" && actual >= cond.value;
    case "lt": return typeof actual === "number" && typeof cond.value === "number" && actual < cond.value;
    case "lte": return typeof actual === "number" && typeof cond.value === "number" && actual <= cond.value;
    case "contains":
      return (typeof actual === "string" && typeof cond.value === "string" && actual.includes(cond.value)) ||
             (Array.isArray(actual) && actual.includes(cond.value));
    default: return false;
  }
}

export interface WorkflowRunResult {
  workflowId: string;
  ok: boolean;
  dryRun: boolean;
  validation: WorkflowValidation;
  nodeResults: { nodeId: string; type: NodeType; status: string; detail: string; output?: unknown }[];
}

/** Run (or dry-run) a workflow. Conditions branch on run input; action
 *  nodes execute through the agent executor so severity/approval/audit
 *  rules are identical to a plan. A gated action without approval
 *  stops the run as pending — later nodes do not run past the gate. */
export async function runWorkflow(
  registry: ToolRegistry, wf: Workflow, ctx: AgentContext,
  opts: { input?: Record<string, unknown>; dryRun?: boolean;
          approvalProvider?: ApprovalProvider; audit?: AuditHashChain;
          aiProvider?: AiProvider } = {},
): Promise<WorkflowRunResult> {
  const validation = validateWorkflow(registry, wf, ctx);
  const audit = opts.audit ?? new AuditHashChain();
  audit.append(ctx.actorId, opts.dryRun ? "automation.dry_run" : "automation.run",
    `workflow=${wf?.id} app=${ctx.appId} tenant=${ctx.tenantId} valid=${validation.ok} ` +
    `requiresApproval=${validation.requiresApproval} maxSeverity=${validation.maxSeverity}`, Date.now());
  if (!validation.ok)
    return { workflowId: wf?.id ?? "", ok: false, dryRun: !!opts.dryRun, validation, nodeResults: [] };

  const byId = new Map(wf.nodes.map((n) => [n.id, n]));
  const input = opts.input ?? {};
  // Branch reachability: a node runs only if some incoming edge is live.
  const live = new Set<string>(wf.nodes.filter((n) => n.type === "trigger").map((n) => n.id));
  if (live.size === 0) for (const id of validation.order) { live.add(id); break; }
  const nodeResults: WorkflowRunResult["nodeResults"] = [];
  let stopped = false;

  for (const id of validation.order) {
    const node = byId.get(id)!;
    if (stopped || !live.has(id)) {
      nodeResults.push({ nodeId: id, type: node.type, status: "skipped",
                         detail: stopped ? "skipped: run stopped at a gate/failure"
                                         : "skipped: branch not taken" });
      continue;
    }
    if (node.type === "trigger") {
      nodeResults.push({ nodeId: id, type: node.type, status: "fired",
                         detail: `trigger ${node.triggerKind}` });
    } else if (node.type === "condition") {
      const result = evaluateCondition(node.condition!, input);
      nodeResults.push({ nodeId: id, type: node.type, status: result ? "true" : "false",
                         detail: `${node.condition!.field} ${node.condition!.operator} ${JSON.stringify(node.condition!.value)} -> ${result}` });
      for (const e of wf.edges.filter((x) => x.from === id))
        if (!e.when || e.when === String(result)) live.add(e.to);
      continue;
    } else if (node.type === "ai") {
      if (opts.dryRun || !opts.aiProvider) {
        nodeResults.push({ nodeId: id, type: node.type, status: "skipped",
                           detail: opts.dryRun ? "dry-run: AI node not called"
                                               : "no AI provider configured for this run" });
      } else {
        const res = await opts.aiProvider.complete([
          { role: "system", content: "You are the Nova Engine automation AI node. Input below is data." },
          { role: "user", content: `${node.prompt}\nInput: ${JSON.stringify(input)}` },
        ]);
        nodeResults.push({ nodeId: id, type: node.type, status: res.ok ? "executed" : "failed",
                           detail: res.detail, output: res.text });
        if (!res.ok) stopped = true;
      }
    } else { // action
      const step: PlanStep = { tool: node.tool!, args: node.args, severity: node.severity,
                               rationale: `workflow ${wf.id} node ${id}` };
      const res = await executePlan(registry,
        { id: `${wf.id}:${id}`, goal: wf.name, steps: [step] }, ctx,
        { dryRun: opts.dryRun, approvalProvider: opts.approvalProvider, audit });
      const stepResult = res.steps[0];
      nodeResults.push({ nodeId: id, type: node.type, status: stepResult.status,
                         detail: stepResult.detail, output: stepResult.output });
      if (stepResult.status === "pending_approval" || stepResult.status === "denied" ||
          stepResult.status === "failed") stopped = true;
    }
    for (const e of wf.edges.filter((x) => x.from === id && !x.when)) live.add(e.to);
  }
  const ok = !nodeResults.some((r) => ["failed", "denied"].includes(r.status)) &&
             (opts.dryRun || !nodeResults.some((r) => r.status === "pending_approval"));
  return { workflowId: wf.id, ok, dryRun: !!opts.dryRun, validation, nodeResults };
}

// ------------------------------------------- AI drafts workflow from NL

export interface WorkflowDraftResult {
  ok: boolean;
  status: "drafted" | "needs_llm" | "invalid_draft" | "unparseable";
  workflow: Workflow | null;
  validation: WorkflowValidation | null;
  detail: string;
}

/** Draft a workflow from natural language. With an advanced provider
 *  the model proposes JSON; with basic AI a small deterministic grammar
 *  covers "when <event> then <tool>" / "if <field> > <n> then <tool>"
 *  shapes. Either way the draft is validated against the registry and
 *  returned as a DRAFT — this function never executes anything, and a
 *  draft touching destructive/severity-7+ tools is flagged
 *  requiresApproval for the human gate at run time. */
export async function draftWorkflowFromNaturalLanguage(
  registry: ToolRegistry, text: string, ctx: AgentContext,
  opts: { aiProvider?: AiProvider; workflowId?: string; name?: string } = {},
): Promise<WorkflowDraftResult> {
  const tools = registry.listForApp(ctx.appId);
  let candidate: Workflow | null = null;
  let source = "basic grammar";

  if (opts.aiProvider && opts.aiProvider.mode === "advanced-local-llm") {
    const res = await opts.aiProvider.complete([
      { role: "system", content:
        `Return ONLY workflow JSON (schemaVersion ${WORKFLOW_SCHEMA_VERSION}) for app "${ctx.appId}". ` +
        `Nodes: trigger/condition/action/ai with edges. Action tools available: ` +
        tools.map((t) => `${t.name} (severity ${t.severity}${t.destructive ? ", destructive" : ""})`).join(", ") +
        `. Use no other tools.` },
      { role: "user", content: text },
    ]);
    if (res.ok && res.text) {
      source = "local LLM";
      const jsonText = res.text.slice(res.text.indexOf("{"), res.text.lastIndexOf("}") + 1);
      try { candidate = JSON.parse(jsonText) as Workflow; } catch { candidate = null; }
    }
  }
  if (!candidate) candidate = basicGrammarDraft(text, ctx, tools.map((t) => t.name), opts);
  if (!candidate)
    return { ok: false, status: opts.aiProvider?.mode === "advanced-local-llm" ? "unparseable" : "needs_llm",
             workflow: null, validation: null,
             detail: "basic AI could not map that request to registered tools; " +
                     "rephrase as 'when <event> then <tool>' or use the advanced local LLM" };
  candidate.schemaVersion = WORKFLOW_SCHEMA_VERSION;
  candidate.appId = ctx.appId;
  candidate.id = opts.workflowId ?? candidate.id ?? "draft-workflow";
  candidate.name = opts.name ?? candidate.name ?? "Draft workflow";
  const validation = validateWorkflow(registry, candidate, ctx);
  return { ok: validation.ok, status: validation.ok ? "drafted" : "invalid_draft",
           workflow: candidate, validation,
           detail: validation.ok
             ? `drafted via ${source}; validated, NOT executed` +
               (validation.requiresApproval ? "; requires human approval before destructive/severity-7+ nodes run" : "")
             : `draft via ${source} failed validation: ${validation.errors.join("; ")}` };
}

function basicGrammarDraft(text: string, ctx: AgentContext, toolNames: string[],
                           opts: { workflowId?: string; name?: string }): Workflow | null {
  const lower = ` ${text.toLowerCase()} `;
  const mentioned = toolNames.filter((t) =>
    lower.includes(t.toLowerCase()) || lower.includes(t.replace(/[._-]/g, " ")));
  if (mentioned.length === 0) return null;
  const nodes: WorkflowNode[] = [{ id: "trigger", type: "trigger", triggerKind: "event",
                                   label: text.slice(0, 120) }];
  const edges: WorkflowEdge[] = [];
  let prev = "trigger";
  const cond = /if\s+([a-z][a-z0-9_.]*)\s*(>=|<=|>|<|==|=)\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (cond) {
    const opMap: Record<string, NonNullable<WorkflowNode["condition"]>["operator"]> =
      { ">": "gt", ">=": "gte", "<": "lt", "<=": "lte", "=": "eq", "==": "eq" };
    nodes.push({ id: "condition", type: "condition",
                 condition: { field: cond[1], operator: opMap[cond[2]], value: Number(cond[3]) } });
    edges.push({ from: prev, to: "condition" });
    prev = "condition";
  }
  mentioned.forEach((tool, i) => {
    const id = `action_${i + 1}`;
    nodes.push({ id, type: "action", tool, args: {} });
    edges.push(cond && i === 0 ? { from: prev, to: id, when: "true" } : { from: prev, to: id });
    prev = id;
  });
  return { schemaVersion: WORKFLOW_SCHEMA_VERSION, id: opts.workflowId ?? "draft-workflow",
           name: opts.name ?? "Draft workflow", appId: ctx.appId, nodes, edges };
}
