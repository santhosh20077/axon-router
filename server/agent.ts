import { db, type OmniRouteDB } from './db.ts';
import { AGENT_TIMEOUT_MS } from './agentTiming.ts';
import { runOrchestratedTurn, shouldOrchestrate } from './orchestrator.ts';
import { routerEngine, type OmniRouteEngine } from './router.ts';
import { executeAgentTool, getActiveToolDefinitions } from './tools.ts';
import { buildPromptToolFallbackInstruction, tryParseFallbackToolCall, shouldAttachToolsForPrompt } from './toolProtocol.ts';
export { shouldAttachToolsForPrompt } from './toolProtocol.ts';
import type {
  AgentStepTrace,
  ModelClassId,
  NormalizedMessage,
  OrchestratorMode,
  RoutingStrategy,
} from './types.ts';

export class AgentSessionBusyError extends Error {
  constructor() {
    super('This session already has a response in progress. Stop it or wait for it to finish.');
    this.name = 'AgentSessionBusyError';
  }
}

const activeTurns = new WeakMap<OmniRouteDB, Set<string>>();

export async function runAgentTurn(
  input: Parameters<typeof executeAgentTurn>[0],
  deps?: Parameters<typeof executeAgentTurn>[1],
) {
  deps?.signal?.throwIfAborted();
  const store = deps?.store ?? db;
  let sessions = activeTurns.get(store);
  if (!sessions) {
    sessions = new Set();
    activeTurns.set(store, sessions);
  }
  if (sessions.has(input.sessionId)) throw new AgentSessionBusyError();
  sessions.add(input.sessionId);
  try {
    return await executeAgentTurn(input, deps);
  } finally {
    sessions.delete(input.sessionId);
  }
}

