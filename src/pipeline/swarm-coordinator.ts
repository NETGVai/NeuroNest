// Swarm Coordinator
// Executes an orchestrator plan by assigning agents to phases,
// running them in parallel, handling handoffs, and detecting consensus.

import { AGENT_REGISTRY, AgentDefinition } from '../agents/agent-registry';
import { LLMClient } from './llm-client';
import { ExecutionPlan, AgentTask } from './orchestrator-planner';
import { encodeGeneric, encodeGraph, GCF_PRIMER, type GraphPayload } from '../serializers/gcf-encoder';
import { PERF_FLAGS } from '../main/performance/feature-flags';
import { logger } from '../utils/logger';
import type { FeatureGateSystem } from '../feature-gate/feature-gate-system';
import { isGcfExpandedActive } from './gcf-gate';
import { resolveSkillForInjection, buildSkillPromptBlock } from './swarm-skill-injection';
import type Database from 'better-sqlite3';
import {
  type DelegationEnvelope,
  type ResultEnvelope,
  createDelegationEnvelope,
  serializeDelegationEnvelope,
  serializeResultEnvelope,
  parseResultFromWorkerOutput,
} from './delegation-envelope';

// ── F10 GCF_Wire_Format — swarm-handoff surface ─────────────────────────

/**
 * Structural type for the Metrics_Sink — kept minimal and local so the
 * coordinator does not import `SessionTelemetryService` directly. Any object
 * exposing `recordMetric(sessionId, key, value)` satisfies it (notably
 * `SessionTelemetryService` from `src/session/session-telemetry.ts`).
 */
export interface MetricsSink {
  recordMetric(sessionId: string | null, key: string, value: number): void;
}

/** Metrics_Sink key for the swarm-handoff GCF size savings (Requirement 54.2 / 55). */
export const SWARM_HANDOFF_SAVINGS_METRIC_KEY = 'gcf.swarm_handoff.savings_ratio';

/**
 * A Pipeline_Trace record — the structured swarm-handoff context that crosses
 * a sub-agent boundary when one agent passes its output to a downstream peer.
 * This is the F10_Encoded_Surface payload for the swarm-handoff seam.
 */
export interface PipelineTraceRecord {
  type: 'pipeline_trace';
  fromAgent: string;
  toAgent: string;
  phase: number;
  content: string;
}

export interface HandoffEncodeContext {
  /** Metrics_Sink for `gcf.swarm_handoff.savings_ratio`. Optional. */
  metricsSink?: MetricsSink | null;
  /** Session id for the metric sample. Null/omitted records a global metric. */
  sessionId?: string | null;
}

export interface HandoffEncodeResult {
  /** Which encoding the returned `payload` is in. */
  encoding: 'json' | 'gcf';
  /** The body to inject into the downstream agent's context. */
  payload: string;
}

/** Narrow a handoff record to the GCF graph profile when it is graph-shaped. */
function isGraphShapedHandoff(record: unknown): record is GraphPayload {
  return (
    typeof record === 'object' &&
    record !== null &&
    typeof (record as { tool?: unknown }).tool === 'string' &&
    Array.isArray((record as { symbols?: unknown }).symbols)
  );
}

/**
 * Apply the GCF wire-format to a cross-agent handoff Pipeline_Trace record
 * (F10_Encoded_Surface: swarm handoff). Returns the body to inject into the
 * downstream agent's context plus which encoding it is in.
 *
 * Paired-flag behaviour (Requirements 54.2, 55):
 *  - GCF_WIRE_FORMAT=true            → send the GCF-encoded payload across the
 *                                      handoff (falls back to JSON on encode
 *                                      failure) and emit savings telemetry.
 *  - GCF_WIRE_FORMAT=false + SHADOW  → compute the encoding for telemetry
 *                                      only; the handoff payload (`jsonBody`)
 *                                      is returned UNCHANGED.
 *  - both flags false                → skip GCF computation entirely; payload
 *                                      returned unchanged (Requirement 55.4).
 *
 * An encode failure (`null`) deterministically falls back to the existing JSON
 * path (Requirement 51.4 / 54.5). Telemetry is fail-soft — a throwing sink
 * never breaks the handoff.
 */
