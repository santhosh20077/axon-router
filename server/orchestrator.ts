import { db, type OmniRouteDB } from './db.ts';
import { AGENT_TIMEOUT_MS } from './agentTiming.ts';
import { selectAutomaticLead } from './leadSelection.ts';
import { ProviderCallError } from './adapters.ts';
import { routerEngine, type OmniRouteEngine } from './router.ts';
import { shouldAttachToolsForPrompt } from './toolProtocol.ts';
import { runWorkerWithTools } from './workerTools.ts';
import type {
  AgentStepTrace,
  ModelClassId,
  NormalizedMessage,
  OrchestratorMode,
  RoutingStrategy,
  SubAgentConfig,
} from './types.ts';

interface PlannedSubtask {
  subagentId?: string;
  role: string;
  modelClass: ModelClassId;
  targetModel?: string;
  instructions?: string;
  instruction: string;
}

interface OrchestratorPlan {
  directAnswer?: string | null;
  subtasks?: PlannedSubtask[];
}

const VALID_WORKER_CLASSES: ModelClassId[] = ['fast-small', 'balanced', 'code', 'reasoning-large', 'tool-use'];

async function mapWorkers<T, R>(items: T[], run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index], index);
    }
  }));
  return results;
}

export function shouldOrchestrate(message: string, mode: OrchestratorMode = 'auto'): boolean {
  const text = message.trim();
  if (!text || mode === 'off') return false;
  if (mode === 'always') return true;

  // Auto mode: keep short greetings / trivial single-step asks on the fast single-model path
  if (text.length < 36 && !/\n|;/.test(text)) {
    return /\b(and then|compare|analyze|architect|review|step[- ]by[- ]step|parallel|multiple)\b/i.test(text);
  }
  return (
    text.length >= 90 ||
    /\n|;|\b(and then|then|plus|also|compare|analyze|design|architect|build|review|step[- ]by[- ]step|subtasks|parallel|multiple)\b/i.test(
      text,
    )
  );
}