async function executeAgentTurn(
  input: {
    sessionId: string;
    message: string;
    plannerClass?: ModelClassId;
    executionClass?: ModelClassId;
    preferredModel?: string | null;
    orchestratorMode?: OrchestratorMode;
    selectedSubagentIds?: string[];
    strategy?: RoutingStrategy;
    enabledTools?: string[];
    maxSteps?: number;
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

  const plannerClass = input.plannerClass || session.plannerClass;
  const executionClass = input.executionClass || session.executionClass;
  const rawPreferred = input.preferredModel !== undefined ? input.preferredModel : session.preferredModel;
  const pinnedModel = rawPreferred && rawPreferred.trim() && !rawPreferred.startsWith('class:') ? rawPreferred.trim() : null;
  const orchestratorMode: OrchestratorMode = input.orchestratorMode || session.orchestratorMode || 'auto';
  const strategy = input.strategy || session.strategy;
  const enabledTools = input.enabledTools ?? session.enabledTools;
  const maxSteps = Math.min(6, Math.max(1, input.maxSteps ?? 4));

  const regenerateId = deps?.regenerateMessageId;
  if (regenerateId) {
    const recent = store.listAgentMessages(session.id).slice(-2);
    if (recent[0]?.role !== 'user' || recent[1]?.role !== 'assistant' || recent[1]?.id !== regenerateId || recent[0]?.content !== input.message) {
      throw new Error('Only the latest response can be regenerated');
    }
  } else {
    const last = store.listAgentMessages(session.id).at(-1);
    // Retrying an unanswered prompt must not append another copy.
    if (last?.role !== 'user' || last.content !== input.message) {
      store.addAgentMessage(session.id, 'user', input.message);
    }
  }
  const saveReply = (content: string, traces: AgentStepTrace[]) => {
    deps?.signal?.throwIfAborted();
    return regenerateId
      ? store.replaceAgentReply(session.id, regenerateId, content, traces)
      : store.addAgentMessage(session.id, 'assistant', content, traces);
  };

  // Build conversation memory window (last 12 messages)
  const history = store.listAgentMessages(session.id).filter((m) => m.id !== regenerateId).slice(-12);
  const customEnabled = store
    .listCustomTools()
    .filter((t) => t.enabled && enabledTools.includes(t.name))
    .map((t) => t.name);
  const attachTools = shouldAttachToolsForPrompt(input.message, customEnabled);

  if (
    shouldOrchestrate(input.message, orchestratorMode)
  ) {
    return runOrchestratedTurn(
      {
        sessionId: session.id,
        message: input.message,
        preferredModel: rawPreferred,
        selectedSubagentIds: input.selectedSubagentIds ?? session.selectedSubagentIds,
        enabledTools,
        strategy,
      },
      deps,
    );
  }

  const activeToolDefs = attachTools ? getActiveToolDefinitions(enabledTools, store) : [];

  // Check if preferred model or planner class has native tool-calling models available with active keys
  const enabledProviderIds = new Set(store.listProviders().filter((p) => p.enabled).map((p) => p.id));
  const providersWithKeys = new Set(
    store
      .listApiKeys()
      .filter((k) => k.enabled && enabledProviderIds.has(k.providerId))
      .map((k) => store.getApiKeyWithSecret(k.id))
      .filter((k) => Boolean(k && k.decryptedKey.trim().length > 0))
      .map((k) => k!.providerId),
  );
  const allCandidateModels = pinnedModel
    ? store.listModels().filter((m) => m.enabled && m.modelName.toLowerCase() === pinnedModel.toLowerCase())
    : store.listModels().filter((m) => m.enabled && m.classes.includes(plannerClass));
  const activeClassModels = allCandidateModels.filter((m) => providersWithKeys.has(m.providerId));
  const candidateModels = activeClassModels.length > 0 ? activeClassModels : allCandidateModels;
  const supportsNativeTools = candidateModels.some((m) => m.supportsTools);
  const useFallbackToolProtocol = activeToolDefs.length > 0 && !supportsNativeTools;

  const systemParts = [session.systemPrompt];
  if (useFallbackToolProtocol) {
    systemParts.push(buildPromptToolFallbackInstruction(activeToolDefs));
  }

  const workingMessages: NormalizedMessage[] = [
    { role: 'system', content: systemParts.join('\n\n') },
    ...history.map((h) => ({
      role: h.role as 'user' | 'assistant',
      content: h.content,
    })),
  ];

  const traces: AgentStepTrace[] = [];
  const addTrace = (trace: AgentStepTrace) => { traces.push(trace); deps?.onTrace?.(trace); };
  let finalReply = '';
  let stepCounter = 0;

  if (deps?.onDelta && activeToolDefs.length === 0) {
    stepCounter = 1;
    const targetModel = pinnedModel ?? `class:${plannerClass}`;
    type StreamMeta = {
      providerId: string;
      providerName: string;
      keyLabel: string;
      resolvedModel: string;
      attempts: Array<{ status: string }>;
    };
    const metaHolder: { value?: StreamMeta } = {};
    const usageHolder: { totalTokens: number } = { totalTokens: 0 };
    const streamStarted = Date.now();
    let streamedContent = '';
    await engine.routeStream(
      {
        model: targetModel,
        timeoutMs: AGENT_TIMEOUT_MS,
        messages: workingMessages,
        strategy,
        cache: false,
        stream: true,
      },
      (chunk) => {
        const delta = chunk.choices[0]?.delta?.content;
        if (delta) {
          streamedContent += delta;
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
    );
    if (!streamedContent.trim()) throw new Error('The model returned an empty response. Retry or select another model.');
    finalReply = streamedContent;
    const latencyMs = Date.now() - streamStarted;
    const meta = metaHolder.value;
    const providerName = meta?.providerName || 'OmniRoute';
    const resolvedModel = meta?.resolvedModel || targetModel;
    addTrace({
      stepNumber: stepCounter,
      stage: 'synthesize',
      modelClass: plannerClass,
      providerName,
      keyLabel: meta?.keyLabel,
      resolvedModel,
      latencyMs,
      tokens: usageHolder.totalTokens,
      cacheHit: false,
      failoverCount: meta?.attempts ? Math.max(0, meta.attempts.length - 1) : 0,
      toolFallbackMode: false,
      summary: `Streamed answer via ${providerName} (${resolvedModel})`,
    });
    const savedAssistant = saveReply(finalReply, traces);
    return {
      sessionId: session.id,
      message: savedAssistant,
      traces,
    };
  }

  for (let loop = 0; loop < maxSteps; loop++) {
    deps?.signal?.throwIfAborted();
    stepCounter += 1;
    const isFirstStep = loop === 0;
    const stageClass = isFirstStep ? plannerClass : executionClass;
    const stageLabel: AgentStepTrace['stage'] = isFirstStep ? 'plan' : 'tool-decision';

    const targetModel = pinnedModel ?? `class:${stageClass}`;

    const response = await engine.routeCompletion({
      model: targetModel,
      timeoutMs: AGENT_TIMEOUT_MS,
      messages: workingMessages,
      strategy,
      cache: false,
      tools: !useFallbackToolProtocol && activeToolDefs.length > 0 ? activeToolDefs : undefined,
      tool_choice: !useFallbackToolProtocol && activeToolDefs.length > 0 ? 'auto' : undefined,
    }, deps?.signal);

    deps?.signal?.throwIfAborted();
    const msg = response.choices[0]?.message;
    const nativeToolCalls = msg?.tool_calls;
    const fallbackCall = useFallbackToolProtocol ? tryParseFallbackToolCall(msg?.content ?? null) : null;

    addTrace({
      stepNumber: stepCounter,
      stage: nativeToolCalls?.length || fallbackCall ? stageLabel : 'synthesize',
      modelClass: stageClass,
      providerName: response.omniroute.providerName,
      keyLabel: response.omniroute.keyLabel,
      resolvedModel: response.omniroute.resolvedModel,
      latencyMs: response.omniroute.latencyMs,
      tokens: response.usage.total_tokens,
      costUsd: response.omniroute.costUsd,
      cacheHit: response.omniroute.cacheHit,
      failoverCount: Math.max(0, response.omniroute.attempts.length - 1),
      toolFallbackMode: useFallbackToolProtocol,
      summary:
        nativeToolCalls && nativeToolCalls.length > 0
          ? `Delegated to ${response.omniroute.providerName} (${response.omniroute.resolvedModel}) â†’ invoked ${nativeToolCalls.map((t) => t.function.name).join(', ')}`
          : fallbackCall
            ? `Graceful JSON tool fallback via ${response.omniroute.providerName} â†’ invoked ${fallbackCall.name}`
            : `Synthesized final answer via ${response.omniroute.providerName} (${response.omniroute.resolvedModel})`,
    });

    if (nativeToolCalls && nativeToolCalls.length > 0) {
      workingMessages.push({
        role: 'assistant',
        content: msg.content,
        tool_calls: nativeToolCalls,
      });

      for (const tc of nativeToolCalls) {
        stepCounter += 1;
        let parsedArgs: Record<string, unknown> | null = null;
        try {
          const value: unknown = JSON.parse(tc.function.arguments || '{}');
          if (value && typeof value === 'object' && !Array.isArray(value)) parsedArgs = value as Record<string, unknown>;
        } catch {
          // Do not execute a tool with malformed arguments.
        }
        if (!enabledTools.includes(tc.function.name) || !activeToolDefs.some((t) => t.function.name === tc.function.name)) {
          workingMessages.push({ role: 'tool', name: tc.function.name, tool_call_id: tc.id, content: JSON.stringify({ error: 'Tool is not enabled for this session' }) });
          continue;
        }
        if (!parsedArgs) {
          workingMessages.push({ role: 'tool', name: tc.function.name, tool_call_id: tc.id, content: JSON.stringify({ error: 'Tool arguments must be a JSON object' }) });
          continue;
        }
        const toolStart = Date.now();
        deps?.signal?.throwIfAborted();
        const toolOutput = await executeAgentTool(tc.function.name, parsedArgs, { store, engine, signal: deps?.signal });
        const toolLatency = Date.now() - toolStart;

        addTrace({
          stepNumber: stepCounter,
          stage: 'tool-exec',
          modelClass: 'tool-runtime',
          latencyMs: toolLatency,
          toolName: tc.function.name,
          toolInput: parsedArgs,
          toolOutput: toolOutput.slice(0, 1200),
          summary: `Executed tool ${tc.function.name} in ${toolLatency}ms`,
        });

        workingMessages.push({
          role: 'tool',
          name: tc.function.name,
          tool_call_id: tc.id,
          content: toolOutput,
        });
      }
      continue;
    }

    if (fallbackCall) {
      stepCounter += 1;
      if (!enabledTools.includes(fallbackCall.name) || !activeToolDefs.some((t) => t.function.name === fallbackCall.name)) {
        workingMessages.push({ role: 'assistant', content: msg.content || '' });
        workingMessages.push({ role: 'user', content: 'That tool is not enabled. Answer without it.' });
        continue;
      }
      const toolStart = Date.now();
      deps?.signal?.throwIfAborted();
      const toolOutput = await executeAgentTool(fallbackCall.name, fallbackCall.arguments, { store, engine, signal: deps?.signal });
      const toolLatency = Date.now() - toolStart;

      addTrace({
        stepNumber: stepCounter,
        stage: 'tool-exec',
        modelClass: 'tool-runtime',
        latencyMs: toolLatency,
        toolName: fallbackCall.name,
        toolInput: fallbackCall.arguments,
        toolOutput: toolOutput.slice(0, 1200),
        toolFallbackMode: true,
        summary: `Executed fallback tool ${fallbackCall.name} in ${toolLatency}ms`,
      });

      workingMessages.push({ role: 'assistant', content: msg.content || '' });
      workingMessages.push({
        role: 'user',
        content: `Tool "${fallbackCall.name}" returned:\n${toolOutput}\nNow continue reasoning or provide the final answer.`,
      });
      continue;
    }

    if (!msg?.content?.trim()) throw new Error('The model returned an empty response. Retry or select another model.');
    finalReply = msg.content;
    break;
  }

  if (!finalReply) {
    // Final synthesis call if loop hit maxSteps while calling tools
    stepCounter += 1;
    deps?.signal?.throwIfAborted();
    const synth = await engine.routeCompletion({
      model: pinnedModel ?? `class:${executionClass}`,
      timeoutMs: AGENT_TIMEOUT_MS,
      messages: [
        ...workingMessages,
        { role: 'user', content: 'Synthesize a clear final response based on the tool outputs above.' },
      ],
      strategy,
      cache: false,
    }, deps?.signal);
    finalReply = synth.choices[0]?.message?.content || '';
    if (!finalReply.trim()) throw new Error('The model returned an empty final response. Retry or select another model.');
    addTrace({
      stepNumber: stepCounter,
      stage: 'synthesize',
      modelClass: executionClass,
      providerName: synth.omniroute.providerName,
      keyLabel: synth.omniroute.keyLabel,
      resolvedModel: synth.omniroute.resolvedModel,
      latencyMs: synth.omniroute.latencyMs,
      tokens: synth.usage.total_tokens,
      costUsd: synth.omniroute.costUsd,
      cacheHit: synth.omniroute.cacheHit,
      failoverCount: Math.max(0, synth.omniroute.attempts.length - 1),
      summary: `Final synthesis via ${synth.omniroute.providerName} (${synth.omniroute.resolvedModel})`,
    });
  }

  const savedAssistant = saveReply(finalReply, traces);
  return {
    sessionId: session.id,
    message: savedAssistant,
    traces,
  };
}