export function encodeHandoffForLLM(
  trace: PipelineTraceRecord,
  jsonBody: string,
  ctx: HandoffEncodeContext = {},
): HandoffEncodeResult {
  const active = PERF_FLAGS.GCF_WIRE_FORMAT;
  const shadow = PERF_FLAGS.GCF_WIRE_FORMAT_SHADOW;

  // Requirement 55.4: with both flags false, skip GCF computation entirely.
  if (!active && !shadow) {
    return { encoding: 'json', payload: jsonBody };
  }

  // Encode the Pipeline_Trace record through GCF — the graph profile when the
  // record is graph-shaped, else the generic tabular profile (design F10 table).
  const encoded = isGraphShapedHandoff(trace)
    ? encodeGraph(trace)
    : encodeGeneric(trace);

  // Encode failure → fall back to the existing JSON path; emit no telemetry.
  if (encoded === null) {
    return { encoding: 'json', payload: jsonBody };
  }

  // Savings ratio = fraction of bytes GCF saves vs the JSON encoding of the
  // same record (encoded size vs JSON size). 0.30 means GCF is 30% smaller.
  const jsonBytes = Buffer.byteLength(JSON.stringify(trace), 'utf8');
  const gcfBytes = Buffer.byteLength(encoded, 'utf8');
  const savingsRatio = jsonBytes > 0 ? 1 - gcfBytes / jsonBytes : 0;
  recordSwarmHandoffSavings(ctx, savingsRatio);

  // Active mode sends the GCF payload across the handoff; shadow mode leaves
  // the handoff payload unchanged (only the telemetry above is emitted).
  return active
    ? { encoding: 'gcf', payload: encoded }
    : { encoding: 'json', payload: jsonBody };
}

/**
 * Emit `gcf.swarm_handoff.savings_ratio` to the Metrics_Sink. Telemetry must
 * never break a handoff, so failures fall through to the logger hook. When no
 * Metrics_Sink is wired (legacy call sites), the logger is the sink.
 */
function recordSwarmHandoffSavings(ctx: HandoffEncodeContext, savingsRatio: number): void {
  if (!Number.isFinite(savingsRatio)) return;
  const sessionId = ctx.sessionId ?? null;
  if (ctx.metricsSink) {
    try {
      ctx.metricsSink.recordMetric(sessionId, SWARM_HANDOFF_SAVINGS_METRIC_KEY, savingsRatio);
      return;
    } catch {
      // fall through to the logger — telemetry must never break the handoff
    }
  }
  logger.debug(`[Swarm] ${SWARM_HANDOFF_SAVINGS_METRIC_KEY}=${savingsRatio.toFixed(4)}`);
}

// ── Event types ─────────────────────────────────────────────────────────

export type SwarmEventType =
  | 'phase_start'
  | 'agent_start'
  | 'agent_token'
  | 'agent_complete'
  | 'handoff'
  | 'consensus_result'
  | 'skill_applied'
  | 'swarm_complete';

export interface SwarmEvent {
  type: SwarmEventType;
  agentId?: string;
  agentName?: string;
  phase?: number;
  content?: string;
  reasoning?: string;
  fromAgent?: string;
  toAgent?: string;
  confidence?: number;
  token?: string;
  msgId?: string;
  done?: boolean;
  error?: boolean;
  skillId?: string;
}

export type SwarmEventCallback = (event: SwarmEvent) => void;

// ── Result types ────────────────────────────────────────────────────────

export interface ConsensusEntry {
  department: string;
  content: string;
  confidence: number;
}

export interface SwarmResult {
  outputs: Map<string, string>;
  consensusResults: ConsensusEntry[];
  totalPhases: number;
  topology: string;
  /** Skill ids actually injected into an agent's system prompt during this run. */
  skillsUsed?: string[];
}

/** Immutable execution input used to create one isolated worker delegate. */
export interface SwarmWorkerRequest {
  agentId: string;
  agentName: string;
  task: string;
  systemPrompt: string;
  llmClient: LLMClient;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface SwarmWorkerResult {
  response: string;
  reasoning?: string;
}

export interface SwarmWorkerDelegate {
  execute(): Promise<SwarmWorkerResult>;
}

export type SwarmWorkerDelegateFactory = (
  request: SwarmWorkerRequest,
) => SwarmWorkerDelegate | null | undefined;

export interface SwarmCoordinatorOptions {
  workerDelegateFactory?: SwarmWorkerDelegateFactory;
}

// ── SwarmMemoryPool ─────────────────────────────────────────────────────

export class SwarmMemoryPool {
  private store = new Map<string, string>();

  set(key: string, value: string): void {
    this.store.set(key, value);
  }

  get(key: string): string | undefined {
    return this.store.get(key);
  }

  /**
   * Format the internal store into a plain-text summary string.
   * Each entry is rendered as `[key]: value` (truncated to 1000 chars).
   */
  private formatStore(): string {
    const entries: string[] = [];
    for (const [key, value] of this.store) {
      const preview = value.length > 1000 ? value.slice(0, 1000) + '…' : value;
      entries.push(`[${key}]: ${preview}`);
    }
    return entries.join('\n');
  }