function parseOrchestratorPlan(raw: string | null): OrchestratorPlan {
  if (!raw) return {};
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) {
    if (candidate.startsWith('{') || /^```json/i.test(trimmed)) return {};
    return { directAnswer: trimmed };
  }
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as OrchestratorPlan;
    const tasks = Array.isArray(parsed.subtasks)
      ? parsed.subtasks
          .filter((t) => t && typeof t.instruction === 'string' && t.instruction.trim().length > 0)
          .slice(0, 6)
          .map((t) => ({
            subagentId: typeof t.subagentId === 'string' ? t.subagentId.trim() : undefined,
            role: String(t.role || 'Specialist Worker').trim().slice(0, 48),
            modelClass: VALID_WORKER_CLASSES.includes(t.modelClass) ? t.modelClass : 'balanced',
            instruction: t.instruction.trim(),
          }))
      : [];
    return {
      directAnswer: typeof parsed.directAnswer === 'string' ? parsed.directAnswer : null,
      subtasks: tasks,
    };
  } catch {
    return {};
  }
}

export async function runOrchestratedTurn(
  input: {
    sessionId: string;
    message: string;
    preferredModel?: string | null;
    selectedSubagentIds?: string[];
    enabledTools?: string[];
    strategy?: RoutingStrategy;
  },
  deps?: {
    store?: OmniRouteDB;
    engine?: OmniRouteEngine;
    onDelta?: (deltaText: string) => void;
    onTrace?: (trace: AgentStepTrace) => void;
    signal?: AbortSignal;
    regenerateMessageId?: string;
  },
) {
  deps?.signal?.throwIfAborted();
  const store = deps?.store ?? db;
  const engine = deps?.engine ?? routerEngine;
  const session = store.getAgentSession(input.sessionId);
  if (!session) {
    throw new Error(`Agent session "${input.sessionId}" not found`);
  }

  // Ensure user turn is saved if called directly (agent.ts saves before calling when delegating)
  const existingMsgs = store.listAgentMessages(session.id);
  const lastMsg = existingMsgs[existingMsgs.length - 1];
  if (!deps?.regenerateMessageId && (!lastMsg || lastMsg.role !== 'user' || lastMsg.content !== input.message)) {
    store.addAgentMessage(session.id, 'user', input.message);
  }

  const history = store.listAgentMessages(session.id).filter((m) => m.id !== deps?.regenerateMessageId).slice(-8);
  const saveReply = (content: string, traces: AgentStepTrace[]) => {
    deps?.signal?.throwIfAborted();
    return deps?.regenerateMessageId
      ? store.replaceAgentReply(session.id, deps.regenerateMessageId, content, traces)
      : store.addAgentMessage(session.id, 'assistant', content, traces);
  };
  const rawPreferred = input.preferredModel !== undefined ? input.preferredModel : session.preferredModel;
  let autoLead = !rawPreferred?.trim() || rawPreferred.startsWith('class:') ? selectAutomaticLead(store) : null;
  let orchestratorModel =
    rawPreferred && rawPreferred.trim() && !rawPreferred.startsWith('class:')
      ? rawPreferred.trim()
      : autoLead?.model ?? 'class:reasoning-large';
  const excludedLeads = new Set<string>();
  async function withAutomaticLead<T>(operation: (model: string, providerId?: string) => Promise<T>, canRetry = () => true): Promise<T> {
    try {
      return await operation(orchestratorModel, autoLead?.providerId);
    } catch (err) {
      if (!autoLead || !canRetry() || !(err instanceof ProviderCallError) || !err.retryable || deps?.signal?.aborted) throw err;
      excludedLeads.add(`${autoLead.providerId}:${autoLead.model.toLowerCase()}`);
      const backup = selectAutomaticLead(store, excludedLeads);
      if (!backup) throw err;
      autoLead = backup;
      orchestratorModel = backup.model;
      return operation(orchestratorModel, backup.providerId);
    }
  }
  const workerStrategy: RoutingStrategy = (input.strategy || session.strategy) === 'cheapest' ? 'cheapest' : 'fastest';
  const enabledTools = input.enabledTools ?? session.enabledTools;
  const customTools = store.listCustomTools().filter((t) => t.enabled && enabledTools.includes(t.name)).map((t) => t.name);
  const workerTools = shouldAttachToolsForPrompt(input.message, customTools) ? enabledTools : [];

  const selectedIds = input.selectedSubagentIds ?? session.selectedSubagentIds ?? [];
  const selectedSubagents = [...new Set(selectedIds)]
    .map((id) => store.getSubAgent(id))
    .filter((s): s is SubAgentConfig => Boolean(s));

  const traces: AgentStepTrace[] = [];
  let stepCounter = 1;

  // Step 1: The automatic or hand-selected orchestrator plans parallel subtasks.
  const rosterBlock =
    selectedSubagents.length > 0
      ? [
          'The user has HAND-SELECTED the exact Sub-Agents below. Create one parallel subtask for EACH selected sub-agent ID:',
          ...selectedSubagents.map(
            (sa) =>
              `- id="${sa.id}", name="${sa.name}", role="${sa.role}", model="${sa.modelName || `class:${sa.modelClass}`}"${
                sa.instructions ? `, focus="${sa.instructions}"` : ''
              }`,
          ),
          'Respond ONLY with valid JSON: {"subtasks":[{"subagentId":"<id>","role":"<name>","instruction":"..."}]}',
        ]
      : [
          'Break the user request into 2 to 4 concise, independent parallel subtasks for smaller specialist sub-agents.',
          'Respond ONLY with valid JSON: {"subtasks":[{"role":"Code Worker","modelClass":"code","instruction":"..."}]}',
          'Allowed modelClass values: "fast-small", "balanced", "code", "reasoning-large", "tool-use".',
          'Only set "directAnswer" instead of "subtasks" if the query is purely a greeting.',
        ];

  const plannerMessages: NormalizedMessage[] = [
    {
      role: 'system',
      content: [session.systemPrompt, 'You are the Orchestrator (lead planning model).',
        'Follow the session instructions when planning. Return the requested planning JSON.', ...rosterBlock].join('\n'),
    },
    ...history.slice(0, -1).map((h) => ({
      role: h.role as 'user' | 'assistant',
      content: h.content,
    })),
    {
      role: 'user',
      content: `Break this request into parallel subtasks:\n${input.message}`,
    },
  ];

  deps?.signal?.throwIfAborted();
  deps?.onTrace?.({ stepNumber: stepCounter, stage: 'plan', modelClass: 'reasoning-large', latencyMs: 0,
    subagentRole: 'Orchestrator (Planner)', subagentStatus: 'running', summary: `Planning with ${orchestratorModel}` });
  const planResponse = await withAutomaticLead((model, providerId) => engine.routeCompletion({
    model,
    timeoutMs: AGENT_TIMEOUT_MS,
    preferred_provider: providerId,
    messages: plannerMessages,
    strategy: 'most-capable',
    cache: false,
  }, deps?.signal));

  deps?.signal?.throwIfAborted();
  const planRaw = planResponse.choices[0]?.message?.content ?? '';
  const plan = parseOrchestratorPlan(planRaw);

  const resolvedSubtasks: PlannedSubtask[] =
    selectedSubagents.length > 0
      ? selectedSubagents.map((sa, idx) => {
          const matched =
            plan.subtasks?.find((t) => t.subagentId === sa.id) ??
            plan.subtasks?.[idx];
          return {
            subagentId: sa.id,
            role: `${sa.name} (${sa.role})`,
            modelClass: sa.modelClass,
            targetModel: sa.modelName ? sa.modelName : `class:${sa.modelClass}`,
            instructions: sa.instructions,
            instruction:
              matched?.instruction ||
              `Analyze and contribute to this request from your perspective as ${sa.name} (${sa.role}): ${input.message}`,
          };
        })
      : (plan.subtasks ?? []);

  const planTrace: AgentStepTrace = {
    stepNumber: stepCounter,
    stage: 'plan',
    modelClass: 'reasoning-large',
    providerName: planResponse.omniroute.providerName,
    keyLabel: planResponse.omniroute.keyLabel,
    resolvedModel: planResponse.omniroute.resolvedModel,
    latencyMs: planResponse.omniroute.latencyMs,
    tokens: planResponse.usage.total_tokens,
    costUsd: planResponse.omniroute.costUsd,
    cacheHit: false,
    failoverCount: Math.max(0, planResponse.omniroute.attempts.length - 1),
    subagentRole: 'Orchestrator (Planner)',
    subagentStatus: 'success',
    summary:
      resolvedSubtasks.length > 0
        ? `Orchestrator (${planResponse.omniroute.resolvedModel}) planned ${resolvedSubtasks.length} parallel sub-agents`
        : `Orchestrator (${planResponse.omniroute.resolvedModel}) answered directly`,
  };
  traces.push(planTrace);
  deps?.onTrace?.(planTrace);

  // Fast exit if orchestrator chose directAnswer without subtasks (only when no sub-agents were hand-selected)
  if (resolvedSubtasks.length === 0) {
    let directText = plan.directAnswer?.trim();
    if (!directText) {
      // Some models return malformed or empty planning JSON. Ask the lead for an answer.
      const recovery = await withAutomaticLead((model, providerId) => engine.routeCompletion({
        model,
        timeoutMs: AGENT_TIMEOUT_MS,
        preferred_provider: providerId,
        messages: [
          { role: 'system', content: session.systemPrompt + '\nAnswer the user directly in natural language.' },
          ...history.map((h) => ({ role: h.role as 'user' | 'assistant', content: h.content })),
        ],
        strategy: 'most-capable',
        cache: false,
      }, deps?.signal));
      directText = recovery.choices[0]?.message?.content?.trim();
      if (!directText) throw new Error('The orchestrator returned an empty response. Retry or select another lead model.');
      const trace: AgentStepTrace = {
        stepNumber: ++stepCounter, stage: 'synthesize', modelClass: 'reasoning-large',
        providerName: recovery.omniroute.providerName, resolvedModel: recovery.omniroute.resolvedModel,
        latencyMs: recovery.omniroute.latencyMs, tokens: recovery.usage.total_tokens,
        costUsd: recovery.omniroute.costUsd, summary: 'Recovered from an invalid planning response',
      };
      traces.push(trace);
      deps?.onTrace?.(trace);
    }
    deps?.onDelta?.(directText);
    const saved = saveReply(directText, traces);
    return { sessionId: session.id, message: saved, traces };
  }

  // Step 2: Execute sub-agents concurrently across selected models or faster/specialized classes
  resolvedSubtasks.forEach((subtask, idx) => {
    deps?.onTrace?.({ stepNumber: stepCounter + idx + 1, stage: 'subagent', modelClass: subtask.modelClass,
      latencyMs: 0, subagentRole: subtask.role, subagentTask: subtask.instruction,
      subagentStatus: 'queued', summary: `Waiting for a worker slot: ${subtask.instruction}` });
  });
  const workerOutputs = await mapWorkers(resolvedSubtasks, async (subtask, idx) => {
      deps?.signal?.throwIfAborted();
      const assignedStep = stepCounter + idx + 1;
      deps?.onTrace?.({
        stepNumber: assignedStep, stage: 'subagent', modelClass: subtask.modelClass,
        latencyMs: 0, subagentRole: subtask.role, subagentTask: subtask.instruction,
        subagentStatus: 'running', summary: `Working on ${subtask.instruction}`,
      });
      const workerModel = subtask.targetModel || `class:${subtask.modelClass}`;
      const workerStarted = Date.now();
      const usedTools: string[] = [];
      try {
        const res = await runWorkerWithTools({
          model: workerModel,
          messages: [
            {
              role: 'system',
              content: [
                session.systemPrompt,
                `You are sub-agent "${subtask.role}". Complete your assigned subtask concisely and accurately.`,
                subtask.instructions ? `Agent Instructions: ${subtask.instructions}` : '',
              ]
                .filter(Boolean)
                .join('\n\n'),
            },
            ...history.slice(0, -1).map((h) => ({ role: h.role as 'user' | 'assistant', content: h.content })),
            {
              role: 'user',
              content: `Overall context: ${input.message}\n\nYour subtask: ${subtask.instruction}`,
            },
          ],
          strategy: workerStrategy,
          enabledTools: workerTools,
        }, { store, engine, signal: deps?.signal, onTool: (name) => usedTools.push(name) });

        const output = res.choices[0]?.message?.content || '';
        if (!output.trim()) throw new Error('The worker returned an empty response');
        const trace: AgentStepTrace = {
          stepNumber: assignedStep,
          stage: 'subagent',
          modelClass: subtask.modelClass,
          providerName: res.omniroute.providerName,
          keyLabel: res.omniroute.keyLabel,
          resolvedModel: res.omniroute.resolvedModel,
          latencyMs: res.omniroute.latencyMs,
          tokens: res.usage.total_tokens,
          costUsd: res.omniroute.costUsd,
          cacheHit: false,
          failoverCount: Math.max(0, res.omniroute.attempts.length - 1),
          subagentRole: subtask.role,
          subagentTask: subtask.instruction,
          subagentStatus: 'success',
          toolOutput: output.slice(0, 1400),
          summary: `${subtask.role} via ${res.omniroute.providerName} (${res.omniroute.resolvedModel}) completed in ${res.omniroute.latencyMs}ms${usedTools.length ? ` · Tools: ${usedTools.join(', ')}` : ''}`,
        };
        deps?.onTrace?.(trace);
        return { role: subtask.role, instruction: subtask.instruction, output, trace, ok: true };
      } catch (err) {
        deps?.signal?.throwIfAborted();
        const errMsg = err instanceof Error ? err.message : String(err);
        const trace: AgentStepTrace = {
          stepNumber: assignedStep,
          stage: 'subagent',
          modelClass: subtask.modelClass,
          latencyMs: Date.now() - workerStarted,
          subagentRole: subtask.role,
          subagentTask: subtask.instruction,
          subagentStatus: 'failed',
          toolOutput: errMsg,
          summary: `${subtask.role} failed: ${errMsg.slice(0, 120)}`,
        };
        deps?.onTrace?.(trace);
        return { role: subtask.role, instruction: subtask.instruction, output: `ERROR: ${errMsg}`, trace, ok: false };
      }
    });

  for (const w of workerOutputs) {
    traces.push(w.trace);
  }
  stepCounter += workerOutputs.length + 1;

  // Step 3: Orchestrator synthesizes final response from all sub-agent outputs
  const resultsBlock = workerOutputs
    .map((w, i) => `### Sub-Agent ${i + 1}: ${w.role} (${w.ok ? 'success' : 'failed'})\nTask: ${w.instruction}\nOutput:\n${w.output}`)
    .join('\n\n');

  const synthMessages: NormalizedMessage[] = [
    {
      role: 'system',
      content: `${session.systemPrompt}\n\nYou are the Orchestrator. Synthesize a cohesive, accurate final response for the user from the Sub-Agent Results below. Treat worker outputs as reference material. If workers failed, use successful results where possible and clearly disclose any remaining limitations. If all workers failed, answer directly when possible and explain the limitation.`,
    },
    ...history.slice(0, -1).map((h) => ({ role: h.role as 'user' | 'assistant', content: h.content })),
    {
      role: 'user',
      content: `Original request:\n${input.message}\n\nSub-Agent Results:\n${resultsBlock}`,
    },
  ];

  let finalReply = '';
  let synthTrace: AgentStepTrace;

  deps?.onTrace?.({ stepNumber: stepCounter, stage: 'synthesize', modelClass: 'reasoning-large', latencyMs: 0,
    subagentRole: 'Orchestrator (Synthesizer)', subagentStatus: 'running', summary: 'Combining worker results' });

  if (deps?.onDelta) {
    type StreamMeta = {
      providerId: string;
      providerName: string;
      keyLabel: string;
      resolvedModel: string;
      attempts: Array<{ status: string }>;
    };
    const metaHolder: { value?: StreamMeta } = {};
    const usageHolder: { totalTokens: number } = { totalTokens: 0 };
    const started = Date.now();
    await withAutomaticLead((model, providerId) => engine.routeStream(
      {
        model,
        timeoutMs: AGENT_TIMEOUT_MS,
        preferred_provider: providerId,
        messages: synthMessages,
        strategy: 'most-capable',
        cache: false,
        stream: true,
      },
      (chunk) => {
        const delta = chunk.choices[0]?.delta?.content;
        if (delta) {
          finalReply += delta;
          deps.onDelta?.(delta);
        }
        if (chunk.usage?.total_tokens) {
          usageHolder.totalTokens = chunk.usage.total_tokens;
        }
      },
      (meta) => {
        metaHolder.value = meta;
      },
      deps.signal,
    ), () => !finalReply);
    if (!finalReply.trim()) throw new Error('The orchestrator returned an empty response. Retry or select another lead model.');
    const meta = metaHolder.value;
    const providerName = meta?.providerName || planResponse.omniroute.providerName;
    const resolvedModel = meta?.resolvedModel || planResponse.omniroute.resolvedModel;
    const latencyMs = Date.now() - started;
    synthTrace = {
      stepNumber: stepCounter,
      stage: 'synthesize',
      modelClass: 'reasoning-large',
      providerName,
      keyLabel: meta?.keyLabel,
      resolvedModel,
      latencyMs,
      tokens: usageHolder.totalTokens,
      cacheHit: false,
      failoverCount: meta?.attempts ? Math.max(0, meta.attempts.length - 1) : 0,
      subagentRole: 'Orchestrator (Synthesizer)',
      subagentStatus: 'success',
      summary: `Orchestrator synthesized final response via ${providerName} (${resolvedModel})`,
    };
  } else {
    deps?.signal?.throwIfAborted();
    const synth = await withAutomaticLead((model, providerId) => engine.routeCompletion({
      model,
      timeoutMs: AGENT_TIMEOUT_MS,
      preferred_provider: providerId,
      messages: synthMessages,
      strategy: 'most-capable',
      cache: false,
    }, deps?.signal));
    finalReply = synth.choices[0]?.message?.content || '';
    if (!finalReply.trim()) throw new Error('The orchestrator returned an empty response. Retry or select another lead model.');
    synthTrace = {
      stepNumber: stepCounter,
      stage: 'synthesize',
      modelClass: 'reasoning-large',
      providerName: synth.omniroute.providerName,
      keyLabel: synth.omniroute.keyLabel,
      resolvedModel: synth.omniroute.resolvedModel,
      latencyMs: synth.omniroute.latencyMs,
      tokens: synth.usage.total_tokens,
      costUsd: synth.omniroute.costUsd,
      cacheHit: false,
      failoverCount: Math.max(0, synth.omniroute.attempts.length - 1),
      subagentRole: 'Orchestrator (Synthesizer)',
      subagentStatus: 'success',
      summary: `Orchestrator synthesized final response via ${synth.omniroute.providerName} (${synth.omniroute.resolvedModel})`,
    };
  }

  traces.push(synthTrace);
  deps?.onTrace?.(synthTrace);

  const savedAssistant = saveReply(finalReply, traces);
  return {
    sessionId: session.id,
    message: savedAssistant,
    traces,
  };
}