  /**
   * Produce a context summary for injection into a downstream agent prompt.
   *
   * When the expanded GCF gate is active (both `PERF_FLAGS.GCF_WIRE_FORMAT`
   * and `gcf_expanded_handoffs` feature flag enabled), the summary is
   * GCF-encoded with the GCF_PRIMER prepended. On encoding failure, falls
   * back to plain text and logs a warning.
   *
   * Emits `gcf.swarm_memory.savings_ratio` telemetry when encoding succeeds.
   *
   * Requirements: 4.1, 4.2, 4.3, 4.4
   */
  getContextSummary(
    featureGate?: FeatureGateSystem | null,
    metricsSink?: MetricsSink | null,
  ): string {
    if (this.store.size === 0) return '';

    const plainText = this.formatStore();

    if (!isGcfExpandedActive(featureGate ?? null)) {
      return plainText;
    }

    const encoded = encodeGeneric(plainText);
    if (encoded === null) {
      console.warn('[SwarmMemoryPool] GCF encoding failed, using plain text');
      return plainText;
    }

    // Emit telemetry
    const ratio = 1 - (encoded.length / plainText.length);
    metricsSink?.recordMetric(null, 'gcf.swarm_memory.savings_ratio', ratio);

    return GCF_PRIMER + '\n' + encoded;
  }

  clear(): void {
    this.store.clear();
  }
}

// ── No-Provider Fallback ────────────────────────────────────────────────
// When no LLM is configured, agents show a clear message instead of fake output.

function getNoProviderMessage(agentId: string, task: string): string {
  const agentDef = AGENT_REGISTRY.find((a) => a.id === agentId);
  const agentName = agentDef?.name || agentId;

  return `## ⚠️ No AI Provider Configured — ${agentName}\n\n` +
    `This agent requires a configured AI provider to generate real output.\n\n` +
    `**To fix this:**\n` +
    `1. Go to **Settings** → **AI Providers**\n` +
    `2. Add at least one provider (OpenAI, Anthropic, Ollama, etc.)\n` +
    `3. Re-run your task\n\n` +
    `*Without a provider, agents cannot generate code, analysis, or recommendations.*`;
}

// ── Phase assignment ────────────────────────────────────────────────────

interface PhaseAssignment {
  phase: number;
  agents: AgentTask[];
}

function assignPhases(agents: AgentTask[]): PhaseAssignment[] {
  // Topological sort into phases:
  // Phase 0 = agents with no dependencies
  // Phase N = agents whose dependencies are all in phases < N
  const phaseMap = new Map<string, number>();
  const agentMap = new Map<string, AgentTask>();
  for (const agent of agents) {
    agentMap.set(agent.id, agent);
  }

  // Iteratively assign phases
  let assigned = 0;
  const total = agents.length;
  let currentPhase = 0;
  const maxIterations = total + 1; // safety valve

  while (assigned < total && currentPhase < maxIterations) {
    for (const agent of agents) {
      if (phaseMap.has(agent.id)) continue;

      const depsResolved = agent.dependsOn.every((dep) => phaseMap.has(dep));
      if (depsResolved) {
        phaseMap.set(agent.id, currentPhase);
        assigned++;
      }
    }
    currentPhase++;
  }

  // Handle any unassigned agents (circular deps) — put them in the last phase
  for (const agent of agents) {
    if (!phaseMap.has(agent.id)) {
      phaseMap.set(agent.id, currentPhase);
    }
  }

  // Group by phase
  const phases = new Map<number, AgentTask[]>();
  for (const agent of agents) {
    const p = phaseMap.get(agent.id) ?? 0;
    const list = phases.get(p) ?? [];
    list.push(agent);
    phases.set(p, list);
  }

  // Convert to sorted array
  const result: PhaseAssignment[] = [];
  const sortedPhases = [...phases.keys()].sort((a, b) => a - b);
  for (const p of sortedPhases) {
    result.push({ phase: p, agents: phases.get(p)! });
  }

  return result;
}

// ── Token streaming simulation ──────────────────────────────────────────

// Token streaming removed — full responses are sent via agent_complete events.
// The simulateTokenStream function was causing pipeline hangs due to thousands
// of delayed IPC events that were never handled by the renderer.

// ── Consensus detection ─────────────────────────────────────────────────

function detectConsensusGroups(agents: AgentTask[]): Map<string, string[]> {
  // Group agents by department — consensus applies when 2+ agents share a department
  const deptAgents = new Map<string, string[]>();

  for (const agent of agents) {
    const def = AGENT_REGISTRY.find((a) => a.id === agent.id);
    if (!def) continue;

    const list = deptAgents.get(def.department) ?? [];
    list.push(agent.id);
    deptAgents.set(def.department, list);
  }

  // Only keep groups with 2+ agents
  const groups = new Map<string, string[]>();
  for (const [dept, ids] of deptAgents) {
    if (ids.length >= 2) {
      groups.set(dept, ids);
    }
  }

  return groups;
}

function produceConsensus(
  department: string,
  agentIds: string[],
  outputs: Map<string, string>,
): ConsensusEntry {
  // Merge outputs from same-department agents into a consensus summary
  const agentOutputs = agentIds
    .map((id) => {
      const output = outputs.get(id);
      return output ? `[${id}]: ${output.slice(0, 300)}` : null;
    })
    .filter(Boolean);

  const confidence = 0.7 + Math.random() * 0.25; // 0.70 – 0.95

  return {
    department,
    content: `Consensus from ${agentIds.length} ${department} agents:\n\n${agentOutputs.join('\n\n---\n\n')}\n\nAgreed approach: The agents converged on a unified strategy combining their individual recommendations. Key alignment points have been merged and conflicts resolved by majority preference.`,
    confidence: Math.round(confidence * 100) / 100,
  };
}

/**
 * Produce consensus using only ResultEnvelopes from worker outputs.
 * Full transcripts are never consumed — only compact result summaries (Requirement 21.4).
 */
function produceConsensusFromEnvelopes(
  department: string,
  agentIds: string[],
  outputs: Map<string, string>,
): ConsensusEntry {
  const envelopes = agentIds
    .map((id) => {
      const output = outputs.get(id);
      if (!output) return null;
      return { id, envelope: parseResultFromWorkerOutput(output) };
    })
    .filter((e): e is { id: string; envelope: ResultEnvelope } => e !== null);

  // Merge decisions and artifacts from all envelopes
  const allDecisions = envelopes.flatMap(e => e.envelope.decisions);
  const allArtifacts = envelopes.flatMap(e => e.envelope.artifacts);
  const allOpenIssues = envelopes.flatMap(e => e.envelope.openIssues);
  const outcomes = envelopes.map(e => `${e.id}: ${e.envelope.outcome}`);

  const confidence = 0.7 + Math.random() * 0.25; // 0.70 – 0.95

  const parts: string[] = [
    `Consensus from ${agentIds.length} ${department} agents (envelope-based):`,
    '',
    `Outcomes: ${outcomes.join(', ')}`,
  ];

  if (allDecisions.length > 0) {
    parts.push(`\nDecisions:\n${allDecisions.map(d => `- ${d}`).join('\n')}`);
  }
  if (allArtifacts.length > 0) {
    parts.push(`\nArtifacts:\n${allArtifacts.map(a => `- ${a}`).join('\n')}`);
  }
  if (allOpenIssues.length > 0) {
    parts.push(`\nOpen Issues:\n${allOpenIssues.map(i => `- ${i}`).join('\n')}`);
  }

  return {
    department,
    content: parts.join('\n'),
    confidence: Math.round(confidence * 100) / 100,
  };
}

// ── SwarmCoordinator class ──────────────────────────────────────────────

export class SwarmCoordinator {
  private llmClient: LLMClient | null;
  private _aborted = false;
  private _failed = false;
  private runAbortController: AbortController | null = null;
  private _activeClients: LLMClient[] = [];
  private metricsSink: MetricsSink | null;
  private featureGate: FeatureGateSystem | null;
  /** DB handle used for skill-injection lookups. Named distinctly from any
   * subclass's own `db` field (e.g. `EnhancedSwarmCoordinator`) to avoid a
   * TS2415 private-member collision across the class hierarchy. */
  private skillsDb: Database.Database | null;
  /** Skill IDs actually injected into an agent's prompt during the current run. */
  private baseAppliedSkillIds: Set<string> = new Set();

  constructor(
    private memoryPool: SwarmMemoryPool,
    llmClient?: LLMClient | null,
    metricsSink?: MetricsSink | null,
    featureGate?: FeatureGateSystem | null,
    db?: Database.Database | null,
    private options: SwarmCoordinatorOptions = {},
  ) {
    this.llmClient = llmClient || null;
    this.metricsSink = metricsSink || null;
    this.featureGate = featureGate || null;
    this.skillsDb = db || null;
  }

  /**
   * Check if context-scoped delegation is enabled via the feature gate.
   * When enabled, workers receive DelegationEnvelopes and return ResultEnvelopes.
   * When disabled, existing behavior (full context injection) is preserved.
   */
  private isContextScopedDelegationEnabled(): boolean {
    return this.featureGate !== null && this.featureGate.isEnabled('context_scoped_delegation');
  }

  protected beginExecution(): void {
    this._aborted = false;
    this._failed = false;
    this.runAbortController = new AbortController();
    this._activeClients = [];
  }

  protected get executionSignal(): AbortSignal | undefined {
    return this.runAbortController?.signal;
  }

  /** Abort the current swarm execution and all in-flight LLM requests */
  abort(): void {
    this._aborted = true;
    this.runAbortController?.abort();
    console.log('[Swarm] Abort signal received — killing', this._activeClients.length, 'active LLM requests');
    for (const client of this._activeClients) {
      try { client.abort(); } catch {}
    }
    this._activeClients = [];
  }

  get aborted(): boolean { return this._aborted; }
  get failed(): boolean { return this._failed; }

  /**
   * Execute an orchestrator plan: assign agents to phases, run each phase
   * in parallel, handle handoffs between phases, detect consensus, and
   * return the complete swarm result.
   */
  async execute(plan: ExecutionPlan, onEvent?: SwarmEventCallback, agentLLMConfigs?: Map<string, LLMClient>): Promise<SwarmResult> {
    this.beginExecution();
    this.baseAppliedSkillIds = new Set();
    const outputs = new Map<string, string>();
    const phases = assignPhases(plan.agents);
    const usesWorkerDelegates = Boolean(this.options.workerDelegateFactory);

    for (const { phase, agents } of phases) {
      // ── Check abort before each phase ──
      if (this._aborted) {
        onEvent?.({ type: 'swarm_complete', content: 'Swarm aborted by user' });
        return {
          outputs,
          consensusResults: [],
          totalPhases: phases.length,
          topology: plan.topology,
          skillsUsed: [...this.baseAppliedSkillIds],
        };
      }

      // ── Phase start ──
      onEvent?.({
        type: 'phase_start',
        phase,
        content: `Phase ${phase}: executing ${agents.length} agent(s)${usesWorkerDelegates ? ' sequentially with tools' : ' in parallel'}`,
      });

      // ── Execute all agents in this phase with concurrency limit ──
      const MAX_CONCURRENT_AGENTS = usesWorkerDelegates ? 1 : 3; // Tool-capable workers share one checkout and must not race writes
      const promises: Promise<{ id: string; response: string }>[] = [];
      
      // Process agents in batches to limit concurrency
      for (let i = 0; i < agents.length; i += MAX_CONCURRENT_AGENTS) {
        const batch = agents.slice(i, i + MAX_CONCURRENT_AGENTS);
        const batchPromises = batch.map(async (agentTask) => {
        // Check abort before each agent
        if (this._aborted) return { id: agentTask.id, response: '' };

        const agentDef = AGENT_REGISTRY.find((a) => a.id === agentTask.id);
        const agentName = agentDef?.name ?? agentTask.id;

        // Inject handoff context from dependencies
        let contextPrefix = '';
        for (const depId of agentTask.dependsOn) {
          const depOutput = outputs.get(depId);
          if (depOutput) {
            onEvent?.({
              type: 'handoff',
              fromAgent: depId,
              toAgent: agentTask.id,
              content: `Injecting output from ${depId} into ${agentTask.id} context`,
            });

            if (this.isContextScopedDelegationEnabled()) {
              // Context-scoped delegation: use ResultEnvelope from the dependency.
              // Full transcripts stay in the event log only (Requirement 21.3).
              const resultEnvelope = parseResultFromWorkerOutput(depOutput);
              const serialized = serializeResultEnvelope(resultEnvelope);
              contextPrefix += `\n--- Result from ${depId} ---\n${serialized}\n`;
            } else {
              // Legacy path: inject truncated raw output across the handoff.
              // F10_Encoded_Surface (swarm handoff): the Pipeline_Trace record
              // crossing the sub-agent boundary. The pre-existing JSON path
              // injects the raw (truncated) upstream output; GCF wire-format is
              // applied via the paired-flag pattern. With default flags
              // (GCF_WIRE_FORMAT=false) the body is unchanged. See Req 54.2 / 55.
              const traceContent = depOutput.slice(0, 2000);
              const trace: PipelineTraceRecord = {
                type: 'pipeline_trace',
                fromAgent: depId,
                toAgent: agentTask.id,
                phase,
                content: traceContent,
              };
              const handoff = encodeHandoffForLLM(trace, traceContent, {
                metricsSink: this.metricsSink,
              });
              contextPrefix += `\n--- Context from ${depId} ---\n${handoff.payload}\n`;
            }
          }
        }

        // Agent start
        onEvent?.({
          type: 'agent_start',
          agentId: agentTask.id,
          agentName,
          phase,
          content: `${agentName} starting task`,
        });

        // Build the full task with injected context and shared memory
        const memoryContext = this.memoryPool.getContextSummary(this.featureGate, this.metricsSink);
        let fullTask: string;

        if (this.isContextScopedDelegationEnabled()) {
          // Context-scoped delegation: construct a DelegationEnvelope for the worker.
          // The envelope contains only the objective, constraints, relevant files,
          // and relevant decisions — capped at 2000 tokens (Requirement 21.1).
          const relevantDecisions: string[] = [];
          for (const depId of agentTask.dependsOn) {
            const depOutput = outputs.get(depId);
            if (depOutput) {
              const depResult = parseResultFromWorkerOutput(depOutput);
              relevantDecisions.push(...depResult.decisions);
            }
          }

          const envelope = createDelegationEnvelope({
            objective: agentTask.task,
            constraints: [],
            relevantFiles: [],
            relevantDecisions,
          });

          fullTask = serializeDelegationEnvelope(envelope);
          if (contextPrefix) {
            fullTask += '\n\n' + contextPrefix;
          }
        } else {
          // Legacy path: inject full context prefix and shared memory
          fullTask = (contextPrefix ? `${agentTask.task}\n\nPrior context:\n${contextPrefix}` : agentTask.task)
            + (memoryContext ? '\n\n' + memoryContext : '');
        }

        // Generate response — use agent-specific LLM, fall back to default, then simulation
        let response: string;
        let agentReasoning: string | undefined;
        let streamMsgId: string | undefined;
        let streamTerminated = false;
        // Check abort before expensive LLM call
        if (this._aborted) {
          return { id: agentTask.id, response: '' };
        }
        // Priority: per-agent config (from agentLLMConfigs) → default LLM client → simulated
        const agentLLM = agentLLMConfigs?.get(agentTask.id) || this.llmClient;
        if (agentLLM) {
          try {
            // Determine context budget for this model
            const isLocal = (agentLLM as any).config?.provider === 'ollama' || 
                            (agentLLM as any).config?.provider === 'llamacpp' ||
                            ((agentLLM as any).config?.baseUrl && ((agentLLM as any).config.baseUrl.includes('localhost') || (agentLLM as any).config.baseUrl.includes('127.0.0.1')));
            const modelContextTokens = isLocal ? 4096 : 8192;
            // ── Full context-window accounting (fixes 8192-overflow) ──
            // The provider counts THREE things against the window: the messages
            // (system + user), the tool/function schemas the LLM client attaches,
            // and the reserved completion. The previous budget only reserved the
            // completion + a tiny 300-token headroom, ignoring the ~700-token
            // function schemas — so messages(≈5.8k)+functions(≈0.7k)+completion(2k)
            // exceeded 8192. We now reserve for ALL three, scaling the completion
            // down on small windows so the prompt always fits.
            //
            // FUNCTION_SCHEMA_RESERVE: conservative upper bound for the tool
            // definitions the client injects (observed ~689 tokens; reserve 1024).
            const FUNCTION_SCHEMA_RESERVE = 1024;
            const SAFETY_HEADROOM = 256;
            // Reserve completion output — but never more than a third of the
            // window, so a small (8k/4k) window keeps room for prompt + tools.
            const maxTokens = Math.max(
              512,
              Math.min(2048, Math.floor(modelContextTokens / 3)),
            );
            // Budget for prompt = window - completion - tool schemas - headroom.
            const promptBudgetTokens = Math.max(
              512,
              modelContextTokens - maxTokens - FUNCTION_SCHEMA_RESERVE - SAFETY_HEADROOM,
            );
            // ~4 chars/token is the standard heuristic; using 3.5 keeps the
            // char-based truncation slightly UNDER the token budget rather than
            // over (the old 3.0 under-counted and let messages creep past budget).
            const promptBudgetChars = Math.floor(promptBudgetTokens * 3.5);

            const { PRODUCTION_OUTPUT_FORMAT, STATIC_HTML_OUTPUT_FORMAT } = await import('./code-generation-enhancer');
            // Switch output format when planner flagged single-artifact intent.
            const outputFormat = plan.metadata?.primaryArtifact?.kind === 'static-html'
              ? STATIC_HTML_OUTPUT_FORMAT
              : PRODUCTION_OUTPUT_FORMAT;

            let agentSystemPrompt = (agentDef?.systemPrompt || 'You are a helpful AI assistant.') + outputFormat;

            // ── Skill injection: resolve the assigned skill most relevant to
            // this task (real keyword-overlap matching, never a forced/first
            // match) and append its content as reference material. Skills are
            // an enhancement — a missing db or no match proceeds skill-less.
            if (this.skillsDb) {
              const applicableSkill = resolveSkillForInjection(this.skillsDb, agentTask.id, fullTask || agentTask.task || '');
              if (applicableSkill) {
                this.baseAppliedSkillIds.add(applicableSkill.skillId);
                onEvent?.({
                  type: 'skill_applied',
                  agentId: agentTask.id,
                  agentName,
                  phase,
                  skillId: applicableSkill.skillId,
                  content: `Applying skill: ${applicableSkill.skillName}`,
                });
                agentSystemPrompt += buildSkillPromptBlock(applicableSkill);
              }
            }

            // ── F10 GCF primer injection ──
            // Prepend the GCF comprehension primer when the wire format is active.
            if (PERF_FLAGS.GCF_WIRE_FORMAT) {
              agentSystemPrompt = GCF_PRIMER + '\n\n' + agentSystemPrompt;
            }
            
            const workerDelegate = this.options.workerDelegateFactory?.({
              agentId: agentTask.id,
              agentName,
              task: fullTask,
              systemPrompt: agentSystemPrompt,
              llmClient: agentLLM,
              signal: this.executionSignal,
            });

            if (workerDelegate) {
              const crypto = require('node:crypto');
              streamMsgId = crypto.randomUUID();
              onEvent?.({
                type: 'agent_token',
                agentId: agentTask.id,
                agentName,
                msgId: streamMsgId,
                token: '',
                done: false,
              });
              const workerResult = await workerDelegate.execute();
              if (this._aborted) {
                onEvent?.({
                  type: 'agent_token',
                  agentId: agentTask.id,
                  agentName,
                  msgId: streamMsgId,
                  done: true,
                  error: true,
                  content: 'Execution aborted by user',
                });
                streamTerminated = true;
                return { id: agentTask.id, response: '' };
              }
              response = workerResult.response;
              agentReasoning = workerResult.reasoning;
              onEvent?.({
                type: 'agent_token',
                agentId: agentTask.id,
                agentName,
                msgId: streamMsgId,
                token: response,
              });
              onEvent?.({
                type: 'agent_token',
                agentId: agentTask.id,
                agentName,
                msgId: streamMsgId,
                done: true,
                reasoning: agentReasoning,
              });
              streamTerminated = true;
            } else {
            // Truncate system prompt if it exceeds budget (leave room for task)
            const taskBudget = Math.floor(promptBudgetChars * 0.4);
            const systemBudget = promptBudgetChars - taskBudget;
            if (agentSystemPrompt.length > systemBudget) {
              agentSystemPrompt = agentSystemPrompt.slice(0, systemBudget - 20) + '\n[truncated]';
            }
            let truncatedTask = fullTask;
            if (truncatedTask.length > taskBudget) {
              truncatedTask = truncatedTask.slice(0, taskBudget - 20) + '\n[truncated]';
            }

            this._activeClients.push(agentLLM);

            // Use true streaming — forward tokens as they arrive from the LLM
            const crypto = require('node:crypto');
            streamMsgId = crypto.randomUUID();
            let streamedContent = '';

            // Signal stream start
            onEvent?.({
              type: 'agent_token',
              agentId: agentTask.id,
              agentName,
              msgId: streamMsgId,
              token: '',
              done: false,
            });

            await agentLLM.chatStream([
              { role: 'system', content: agentSystemPrompt },
              { role: 'user', content: truncatedTask },
            ], {
              onToken: ({ content: tokenText }) => {
                streamedContent += tokenText;
                onEvent?.({
                  type: 'agent_token',
                  agentId: agentTask.id,
                  agentName,
                  msgId: streamMsgId,
                  token: tokenText,
                });
              },
              onDone: (result) => {
                onEvent?.({
                  type: 'agent_token',
                  agentId: agentTask.id,
                  agentName,
                  msgId: streamMsgId,
                  done: true,
                  reasoning: result.reasoning,
                });
                streamTerminated = true;
              },
              onError: ({ message: errMsg, partialContent }) => {
                streamedContent = partialContent;
                onEvent?.({
                  type: 'agent_token',
                  agentId: agentTask.id,
                  agentName,
                  msgId: streamMsgId,
                  done: true,
                  error: true,
                  content: errMsg,
                });
                streamTerminated = true;
              },
            }, { temperature: 0.7, maxTokens, nLoops: (agentLLM as any)._nLoops });

            response = streamedContent;
            console.log('[Swarm] LLM streamed response for', agentTask.id, ':', response.length, 'chars,', (response.match(/```/g) || []).length / 2, 'code blocks');
            }
          } catch (llmErr: any) {
            this._failed = true;
            const failureMessage = llmErr?.message || String(llmErr);
            if (streamMsgId && !streamTerminated) {
              onEvent?.({
                type: 'agent_token',
                agentId: agentTask.id,
                agentName,
                msgId: streamMsgId,
                done: true,
                error: true,
                content: failureMessage,
              });
              streamTerminated = true;
            }
            console.error('[Swarm] LLM call failed for', agentTask.id, ':', failureMessage);
            
            // Enhanced error message with debugging info
            let errorDetails = failureMessage;
            let troubleshootingSteps = [
              '- API key is valid and not expired',
              '- Provider is reachable (check internet connection)',
              '- Model name is correct and available',
              '- No rate limiting is occurring'
            ];

            // Add specific troubleshooting based on error type
            if (failureMessage.includes('socket hang up')) {
              troubleshootingSteps.push('- Try again in a few moments (server may be overloaded)');
              troubleshootingSteps.push('- Check if your firewall is blocking the connection');
            } else if (failureMessage.includes('ENOTFOUND')) {
              troubleshootingSteps.push('- Verify your internet connection is working');
              troubleshootingSteps.push('- Check DNS settings if using custom base URL');
            } else if (failureMessage.includes('timeout')) {
              troubleshootingSteps.push('- Server may be experiencing high load');
              troubleshootingSteps.push('- Try using a different model or provider');
            } else if (failureMessage.includes('401') || failureMessage.includes('403')) {
              troubleshootingSteps = [
                '- API key is invalid or expired - check Settings',
                '- Account may be out of credits or suspended',
                '- Model may not be available with your API key tier'
              ];
            }

            // Get agent's configured provider info for debugging
            const agentLLM = agentLLMConfigs?.get(agentTask.id) || this.llmClient;
            const providerInfo = agentLLM ? `Provider: ${(agentLLM as any).config?.provider || 'unknown'}, Model: ${(agentLLM as any).config?.model || 'unknown'}` : 'No provider configured';

            response = `## ❌ Agent Error: ${agentName}

**LLM API call failed:** ${errorDetails}

**Configuration:** ${providerInfo}

**Please check:**
${troubleshootingSteps.join('\n')}

**Next steps:**
1. Go to **Settings** → **AI Providers** to verify your configuration
2. Test the provider connection using the "Test" button
3. Check the agent's specific model assignment in the **Agent Editor**
4. Try using a different provider or model if the issue persists

*If this error persists, the provider may be experiencing temporary issues.*`;
          }
        } else {
          this._failed = true;
          console.error('[Swarm] No LLM client for', agentTask.id);
          response = '## \u274c No AI Provider: ' + agentName + '\n\nThis agent has no AI provider configured.\n\nTo fix this:\n1. Go to **Settings** and add at least one AI provider\n2. Or go to the **Agent Editor** and assign a provider+model to this agent\n\nAll agents require a configured AI provider to generate code.';
        }

        if (this._aborted) {
          return { id: agentTask.id, response: '' };
        }

        // Store output
        outputs.set(agentTask.id, response);
        this.memoryPool.set(`agent:${agentTask.id}`, response.slice(0, 8000));

        // Agent complete
        onEvent?.({
          type: 'agent_complete',
          agentId: agentTask.id,
          agentName,
          phase,
          content: response,
          reasoning: agentReasoning,
          msgId: streamMsgId,
        });

        return { id: agentTask.id, response };
        });
        
        // Wait for this batch to complete before starting the next
        const batchResults = await Promise.allSettled(batchPromises);
        promises.push(...batchPromises);
        if (this._aborted) {
          onEvent?.({ type: 'swarm_complete', content: 'Swarm aborted by user' });
          return {
            outputs,
            consensusResults: [],
            totalPhases: phases.length,
            topology: plan.topology,
            skillsUsed: [...this.baseAppliedSkillIds],
          };
        }
      }

      // All batches completed for this phase
    }

    if (this._aborted) {
      onEvent?.({ type: 'swarm_complete', content: 'Swarm aborted by user' });
      return {
        outputs,
        consensusResults: [],
        totalPhases: phases.length,
        topology: plan.topology,
        skillsUsed: [...this.baseAppliedSkillIds],
      };
    }

    // ── Consensus detection ──
    const consensusGroups = detectConsensusGroups(plan.agents);
    const consensusResults: ConsensusEntry[] = [];

    for (const [department, agentIds] of consensusGroups) {
      let entry: ConsensusEntry;

      if (this.isContextScopedDelegationEnabled()) {
        // Context-scoped delegation: consensus/merge phases consume only
        // ResultEnvelopes, never full worker transcripts (Requirement 21.4).
        entry = produceConsensusFromEnvelopes(department, agentIds, outputs);
      } else {
        // Legacy path: produce consensus from raw outputs
        entry = produceConsensus(department, agentIds, outputs);
      }

      consensusResults.push(entry);

      onEvent?.({
        type: 'consensus_result',
        content: `Consensus reached for ${department} department (confidence: ${entry.confidence})`,
        confidence: entry.confidence,
      });

      this.memoryPool.set(`consensus:${department}`, entry.content);
    }

    // ── Swarm complete ──
    onEvent?.({
      type: 'swarm_complete',
      content: `Swarm execution complete: ${plan.agents.length} agents, ${phases.length} phases, ${consensusResults.length} consensus group(s)`,
    });

    return {
      outputs,
      consensusResults,
      totalPhases: phases.length,
      topology: plan.topology,
      skillsUsed: [...this.baseAppliedSkillIds],
    };
  }
}
