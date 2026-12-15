import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Bot,
  Brain,
  Calculator,
  Check,
  Code2,
  Copy,
  RotateCcw,
  Crown,
  FileJson,
  GitFork,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  Users,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { CODING_TOOL_NAMES } from '../../shared/toolProfiles';
import type {
  AgentMessageRecord,
  AgentSessionRecord,
  AgentStepTrace,
  ApiKeyRecord,
  BuiltInToolInfo,
  CustomToolRecord,
  ModelCatalogEntry,
  ModelClassId,
  OrchestratorMode,
  ProviderRecord,
  RoutingStrategy,
  SubAgentConfig,
} from '../types';
import { AionComposerCard } from './AionComposerCard';
import { ChatMessageBody } from './ChatMessageBody';
import { ActivityTimeline } from './ActivityTimeline';
import { OrchestratorTeamBar } from './OrchestratorTeamBar';
import { SubAgentModal } from './SubAgentModal';
import { ModelPickerPopover } from './ModelPickerPopover';

interface AgentViewProps {
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}

const MODE_PILLS: Array<{
  key: string;
  id: ModelClassId;
  label: string;
  icon: typeof Zap;
  orchestratorMode: OrchestratorMode;
  strategy?: RoutingStrategy;
}> = [
  { key: 'balanced', id: 'balanced', label: 'AXON', icon: Sparkles, orchestratorMode: 'auto' },
  {
    key: 'orchestrator',
    id: 'reasoning-large',
    label: 'Orchestrator',
    icon: GitFork,
    orchestratorMode: 'always',
    strategy: 'most-capable',
  },
  { key: 'fast-small', id: 'fast-small', label: 'Fast', icon: Zap, orchestratorMode: 'auto' },
  { key: 'code', id: 'code', label: 'Code', icon: Code2, orchestratorMode: 'auto' },
  { key: 'reasoning-large', id: 'reasoning-large', label: 'Reasoning', icon: Brain, orchestratorMode: 'auto' },
  { key: 'tool-use', id: 'tool-use', label: 'Tools', icon: Wrench, orchestratorMode: 'auto' },
];

const SUGGESTED_PROMPTS = [
  { label: 'Summarize this', prompt: 'Summarize the following: ' },
  { label: 'Write a plan', prompt: 'Write a step-by-step plan for ' },
  { label: 'Explain step by step', prompt: 'Explain step by step how ' },
  { label: 'Compare options', prompt: 'Compare these options: ' },
];

const ASSISTANT_CARDS: Array<{
  title: string;
  desc: string;
  prompt: string;
  plannerClass: ModelClassId;
  strategy: RoutingStrategy;
  orchestratorMode?: OrchestratorMode;
  icon: typeof Activity;
  accent: string;
}> = [
  {
    title: 'Multi-Agent Orchestrator',
    desc: 'A reliable lead delegates to parallel sub-agents',
    prompt:
      'Compare edge caching strategies (Stale-While-Revalidate vs Cache Tags vs Regional Sharding) from latency, consistency, and cost angles, then recommend an architecture.',
    plannerClass: 'reasoning-large',
    strategy: 'most-capable',
    orchestratorMode: 'always',
    icon: GitFork,
    accent: 'text-[var(--ui-a78bfa)] bg-[var(--ui-a78bfa)]/10 border-[var(--ui-a78bfa)]/30',
  },
  {
    title: 'Gateway Health Audit',
    desc: 'Inspect active keys, latency, and error rates',
    prompt: 'Inspect our live AXON gateway health and summarize active keys, latency, and error rates.',
    plannerClass: 'balanced',
    strategy: 'fastest',
    icon: Activity,
    accent: 'text-[var(--ui-a78bfa)] bg-[var(--ui-a78bfa)]/10 border-[var(--ui-a78bfa)]/30',
  },
  {
    title: 'Code Architect',
    desc: 'Write, debug, and refactor code fast',
    prompt: '',
    plannerClass: 'code',
    strategy: 'fastest',
    icon: Code2,
    accent: 'text-[var(--ui-a78bfa)] bg-[var(--ui-a78bfa)]/10 border-[var(--ui-a78bfa)]/30',
  },
  {
    title: 'Fast Q&A',
    desc: 'Ultra-low-latency replies across active keys',
    prompt: '',
    plannerClass: 'fast-small',
    strategy: 'fastest',
    icon: Zap,
    accent: 'text-[var(--ui-10b981)] bg-[var(--ui-10b981)]/10 border-[var(--ui-10b981)]/30',
  },
  {
    title: 'Spend & Math Calc',
    desc: 'Compute token spend, budgets, and formulas',
    prompt:
      'Calculate the monthly spend for 12.5M input tokens at $0.15/1M and 4.2M output tokens at $0.60/1M, plus a 15% safety buffer.',
    plannerClass: 'balanced',
    strategy: 'fastest',
    icon: Calculator,
    accent: 'text-[var(--ui-fb7185)] bg-[var(--ui-fb7185)]/10 border-[var(--ui-fb7185)]/30',
  },
  {
    title: 'JSON & API Validator',
    desc: 'Validate schemas and pretty-print payloads',
    prompt:
      'Validate and pretty-print this JSON and verify keys "model" and "strategy": {"model":"class:code","strategy":"fastest","cache":true}',
    plannerClass: 'code',
    strategy: 'fastest',
    icon: FileJson,
    accent: 'text-[#7C3AED] bg-[#7C3AED]/10 border-[#7C3AED]/30',
  },
];

export function AgentView({ onNotify }: AgentViewProps) {
  const [initializing, setInitializing] = useState(true);
  const [sessions, setSessions] = useState<AgentSessionRecord[]>([]);
  const [activeSession, setActiveSessionState] = useState<AgentSessionRecord | null>(null);
  const sessionRef = useRef<AgentSessionRecord | null>(null);
  const updateQueue = useRef<Promise<unknown>>(Promise.resolve());
  function setActiveSession(value: React.SetStateAction<AgentSessionRecord | null>) {
    const next = typeof value === 'function' ? value(sessionRef.current) : value;
    sessionRef.current = next;
    setActiveSessionState(next);
  }
  const [liveTraces, setLiveTraces] = useState<AgentStepTrace[]>([]);
  const [messages, setMessages] = useState<AgentMessageRecord[]>([]);
  const [pendingTools, setPendingTools] = useState<Record<string, boolean>>({});
  const [builtInTools, setBuiltInTools] = useState<BuiltInToolInfo[]>([]);
  const [customTools, setCustomTools] = useState<CustomToolRecord[]>([]);
  const [subagents, setSubagents] = useState<SubAgentConfig[]>([]);
  const [providers, setProviders] = useState<ProviderRecord[]>([]);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const [selectedTraces, setSelectedTraces] = useState<AgentStepTrace[]>([]);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<'trace' | 'agents' | 'tools' | 'config'>('trace');
  const [sessionsOpen, setSessionsOpen] = useState(() => window.matchMedia('(min-width: 1024px)').matches);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [teamDockExpanded, setTeamDockExpanded] = useState(false);
  const [subagentModalOpen, setSubagentModalOpen] = useState(false);
  const [editingSubagent, setEditingSubagent] = useState<SubAgentConfig | null>(null);
  const [sessionSearch, setSessionSearch] = useState('');
  const [toolSearch, setToolSearch] = useState('');

  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [runError, setRunError] = useState<{ sessionId: string; message: string; partialText?: string } | null>(null);
  const [toolModalOpen, setToolModalOpen] = useState(false);
  const [newTool, setNewTool] = useState({
    name: '',
    description: '',
    mode: 'template' as 'template' | 'webhook',
    webhookUrl: '',
    webhookMethod: 'POST',
    templateOutput: 'Processed ticket for {{subject}} with priority {{priority}}',
    parametersSchema: JSON.stringify(
      {
        type: 'object',
        properties: {
          subject: { type: 'string', description: 'Short subject line' },
          priority: { type: 'string', description: 'Priority level' },
        },
        required: ['subject'],
      },
      null,
      2,
    ),
  });

  const streamController = useRef<AbortController | null>(null);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const followChat = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  function jumpToLatest() {
    const container = chatContainerRef.current;
    if (container) container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    followChat.current = true;
    setShowJumpToLatest(false);
  }

  async function refreshCatalog() {
    const provRes = await api.getProvidersBundle();
    setProviders(provRes.providers);
    setModels(provRes.models);
    setKeys(provRes.keys);
  }

  async function loadInitial() {
    try {
      const [sessRes, toolRes, provRes, saRes] = await Promise.all([
        api.getAgentSessions(),
        api.getAgentTools(),
        api.getProvidersBundle(),
        api.getSubAgents(),
      ]);
      setSessions(sessRes.sessions);
      setBuiltInTools(toolRes.builtIn);
      setCustomTools(toolRes.custom);
      setSubagents(saRes.subagents);
      setProviders(provRes.providers);
      setModels(provRes.models);
      setKeys(provRes.keys);
      if (sessRes.sessions.length > 0) {
        await selectSession(sessRes.sessions[0].id);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load agent studio', 'err');
    } finally {
      setInitializing(false);
    }
  }

  async function selectSession(id: string) {
    if (sending) return;
    try {
      const { session, messages: msgs } = await api.getSessionMessages(id);
      setActiveSession(session);
      setRunError(null);
      setTeamDockExpanded(false);
      setMessages(msgs);
      const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant' && m.traces.length > 0);
      setSelectedTraces(lastAssistant?.traces ?? []);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to open session', 'err');
    }
  }

  useEffect(() => {
    loadInitial();
    return () => streamController.current?.abort();
  }, []);

  useEffect(() => {
    if (messages.length === 0 && !sending) return;
    const container = chatContainerRef.current;
    if (container && followChat.current) {
      container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
    }
  }, [messages, sending]);

  async function handleNewSession() {
    if (sending) return;
    try {
      const { session } = await api.createAgentSession({ title: `Session ${sessions.length + 1}` });
      setSessions((prev) => [session, ...prev]);
      setActiveSession(session);
      setMessages([]);
      setTeamDockExpanded(false);
      setSelectedTraces([]);
      onNotify('Created new persistent agent session');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to create session', 'err');
    }
  }

  async function handleDeleteSession(id: string) {
    if (sending) return;
    try {
      await api.deleteAgentSession(id);
      const next = sessions.filter((s) => s.id !== id);
      setSessions(next);
      if (activeSession?.id === id) {
        if (next.length > 0) await selectSession(next[0].id);
        else {
          setActiveSession(null);
          setMessages([]);
          setSelectedTraces([]);
        }
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to delete session', 'err');
    }
  }

  function handleUpdateSession(patch: Partial<AgentSessionRecord> | ((session: AgentSessionRecord) => Partial<AgentSessionRecord>)) {
    const operation = updateQueue.current.then(async () => {
      try {
        const current = sessionRef.current;
        if (!current) {
          const { session: base } = await api.createAgentSession({ title: 'New Chat' });
          setSessions((prev) => [base, ...prev]);
          setActiveSession(base);
          const changes = typeof patch === 'function' ? patch(base) : patch;
          const { session } = await api.updateAgentSession(base.id, changes);
          setActiveSession(session);
          setSessions((prev) => prev.map((s) => s.id === session.id ? session : s));
        } else {
          const changes = typeof patch === 'function' ? patch(current) : patch;
          const { session } = await api.updateAgentSession(current.id, changes);
          if (sessionRef.current?.id === current.id) setActiveSession(session);
          setSessions((prev) => prev.map((s) => s.id === session.id ? session : s));
        }
        return true;
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Failed to save session config', 'err');
        return false;
      }
    });
    updateQueue.current = operation;
    return operation;
  }

  async function handleToggleTool(toolName: string) {
    const enabled = sessionRef.current?.enabledTools.includes(toolName) ?? false;
    setPendingTools((prev) => ({ ...prev, [toolName]: !enabled }));
    try {
      await handleUpdateSession((session) => ({
        enabledTools: session.enabledTools.includes(toolName)
          ? session.enabledTools.filter((t) => t !== toolName)
          : [...session.enabledTools, toolName],
      }));
    } finally {
      setPendingTools((prev) => {
        const next = { ...prev };
        delete next[toolName];
        return next;
      });
    }
  }

  async function handleSend(promptOverride?: string, regenerateMessageId?: string) {
    const text = (promptOverride ?? input).trim();
    if (!text || streamController.current) return;

    followChat.current = true;
    setShowJumpToLatest(false);
    const controller = new AbortController();
    streamController.current = controller;
    setSending(true);
    setRunError(null);
    let targetSession = sessionRef.current;
    let streamedText = '';

    try {
      await updateQueue.current;
      controller.signal.throwIfAborted();
      targetSession = sessionRef.current;
      if (!targetSession) {
        const created = await api.createAgentSession({ title: text.slice(0, 38) });
        targetSession = created.session;
        setSessions((prev) => [created.session, ...prev]);
        setActiveSession(created.session);
      }

      controller.signal.throwIfAborted();
      const sessionId = targetSession.id;
      const optimisticUser: AgentMessageRecord = {
        id: `temp_${Date.now()}`,
        sessionId,
        role: 'user',
        content: text,
        traces: [],
        createdAt: new Date().toISOString(),
      };
      const streamAssistantId = `temp_stream_${Date.now()}`;
      if (!regenerateMessageId) setMessages((prev) => {
        const last = prev.at(-1);
        return last?.role === 'user' && last.content === text ? prev : [...prev, optimisticUser];
      });
      else setMessages((prev) => prev.filter((m) => m.id !== regenerateMessageId));
      if (!promptOverride) setInput('');

      setLiveTraces([]);
      const res = await api.runAgentTurnStream(
        {
          sessionId,
          message: text,
          plannerClass: targetSession.plannerClass,
          executionClass: targetSession.executionClass,
          preferredModel: targetSession.preferredModel ?? null,
          strategy: targetSession.strategy,
          orchestratorMode: targetSession.orchestratorMode ?? 'auto',
          selectedSubagentIds: targetSession.selectedSubagentIds ?? [],
          enabledTools: targetSession.enabledTools,
        },
        (delta) => {
          streamedText += delta;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === streamAssistantId);
            if (!exists) {
              return [
                ...prev,
                {
                  id: streamAssistantId,
                  sessionId,
                  role: 'assistant',
                  content: streamedText,
                  traces: [],
                  createdAt: new Date().toISOString(),
                },
              ];
            }
            return prev.map((m) => (m.id === streamAssistantId ? { ...m, content: streamedText } : m));
          });
        },
        (trace) => {
          const mergeTrace = (prev: AgentStepTrace[]) =>
            [...prev.filter((t) => t.stepNumber !== trace.stepNumber), trace].sort(
              (a, b) => a.stepNumber - b.stepNumber,
            );
          setLiveTraces(mergeTrace);
          setSelectedTraces(mergeTrace);
        },
        { signal: controller.signal, regenerateMessageId },
      );
      const refreshed = await api.getSessionMessages(sessionId);
      setMessages(refreshed.messages);
      setSelectedTraces(res.message.traces);
      setRightTab('trace');
    } catch (err) {
      if (targetSession) {
        try {
          const refreshed = await api.getSessionMessages(targetSession.id);
          setMessages(refreshed.messages);
        } catch {
          setMessages((prev) => prev.filter((m) => !m.id.startsWith('temp_')));
        }
      }
      if (controller.signal.aborted) {
        if (targetSession && streamedText) setRunError({ sessionId: targetSession.id, message: 'Response stopped', partialText: streamedText });
        onNotify('Response stopped');
      }
      else {
        const message = err instanceof Error ? err.message : 'Agent call failed';
        if (targetSession) setRunError({ sessionId: targetSession.id, message, partialText: streamedText || undefined });
        else onNotify(message, 'err');
      }
    } finally {
      streamController.current = null;
      setLiveTraces([]);
      setSending(false);
    }
  }

  async function handleCreateCustomTool(e: React.FormEvent) {
    e.preventDefault();
    try {
      const { tool } = await api.createCustomTool(newTool);
      setCustomTools((prev) => [tool, ...prev]);
      if (activeSession) {
        await handleUpdateSession({ enabledTools: [...activeSession.enabledTools, tool.name] });
      }
      setToolModalOpen(false);
      setNewTool((f) => ({ ...f, name: '', description: '' }));
      onNotify(`Registered custom tool "${tool.name}"`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to create custom tool', 'err');
    }
  }

  async function handleDeleteCustomTool(id: string) {
    try {
      await api.deleteCustomTool(id);
      setCustomTools((prev) => prev.filter((t) => t.id !== id));
      onNotify('Deleted custom tool');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Delete failed', 'err');
    }
  }

  const activeReadyModelCount = (() => {
    const enabledProvIds = new Set(providers.filter((p) => p.enabled).map((p) => p.id));
    const activeProvIds = new Set(
      keys
        .filter((k) => k.enabled && k.status !== 'dead' && enabledProvIds.has(k.providerId))
        .map((k) => k.providerId),
    );
    return models.filter((m) => m.enabled && activeProvIds.has(m.providerId)).length;
  })();

  const filteredSessions = sessions.filter(
    (s) => !sessionSearch.trim() || s.title.toLowerCase().includes(sessionSearch.trim().toLowerCase()),
  );

  async function handleModelSelect(modelName: string | null) {
    if (await handleUpdateSession({ preferredModel: modelName })) {
      onNotify(modelName ? `Model set to ${modelName}` : 'Automatic model routing enabled');
    }
  }

  async function handleToggleSubAgent(saId: string) {
    await handleUpdateSession((session) => {
      const ids = session.selectedSubagentIds ?? [];
      const next = ids.includes(saId) ? ids.filter((id) => id !== saId) : [...ids, saId];
      return { selectedSubagentIds: next, ...(next.length ? { orchestratorMode: 'always' as const } : {}) };
    });
  }

  async function handleSaveSubAgent(payload: {
    id?: string;
    name: string;
    role: string;
    modelName: string | null;
    modelClass: ModelClassId;
    instructions: string;
  }) {
    if (payload.id) {
      const { subagent } = await api.updateSubAgent(payload.id, payload);
      setSubagents((prev) => prev.map((s) => (s.id === subagent.id ? subagent : s)));
      onNotify(`Updated sub-agent "${subagent.name}"`);
      return;
    }
    const { subagent } = await api.createSubAgent(payload);
    setSubagents((prev) => [...prev, subagent]);
    const currentIds = activeSession?.selectedSubagentIds ?? [];
    const nextIds = [...currentIds, subagent.id];
    if (activeSession) {
      await handleUpdateSession({
        selectedSubagentIds: nextIds,
        orchestratorMode: 'always',
      });
    } else {
      const { session } = await api.createAgentSession({
        title: 'Orchestrator Team',
        orchestratorMode: 'always',
        plannerClass: 'reasoning-large',
        strategy: 'most-capable',
        selectedSubagentIds: nextIds,
      });
      setSessions((prev) => [session, ...prev]);
      setActiveSession(session);
      setMessages([]);
    }
    onNotify(`Added & selected sub-agent "${subagent.name}"`);
  }

  async function handleDeleteSubAgent(id: string) {
    try {
      await api.deleteSubAgent(id);
      setSubagents((prev) => prev.filter((s) => s.id !== id));
      setSessions((prev) =>
        prev.map((s) => ({
          ...s,
          selectedSubagentIds: (s.selectedSubagentIds ?? []).filter((sid) => sid !== id),
        })),
      );
      setActiveSession((prev) =>
        prev
          ? {
              ...prev,
              selectedSubagentIds: (prev.selectedSubagentIds ?? []).filter((sid) => sid !== id),
            }
          : null,
      );
      onNotify('Removed sub-agent');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to remove sub-agent', 'err');
    }
  }

  function renderTeamBar(placement: 'down' | 'up') {
    const showTeam = teamDockExpanded;
    if (!showTeam) return null;
    return (
      <OrchestratorTeamBar
        providers={providers}
        models={models}
        keys={keys}
        selectedModel={activeSession?.preferredModel ?? null}
        plannerClass={activeSession?.plannerClass ?? 'balanced'}
        subagents={subagents}
        selectedSubagentIds={activeSession?.selectedSubagentIds ?? []}
        placement={placement}
        onSelectOrchestratorModel={handleModelSelect}
        onRefreshCatalog={refreshCatalog}
        onToggleSubAgent={handleToggleSubAgent}
        onAddSubAgent={() => {
          setEditingSubagent(null);
          setSubagentModalOpen(true);
        }}
        onEditSubAgent={(sa) => {
          setEditingSubagent(sa);
          setSubagentModalOpen(true);
        }}
        onDeleteSubAgent={handleDeleteSubAgent}
      />
    );
  }

  async function handleOrchestratorModeChange(mode: OrchestratorMode) {
    if (await handleUpdateSession({ orchestratorMode: mode })) onNotify(`Agent mode set to ${mode}`);
  }

  async function handleAssistantPreset(card: (typeof ASSISTANT_CARDS)[number]) {
    const nextOrchMode = card.orchestratorMode ?? 'auto';
    if (activeSession) {
      const saved = await handleUpdateSession({
        plannerClass: card.plannerClass,
        strategy: card.strategy,
        orchestratorMode: nextOrchMode,
        ...(nextOrchMode === 'always' ? {} : { preferredModel: null }),
      });
      if (!saved) return;
    } else {
      const { session } = await api.createAgentSession({
        title: card.title,
        plannerClass: card.plannerClass,
        strategy: card.strategy,
        orchestratorMode: nextOrchMode,
      });
      setSessions((prev) => [session, ...prev]);
      setActiveSession(session);
      setMessages([]);
    }
    if (card.prompt) {
      handleSend(card.prompt);
    } else {
      onNotify(`Switched to ${card.title} (class:${card.plannerClass})`);
    }
  }

  const isOrchActive = (activeSession?.orchestratorMode ?? 'auto') === 'always';
  const selectedSubagentCount = activeSession?.selectedSubagentIds?.length ?? 0;

  if (initializing) return <div role="status" className="p-5 text-sm text-[var(--ui-a1a1aa)]">Loading Agent Studio…</div>;

  return (
    <div className="studio-workspace relative flex w-full flex-col gap-3 lg:h-[calc(100dvh-112px)] lg:flex-row">
      {/* Column 1: Slimmer AionUi-style Conversation Rail */}
      {sessionsOpen && (
        <aside className="studio-rail flex max-h-[200px] w-full shrink-0 flex-col overflow-hidden lg:max-h-none lg:w-[220px]">
          <div className="space-y-3 border-b border-[var(--ui-303036)] p-3">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleNewSession}
                className="new-chat-button"
              >
                <Plus className="w-3.5 h-3.5 text-[var(--ui-a78bfa)]" />
                New Chat
              </button>
              <button
                type="button"
                onClick={() => setSessionsOpen(false)}
                aria-label="Hide sessions sidebar"
                className="inline-flex rounded-xl border border-[var(--ui-303036)] bg-[var(--ui-17171a)] p-2 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-d4d4d8)]"
              >
                <PanelLeft className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--ui-85858f)] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={sessionSearch}
                onChange={(e) => setSessionSearch(e.target.value)}
                placeholder="Search chats..."
                className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-[var(--ui-17171a)] border border-[var(--ui-303036)] rounded-lg text-[var(--ui-e4e4e7)] placeholder:text-[var(--ui-85858f)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
              />
            </div>
          </div>

          <div className="px-3 pt-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--ui-85858f)]">
            Conversations
          </div>
          <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-1">
            {filteredSessions.length === 0 && (
              <p className="px-2 py-3 text-xs leading-relaxed text-[var(--ui-a1a1aa)]">
                {sessionSearch ? 'No matching conversations.' : 'Your conversations will appear here.'}
              </p>
            )}
            {filteredSessions.map((s) => {
              const active = activeSession?.id === s.id;
              const sessOrch = (s.orchestratorMode ?? 'auto') === 'always';
              return (
                <div
                  key={s.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={active}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      selectSession(s.id);
                    }
                  }}
                  onClick={() => selectSession(s.id)}
                  className={`group px-2.5 py-2 rounded-xl cursor-pointer flex items-center justify-between gap-1.5 transition-all ${
                    active
                      ? sessOrch
                        ? 'bg-[var(--ui-2b2041)] border border-[var(--ui-a78bfa)]/45 text-[var(--ui-fafafa)]'
                        : 'bg-[var(--ui-2b2041)] border border-[var(--ui-553a80)] text-[var(--ui-fafafa)]'
                      : 'text-[var(--ui-d4d4d8)] border border-transparent hover:bg-[var(--ui-242429)]/70'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className={`w-6 h-6 rounded-lg flex items-center justify-center shrink-0 ${
                        active
                          ? sessOrch
                            ? 'bg-[var(--ui-a78bfa)]/20 text-[var(--ui-c4b5fd)]'
                            : 'bg-[var(--ui-a78bfa)]/15 text-[var(--ui-a78bfa)]'
                          : 'bg-[var(--ui-1d1d22)] text-[var(--ui-85858f)]'
                      }`}
                    >
                      {sessOrch ? <GitFork className="w-3.5 h-3.5" /> : <MessageSquare className="w-3.5 h-3.5" />}
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-medium truncate">{s.title}</p>
                      <p className="text-[10px] font-mono text-[var(--ui-85858f)] truncate">
                        {s.preferredModel
                          ? s.preferredModel.split('/').pop()
                          : sessOrch
                            ? 'orchestrator'
                            : `auto · ${s.plannerClass}`}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteSession(s.id);
                    }}
                    aria-label="Delete session"
                    className="p-1 text-[var(--ui-85858f)] hover:text-[var(--ui-ef4444)] shrink-0 opacity-60 group-hover:opacity-100"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        </aside>
      )}

      {/* Column 2: Spacious Cyber-Studio Chat Workspace */}
      <section
        style={{ flex: '1 1 0%', minWidth: 0 }}
        className="studio-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {/* Crisp Glass Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ui-303036)] bg-[var(--ui-1c1c20)] px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2 min-w-0">
            {!sessionsOpen && (
              <button
                type="button"
                onClick={() => setSessionsOpen(true)}
                aria-label="Show sessions sidebar"
                title="Show conversations"
                className="p-1.5 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)] bg-[var(--ui-1d1d22)] border border-[var(--ui-29292f)] rounded-lg shrink-0"
              >
                <PanelLeft className="w-4 h-4" />
              </button>
            )}
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[var(--ui-302343)] text-[var(--ui-a78bfa)]"><MessageSquare size={16} /></span>
            <span className="truncate font-display text-sm font-semibold text-[var(--ui-fafafa)]">
              {activeSession?.title || 'New Chat'}
            </span>
            <span
              className={`hidden sm:inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[10.5px] font-mono max-w-[260px] truncate ${
                isOrchActive
                  ? 'bg-[var(--ui-a78bfa)]/12 border-[var(--ui-a78bfa)]/35 text-[var(--ui-ddd6fe)]'
                  : 'bg-[var(--ui-29272f)] border-[var(--ui-38383f)] text-[var(--ui-c4b5fd)]'
              }`}
            >
              {isOrchActive ? 'Orchestrator · ' : ''}
              {activeSession?.preferredModel || (isOrchActive ? 'Auto · Reliable lead' : `class:${activeSession?.plannerClass ?? 'balanced'}`)}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setRightTab('agents');
                setInspectorOpen(true);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                selectedSubagentCount > 0 || isOrchActive
                  ? 'bg-[var(--ui-a78bfa)]/12 border-[var(--ui-a78bfa)]/35 text-[var(--ui-e9d5ff)] hover:bg-[var(--ui-a78bfa)]/20'
                  : 'bg-[var(--ui-202024)] border-[var(--ui-29292f)] text-[var(--ui-d4d4d8)] hover:text-[var(--ui-fafafa)]'
              }`}
            >
              <Users className="w-3.5 h-3.5 text-[var(--ui-a78bfa)]" />
              <span>Sub-Agents ({selectedSubagentCount || subagents.length})</span>
            </button>

            {activeSession && messages.length > 0 && !sending && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await api.clearSessionMessages(activeSession.id);
                    setMessages([]);
                    setSelectedTraces([]);
                    onNotify('Cleared conversation history');
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : 'Failed to clear chat', 'err');
                  }
                }}
                className="px-2.5 py-1 text-xs text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fca5a5)] bg-[var(--ui-202024)] border border-[var(--ui-29292f)] rounded-lg whitespace-nowrap transition-colors"
              >
                Clear
              </button>
            )}

            <button
              type="button"
              onClick={() => setInspectorOpen((v) => !v)}
              aria-label="Toggle Trace & Config panel"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                inspectorOpen
                  ? 'bg-[var(--ui-302343)] border-[var(--ui-a78bfa)]/50 text-[var(--ui-a78bfa)]'
                  : 'bg-[var(--ui-202024)] border-[var(--ui-29292f)] text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]'
              }`}
            >
              <PanelRight className="w-3.5 h-3.5" />
              Inspector
            </button>
          </div>
        </div>

        {/* Guid Home (Empty) vs Active Conversation */}
        {messages.length === 0 ? (
          <div
            ref={chatContainerRef}
            className="studio-sky flex flex-1 flex-col overflow-y-auto px-4 py-6 sm:px-8 sm:py-8"
          >
            <div className="studio-welcome space-y-6">
              <div className="space-y-3 text-center">
                <img src="/axon-mark.svg" alt="" className="mx-auto h-12 w-12" />
                <div>
                  <h2 className="font-display text-2xl font-semibold tracking-tight text-[var(--ui-fafafa)] sm:text-3xl">
                    What would you like to work on?
                  </h2>
                  <p className="mt-1.5 text-sm text-[var(--ui-a1a1aa)]">Start a conversation with AXON.</p>
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {SUGGESTED_PROMPTS.map((suggestion) => (
                    <button key={suggestion.label} type="button" className="suggestion-chip"
                      onClick={() => {
                        setInput(suggestion.prompt);
                        document.querySelector<HTMLTextAreaElement>('[aria-label="Message to agent"]')?.focus();
                      }}>{suggestion.label}</button>
                  ))}
                </div>
              </div>
              <div className="welcome-controls">
              <details className="welcome-options">
                <summary>Routing mode</summary>
                <div className="flex flex-wrap items-center gap-2">
                  <div role="group" aria-label="Routing mode" className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--ui-38383f)] bg-[var(--ui-1c1c20)] p-1">
                  {MODE_PILLS.map((pill) => {
                    const Icon = pill.icon;
                    const active =
                      pill.orchestratorMode === 'always'
                        ? isOrchActive
                        : !isOrchActive && (activeSession?.plannerClass ?? 'balanced') === pill.id;
                    return (
                      <button
                        key={pill.key}
                        type="button"
                        onClick={async () => {
                          const patch = {
                            plannerClass: pill.id,
                            orchestratorMode: pill.orchestratorMode,
                            ...(pill.strategy ? { strategy: pill.strategy } : {}),
                          };
                          if (activeSession) {
                            await handleUpdateSession(patch);
                          } else {
                            const { session } = await api.createAgentSession({
                              title: `${pill.label} Session`,
                              ...patch,
                            });
                            setSessions((prev) => [session, ...prev]);
                            setActiveSession(session);
                            setMessages([]);
                          }
                        }}
                        aria-pressed={active}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                          active
                            ? pill.orchestratorMode === 'always'
                              ? 'bg-gradient-to-r from-[var(--ui-a78bfa)]/25 to-[var(--ui-a78bfa)]/15 text-[var(--ui-f5f3ff)] shadow-sm border border-[var(--ui-a78bfa)]/60'
                              : 'bg-[var(--ui-21182f)] text-[var(--ui-fafafa)] shadow-sm border border-[var(--ui-a78bfa)]/50'
                            : 'text-[var(--ui-a1a1aa)] hover:text-[var(--ui-e4e4e7)]'
                        }`}
                      >
                        <Icon
                          className={`w-3.5 h-3.5 ${
                            active ? (pill.orchestratorMode === 'always' ? 'text-[var(--ui-c4b5fd)]' : 'text-[var(--ui-a78bfa)]') : ''
                          }`}
                        />
                        <span>{pill.label}</span>
                      </button>
                    );
                  })}
                  </div>
                </div>
              </details>

              {/* AionUi Assistant Preset Grid */}
              <details className="welcome-options">
                <summary>
                  Assistant presets
                </summary>
                <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                  {ASSISTANT_CARDS.map((card) => {
                    const Icon = card.icon;
                    return (
                      <button
                        key={card.title}
                        type="button"
                        onClick={() => handleAssistantPreset(card)}
                        className="studio-preset group"
                      >
                        <ArrowUpRight size={14} aria-hidden="true" className="absolute right-3 top-3 text-[var(--ui-85858f)] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
                        <div className={`studio-preset-icon border ${card.accent}`}>
                          <Icon className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[var(--ui-fafafa)] group-hover:text-[var(--ui-a78bfa)] transition-colors truncate">
                            {card.title}
                          </p>
                          <p className="text-[11px] text-[var(--ui-a1a1aa)] line-clamp-2 mt-0.5 leading-snug">
                            {card.desc}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </details>
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Active Conversation Stream */}
            <div
              ref={chatContainerRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                followChat.current = nearBottom;
                setShowJumpToLatest(!nearBottom);
              }}
              className="studio-stream flex-1 overflow-y-auto px-4 py-6 sm:px-7"
            >
              <div className="chat-transcript mx-auto w-full max-w-[768px] space-y-7">
                {messages.map((m) => {
                  const lastStep = m.traces[m.traces.length - 1];
                  const totalLatency = m.traces.reduce((acc, s) => acc + (s.latencyMs || 0), 0);
                  const totalTokens = m.traces.reduce((acc, s) => acc + (s.tokens || 0), 0);

                  if (m.role === 'user') {
                    return (
                      <div key={m.id} className="flex flex-col items-end gap-1.5">
                        <div className="max-w-[85%] rounded-[22px] bg-[var(--ui-27272d)] px-4 py-2.5 text-[var(--ui-fafafa)]">
                          <div className="whitespace-pre-wrap break-words text-[15px] leading-relaxed">
                            {m.content}
                          </div>
                        </div>
                        {!sending && m.id === messages.at(-1)?.id && runError?.sessionId === m.sessionId && (
                          <div role="alert" className="run-error">
                            <p>{runError.message}</p>
                          </div>
                        )}
                        {!sending && m.id === messages.at(-1)?.id && (
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button type="button" onClick={() => handleSend(m.content)}
                              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-[var(--ui-a78bfa)] hover:bg-[var(--ui-29272f)]">
                              <RotateCcw size={13} /> Retry response
                            </button>
                            <span className="text-xs text-[var(--ui-71717a)]">Retry with</span>
                            <ModelPickerPopover
                              providers={providers} models={models} keys={keys}
                              selectedModel={activeSession?.preferredModel ?? null}
                              plannerClass={activeSession?.plannerClass ?? 'balanced'}
                              onRefresh={refreshCatalog} placement="up" accent="violet"
                              ariaLabel="Choose a model to retry"
                              onSelect={(model) => {
                                void (async () => {
                                  if (await handleUpdateSession({ preferredModel: model })) await handleSend(m.content);
                                })();
                              }}
                            />
                          </div>
                        )}
                      </div>
                    );
                  }

                  const subagentTraces = m.traces.filter((t) => t.stage === 'subagent');
                  const isOrchestrated = subagentTraces.length > 0;

                  return (
                    <div key={m.id} className="flex items-start gap-3">
                      <div
                        className={`w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 mt-1 shadow-sm ${
                          isOrchestrated
                            ? 'bg-[var(--ui-a78bfa)]/15 border-[var(--ui-a78bfa)]/40'
                            : 'bg-[var(--ui-a78bfa)]/12 border-[var(--ui-a78bfa)]/35'
                        }`}
                      >
                        {isOrchestrated ? (
                          <GitFork className="w-4 h-4 text-[var(--ui-c4b5fd)]" />
                        ) : (
                          <Bot className="w-4 h-4 text-[var(--ui-a78bfa)]" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0 flex-wrap">
                            <span className="text-[11px] font-semibold text-[var(--ui-fafafa)]">
                              {isOrchestrated ? 'Orchestrator' : 'AXON'}
                            </span>
                            {isOrchestrated && (
                              <span className="px-2 py-0.5 rounded-full bg-[var(--ui-a78bfa)]/15 border border-[var(--ui-a78bfa)]/30 text-[10px] font-medium text-[var(--ui-ddd6fe)]">
                                {subagentTraces.length} sub-agents
                              </span>
                            )}
                            {lastStep?.resolvedModel && (
                              <span className="px-2 py-0.5 rounded-full bg-[var(--ui-141416)] border border-[var(--ui-38383f)] font-mono text-[10px] text-[var(--ui-c4b5fd)] truncate max-w-[240px]">
                                {lastStep.providerName ? `${lastStep.providerName} · ` : ''}
                                {lastStep.resolvedModel}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-[10px] font-mono text-[var(--ui-a1a1aa)]">
                            {totalLatency > 0 && (
                              <span className="inline-flex items-center gap-0.5 text-[var(--ui-10b981)]">
                                <Zap className="w-3 h-3" />
                                {totalLatency}ms
                              </span>
                            )}
                            {totalTokens > 0 && <span>{totalTokens} tok</span>}
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(m.content);
                                  setCopiedMsgId(m.id);
                                  setTimeout(() => setCopiedMsgId((cur) => (cur === m.id ? null : cur)), 1500);
                                } catch {
                                  onNotify('Unable to copy message', 'err');
                                }
                              }}
                              aria-label="Copy assistant response"
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--ui-27272d)] text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
                            >
                              {copiedMsgId === m.id ? (
                                <Check className="w-3 h-3 text-[var(--ui-10b981)]" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </button>
                            {!sending && m.id === messages[messages.length - 1]?.id && messages[messages.length - 2]?.role === 'user' && (
                              <button type="button" aria-label="Regenerate response" title="Regenerate response"
                                onClick={() => handleSend(messages[messages.length - 2].content, m.id)}
                                className="inline-flex items-center p-1 rounded hover:bg-[var(--ui-27272d)] text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]">
                                <RotateCcw size={14} />
                              </button>
                            )}
                            {m.traces.length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedTraces(m.traces);
                                  setRightTab('trace');
                                  setInspectorOpen(true);
                                }}
                                className="px-2 py-0.5 rounded bg-[var(--ui-a78bfa)]/10 text-[var(--ui-a78bfa)] hover:bg-[var(--ui-a78bfa)]/20 transition-colors"
                              >
                                {m.traces.length} {m.traces.length === 1 ? 'step' : 'steps'}
                              </button>
                            )}
                          </div>
                        </div>
                        {subagentTraces.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 mb-2.5">
                            {subagentTraces.map((sa) => (
                              <button
                                key={sa.stepNumber}
                                type="button"
                                onClick={() => {
                                  setSelectedTraces(m.traces);
                                  setRightTab('trace');
                                  setInspectorOpen(true);
                                }}
                                title={sa.subagentTask || sa.summary}
                                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[10.5px] font-mono transition-colors ${
                                  sa.subagentStatus === 'failed'
                                    ? 'bg-[var(--ui-ef4444)]/10 border-[var(--ui-ef4444)]/30 text-[var(--ui-fca5a5)]'
                                    : 'bg-[var(--ui-141416)] border-[var(--ui-38383f)] hover:border-[var(--ui-a78bfa)]/50 text-[var(--ui-d4d4d8)]'
                                }`}
                              >
                                <span
                                  className={`w-1.5 h-1.5 rounded-full ${
                                    sa.subagentStatus === 'failed' ? 'bg-[var(--ui-ef4444)]' : 'bg-[var(--ui-10b981)]'
                                  }`}
                                />
                                <span className="text-[var(--ui-ddd6fe)]">{sa.subagentRole || `Worker ${sa.stepNumber}`}</span>
                                {sa.resolvedModel && (
                                  <span className="text-[var(--ui-85858f)] truncate max-w-[130px]">{sa.resolvedModel}</span>
                                )}
                                <span className="text-[var(--ui-a1a1aa)]">{sa.latencyMs}ms</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <ActivityTimeline traces={m.traces} />
                        <ChatMessageBody content={m.content} />
                      </div>
                    </div>
                  );
                })}
                {!sending && runError?.sessionId === activeSession?.id && runError?.partialText && (
                  <div className="rounded-xl border border-[var(--ui-38383f)] p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs text-[var(--ui-a1a1aa)]">
                      <span>Incomplete response · {runError.message}</span>
                      <button type="button" className="inline-flex items-center gap-1 text-[var(--ui-a78bfa)]" onClick={() => {
                        if (!navigator.clipboard) { onNotify('Clipboard unavailable', 'err'); return; }
                        void navigator.clipboard.writeText(runError.partialText!).then(
                          () => onNotify('Partial response copied'),
                          () => onNotify('Could not copy response', 'err'),
                        );
                      }}><Copy size={13} /> Copy</button>
                    </div>
                    <ChatMessageBody content={runError.partialText} />
                  </div>
                )}
                {sending && (liveTraces.length > 0 || !messages.some((m) => m.id.startsWith('temp_stream_'))) && (
                  <div className="flex items-start gap-3">
                    <div className="w-7 h-7 rounded-lg bg-[var(--ui-a78bfa)]/10 border border-[var(--ui-a78bfa)]/30 flex items-center justify-center shrink-0">
                      <GitFork className="w-4 h-4 text-[var(--ui-a78bfa)] animate-pulse" />
                    </div>
                    <div className="px-4 py-3 rounded-2xl rounded-tl-sm bg-[var(--ui-242029)] border border-[var(--ui-29292f)] text-xs text-[var(--ui-a1a1aa)] space-y-2 max-w-[85%]">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex gap-1">
                          <span className="w-1.5 h-1.5 rounded-full bg-[var(--ui-a78bfa)] animate-bounce" />
                          <span className="w-1.5 h-1.5 rounded-full bg-[var(--ui-a78bfa)] animate-bounce [animation-delay:150ms]" />
                          <span className="w-1.5 h-1.5 rounded-full bg-[var(--ui-a78bfa)] animate-bounce [animation-delay:300ms]" />
                        </span>
                        <span>
                          {(activeSession?.orchestratorMode ?? 'auto') === 'always'
                            ? 'Orchestrating via'
                            : 'Working via'}{' '}
                          <span className="font-mono text-[var(--ui-d4d4d8)]">
                            {activeSession?.preferredModel || ((activeSession?.orchestratorMode ?? 'auto') === 'always'
                              ? 'automatic lead' : `class:${activeSession?.plannerClass ?? 'balanced'}`)}
                          </span>
                          ...
                        </span>
                      </div>
                      <ActivityTimeline traces={liveTraces} live />
                    </div>
                  </div>
                )}
              </div>
              {showJumpToLatest && <div className="sticky bottom-2 flex justify-center pointer-events-none">
                <button type="button" onClick={jumpToLatest} className="jump-latest pointer-events-auto">Jump to latest ↓</button>
              </div>}
            </div>

          </>
        )}
            {/* Bottom Docked AionUi Composer + Orchestrator Team Dock */}
            <div className="chat-composer-dock shrink-0 px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
              <div className="mx-auto w-full max-w-[768px]">
                <AionComposerCard
                  input={input}
                  onChangeInput={setInput}
                  onSubmit={() => handleSend()}
                  sending={sending}
                  onStop={() => streamController.current?.abort()}
                  providers={providers}
                  models={models}
                  keys={keys}
                  selectedModel={activeSession?.preferredModel ?? null}
                  plannerClass={activeSession?.plannerClass ?? 'balanced'}
                  strategy={activeSession?.strategy ?? 'fastest'}
                  orchestratorMode={activeSession?.orchestratorMode ?? 'auto'}
                  enabledToolsCount={activeSession?.enabledTools.length ?? 5}
                  subagentsCount={subagents.length}
                  selectedSubagentsCount={selectedSubagentCount}
                  activeReadyModelCount={activeReadyModelCount}
                  onSelectModel={handleModelSelect}
                  onChangeStrategy={(s) => handleUpdateSession({ strategy: s })}
                  onChangeOrchestratorMode={handleOrchestratorModeChange}
                  onRefreshCatalog={refreshCatalog}
                  onOpenTools={() => {
                    setRightTab('tools');
                    setInspectorOpen(true);
                  }}
                  onCloseTeam={() => setTeamDockExpanded(false)}
                  onOpenSubAgents={() => {
                    setTeamDockExpanded(true);
                  }}
                  onOpenInspector={() => {
                    setRightTab('config');
                    setInspectorOpen(true);
                  }}
                  teamBar={renderTeamBar('up')}
                  placement="up"
                />
              </div>
            </div>
      </section>

      {/* Column 3: Non-Squishing Glass Inspector Drawer (Trace / Agents / Tools / Config) */}
      {inspectorOpen && (
        <aside className="studio-inspector w-full lg:absolute lg:top-0 lg:right-0 lg:bottom-0 lg:z-30 lg:w-[360px] 2xl:static 2xl:w-[340px] 2xl:shrink-0 bg-[var(--ui-1c1c20)] border border-[var(--ui-414149)] rounded-2xl flex flex-col overflow-hidden max-h-[460px] lg:max-h-none shadow-2xl shadow-black/80">
          <div className="px-2.5 py-2.5 border-b border-[var(--ui-29292f)] flex items-center gap-1">
            {([
              { id: 'trace', label: 'Trace' },
              { id: 'agents', label: 'Agents' },
              { id: 'tools', label: 'Tools' },
              { id: 'config', label: 'Config' },
            ] as const).map((tab) => (
              <button
                key={tab.id}
                onClick={() => setRightTab(tab.id)}
                className={`flex-1 px-2 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                  rightTab === tab.id ? 'bg-[var(--ui-29292f)] text-[var(--ui-fafafa)]' : 'text-[var(--ui-a1a1aa)] hover:text-[var(--ui-e4e4e7)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setInspectorOpen(false)}
              aria-label="Close inspector"
              className="p-1.5 text-[var(--ui-85858f)] hover:text-[var(--ui-fafafa)] rounded-md shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

        <div className="flex-1 overflow-y-auto p-4 text-xs">
          {rightTab === 'agents' && (
            <div className="space-y-4">
              <div className="p-3 rounded-xl bg-[var(--ui-171719)] border border-[var(--ui-a78bfa)]/30 space-y-2">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--ui-ddd6fe)]">
                  <Crown className="w-3.5 h-3.5 text-[var(--ui-a78bfa)]" />
                  <span>Lead Orchestrator Model</span>
                </div>
                <p className="text-[11px] text-[var(--ui-a1a1aa)] leading-snug">
                  Pick a model for planning and synthesis, or let Auto consider capability, reliability and latency.
                </p>
                <div className="pt-0.5 flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-[var(--ui-c4b5fd)] truncate">
                    {activeSession?.preferredModel || 'Auto · Reliable lead'}
                  </span>
                  {activeSession?.preferredModel && (
                    <button
                      type="button"
                      onClick={() => handleModelSelect(null)}
                      className="text-[10.5px] text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)] underline shrink-0"
                    >
                      Reset Auto
                    </button>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between">
                <span className="font-semibold text-[var(--ui-fafafa)]">Custom Sub-Agents ({subagents.length})</span>
                <button
                  type="button"
                  onClick={() => {
                    setEditingSubagent(null);
                    setSubagentModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--ui-e9d5ff)] bg-[var(--ui-a78bfa)]/15 hover:bg-[var(--ui-a78bfa)]/25 border border-[var(--ui-a78bfa)]/40 rounded-lg"
                >
                  <Plus className="w-3 h-3" />
                  Add Sub-Agent
                </button>
              </div>

              <div className="space-y-2">
                {subagents.length === 0 ? (
                  <p className="text-[var(--ui-a1a1aa)] py-6 text-center">
                    No sub-agents configured yet. Create one to hand-pick exact worker models and roles.
                  </p>
                ) : (
                  subagents.map((sa) => {
                    const selected = activeSession?.selectedSubagentIds?.includes(sa.id) ?? false;
                    return (
                      <div
                        key={sa.id}
                        className={`p-3 rounded-xl border space-y-2 transition-colors ${
                          selected
                            ? 'bg-[var(--ui-252032)] border-[var(--ui-a78bfa)]/50'
                            : 'bg-[var(--ui-141416)] border-[var(--ui-29292f)]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <label className="flex items-start gap-2 cursor-pointer min-w-0">
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={() => handleToggleSubAgent(sa.id)}
                              className="mt-0.5 accent-[var(--ui-a78bfa)]"
                            />
                            <div className="min-w-0">
                              <p className="font-semibold text-[var(--ui-fafafa)] truncate">{sa.name}</p>
                              <p className="text-[11px] text-[var(--ui-a1a1aa)] truncate">{sa.role}</p>
                            </div>
                          </label>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingSubagent(sa);
                                setSubagentModalOpen(true);
                              }}
                              aria-label={`Edit ${sa.name}`}
                              className="p-1 text-[var(--ui-85858f)] hover:text-[var(--ui-a78bfa)]"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteSubAgent(sa.id)}
                              aria-label={`Delete ${sa.name}`}
                              className="p-1 text-[var(--ui-85858f)] hover:text-[var(--ui-ef4444)]"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 font-mono text-[10.5px]">
                          <span className="px-2 py-0.5 rounded bg-[var(--ui-19191d)] border border-[var(--ui-38383f)] text-[var(--ui-c4b5fd)] truncate">
                            {sa.modelName || `auto · class:${sa.modelClass}`}
                          </span>
                        </div>
                        {sa.instructions && (
                          <p className="text-[11px] text-[var(--ui-a1a1aa)] line-clamp-2">{sa.instructions}</p>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
          {rightTab === 'trace' && (
            <div className="space-y-3">
              {selectedTraces.length === 0 ? (
                <p className="text-[var(--ui-a1a1aa)] py-8 text-center">
                  Run a prompt to inspect every delegated router hop, provider, latency figure, and tool call.
                </p>
              ) : (
                selectedTraces.map((step) => (
                  <div key={step.stepNumber} className="p-3 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`font-mono font-semibold ${
                          step.stage === 'subagent' ? 'text-[var(--ui-a78bfa)]' : 'text-[var(--ui-a78bfa)]'
                        }`}
                      >
                        Step {step.stepNumber} · {step.stage}
                        {step.subagentRole ? ` (${step.subagentRole})` : ''}
                      </span>
                      <span className="font-mono tabular-nums text-[var(--ui-a1a1aa)]">{step.latencyMs}ms</span>
                    </div>
                    <p className="text-[var(--ui-e4e4e7)]">{step.summary}</p>
                    {step.subagentTask && (
                      <p className="text-[11px] text-[var(--ui-a1a1aa)] bg-[var(--ui-1d1d22)] px-2 py-1.5 rounded border border-[var(--ui-303036)]">
                        Task: {step.subagentTask}
                      </p>
                    )}
                    {step.providerName && (
                      <p className="font-mono text-[11px] text-[var(--ui-a1a1aa)]">
                        {step.providerName} · {step.resolvedModel} · {step.tokens ?? 0} tok
                        {step.failoverCount ? ` · ${step.failoverCount} failovers` : ''}
                      </p>
                    )}
                    {!step.toolName && step.toolOutput && (
                      <pre className="p-2 bg-[var(--ui-1d1d22)] rounded text-[11px] text-[var(--ui-d4d4d8)] whitespace-pre-wrap max-h-32 overflow-y-auto">
                        {step.toolOutput}
                      </pre>
                    )}
                    {step.toolName && (
                      <div className="pt-2 mt-2 border-t border-[var(--ui-303036)] space-y-1.5">
                        <p className="font-mono text-[11px] text-[var(--ui-f59e0b)]">Tool: {step.toolName}</p>
                        {step.toolInput && (
                          <pre className="p-2 bg-[var(--ui-1d1d22)] rounded text-[11px] text-[var(--ui-d4d4d8)] overflow-x-auto">
                            {JSON.stringify(step.toolInput, null, 2)}
                          </pre>
                        )}
                        {step.toolOutput && (
                          <pre className="p-2 bg-[var(--ui-1d1d22)] rounded text-[11px] text-[var(--ui-10b981)] overflow-x-auto max-h-36">
                            {step.toolOutput}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {rightTab === 'tools' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[var(--ui-fafafa)]">Built-In Tools ({builtInTools.length})</span>
                <button
                  type="button"
                  onClick={() => setToolModalOpen(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--ui-a78bfa)] bg-[var(--ui-a78bfa)]/10 border border-[var(--ui-a78bfa)]/30 rounded"
                >
                  <Wrench className="w-3 h-3" />
                  Custom JSON Tool
                </button>
              </div>

              <div className="divide-y divide-[var(--ui-303036)] border border-[var(--ui-303036)] rounded-md">
                <div className="space-y-2 p-3">
                  <input aria-label="Search built-in tools" placeholder="Search tools" value={toolSearch}
                    onChange={(event) => setToolSearch(event.target.value)}
                    className="w-full rounded-md border border-[var(--ui-38383f)] bg-[var(--ui-101012)] px-3 py-2 text-sm" />
                  <button type="button" className="topbar-action" onClick={async () => {
                    const saved = await handleUpdateSession((session) => ({
                      enabledTools: [...new Set([...session.enabledTools, ...CODING_TOOL_NAMES])],
                    }));
                    if (saved) onNotify('Coding tools enabled', 'ok');
                  }}>Enable coding tools</button>
                </div>
                {builtInTools.filter((t) => `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(toolSearch.toLowerCase().trim())).map((t) => {
                  const checked = pendingTools[t.name] ?? activeSession?.enabledTools.includes(t.name) ?? false;
                  return (
                    <label key={t.name} className="p-3 flex items-start gap-2.5 cursor-pointer hover:bg-[var(--ui-27272d)]/40">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={t.name in pendingTools}
                        onChange={() => handleToggleTool(t.name)}
                        className="mt-0.5 accent-[var(--ui-a78bfa)]"
                      />
                      <div>
                        <p className="font-medium text-[var(--ui-f1f5f9)]">{t.title}</p>
                        <p className="font-mono text-[11px] text-[var(--ui-85858f)]">{t.name}</p>
                        <p className="text-[11px] text-[var(--ui-a1a1aa)] mt-0.5">{t.description}</p>
                      </div>
                    </label>
                  );
                })}
              </div>

              {customTools.length > 0 && (
                <div className="space-y-2">
                  <p className="font-semibold text-[var(--ui-fafafa)]">Custom User Tools</p>
                  <div className="divide-y divide-[var(--ui-303036)] border border-[var(--ui-303036)] rounded-md">
                    {customTools.map((ct) => {
                      const checked = pendingTools[ct.name] ?? activeSession?.enabledTools.includes(ct.name) ?? false;
                      return (
                        <div key={ct.id} className="p-3 flex items-start justify-between gap-2">
                          <label className="flex items-start gap-2.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={ct.name in pendingTools}
                              onChange={() => handleToggleTool(ct.name)}
                              className="mt-0.5 accent-[var(--ui-a78bfa)]"
                            />
                            <div>
                              <p className="font-mono font-medium text-[var(--ui-f1f5f9)]">{ct.name}</p>
                              <p className="text-[11px] text-[var(--ui-a1a1aa)]">{ct.description}</p>
                            </div>
                          </label>
                          <button
                            type="button"
                            onClick={() => handleDeleteCustomTool(ct.id)}
                            aria-label={`Delete tool ${ct.name}`}
                            className="p-1 text-[var(--ui-85858f)] hover:text-[var(--ui-ef4444)]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {rightTab === 'config' && !activeSession && (
            <p className="text-[var(--ui-a1a1aa)] py-8 text-center">
              Create or select an agent session to configure model classes, strategy, and system instructions.
            </p>
          )}

          {rightTab === 'config' && activeSession && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-[var(--ui-fafafa)] font-semibold">
                <Settings2 className="w-4 h-4 text-[var(--ui-a78bfa)]" />
                Multi-Step Routing Overrides
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Session Title</label>
                <input
                  value={activeSession.title}
                  onChange={(e) => setActiveSession({ ...activeSession, title: e.target.value })}
                  onBlur={() => handleUpdateSession({ title: activeSession.title })}
                  className="w-full px-3 py-2 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                />
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Pinned Model (Optional)</label>
                <select
                  aria-label="Pinned Model"
                  value={activeSession.preferredModel || ''}
                  onChange={(e) => handleUpdateSession({ preferredModel: e.target.value || null })}
                  className="w-full px-2.5 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                >
                  <option value="">Auto Route (use Planner / Execution class)</option>
                  {models
                    .filter((m) => m.enabled)
                    .sort((a, b) => b.speedScore - a.speedScore || a.modelName.localeCompare(b.modelName))
                    .map((m) => (
                      <option key={m.id} value={m.modelName}>
                        {m.modelName} (⚡{m.speedScore})
                      </option>
                    ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Planner Class</label>
                  <select
                    value={activeSession.plannerClass}
                    onChange={(e) => handleUpdateSession({ plannerClass: e.target.value as ModelClassId })}
                    className="w-full px-2.5 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  >
                    {(['fast-small', 'balanced', 'reasoning-large', 'code', 'tool-use'] as ModelClassId[]).map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Execution Class</label>
                  <select
                    value={activeSession.executionClass}
                    onChange={(e) => handleUpdateSession({ executionClass: e.target.value as ModelClassId })}
                    className="w-full px-2.5 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  >
                    {(['fast-small', 'balanced', 'reasoning-large', 'code', 'tool-use'] as ModelClassId[]).map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Orchestrator Mode</label>
                <select
                  aria-label="Orchestrator Mode"
                  value={activeSession.orchestratorMode ?? 'auto'}
                  onChange={(e) => handleUpdateSession({ orchestratorMode: e.target.value as OrchestratorMode })}
                  className="w-full px-2.5 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                >
                  <option value="auto">auto (fast-path simple, orchestrate complex)</option>
                  <option value="always">always (reliable lead + sub-agents)</option>
                  <option value="off">off (single-model direct execution)</option>
                </select>
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Routing Strategy</label>
                <select
                  value={activeSession.strategy}
                  onChange={(e) => handleUpdateSession({ strategy: e.target.value as RoutingStrategy })}
                  className="w-full px-2.5 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                >
                  {(['fastest', 'cheapest', 'most-capable', 'round-robin', 'weighted', 'manual-priority'] as RoutingStrategy[]).map(
                    (s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ),
                  )}
                </select>
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">System Instructions</label>
                <textarea
                  rows={6}
                  value={activeSession.systemPrompt}
                  onChange={(e) => setActiveSession({ ...activeSession, systemPrompt: e.target.value })}
                  onBlur={() => handleUpdateSession({ systemPrompt: activeSession.systemPrompt })}
                  className="w-full px-3 py-2 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-e4e4e7)]"
                />
              </div>
            </div>
          )}
          </div>
        </aside>
      )}

      <SubAgentModal
        open={subagentModalOpen}
        editing={editingSubagent}
        providers={providers}
        models={models}
        keys={keys}
        onRefreshCatalog={refreshCatalog}
        onClose={() => {
          setSubagentModalOpen(false);
          setEditingSubagent(null);
        }}
        onSave={handleSaveSubAgent}
      />

      {/* Custom JSON Tool Modal */}
      {toolModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleCreateCustomTool}
            className="w-full max-w-lg bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden"
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--ui-303036)]">
              <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Define Custom JSON Agent Tool</h3>
              <button
                type="button"
                onClick={() => setToolModalOpen(false)}
                aria-label="Close modal"
                className="text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3.5 text-xs max-h-[75vh] overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1">Function Name</label>
                  <input
                    required
                    value={newTool.name}
                    onChange={(e) => setNewTool((t) => ({ ...t, name: e.target.value }))}
                    placeholder="create_support_ticket"
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1">Execution Mode</label>
                  <select
                    value={newTool.mode}
                    onChange={(e) => setNewTool((t) => ({ ...t, mode: e.target.value as 'template' | 'webhook' }))}
                    className="w-full px-3 py-2 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  >
                    <option value="template">Template Response</option>
                    <option value="webhook">Public HTTP Webhook</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1">Description</label>
                <input
                  required
                  value={newTool.description}
                  onChange={(e) => setNewTool((t) => ({ ...t, description: e.target.value }))}
                  placeholder="Describe when the model should invoke this tool"
                  className="w-full px-3 py-2 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                />
              </div>
              {newTool.mode === 'webhook' ? (
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1">Webhook URL (Public HTTPS)</label>
                  <input
                    required
                    value={newTool.webhookUrl}
                    onChange={(e) => setNewTool((t) => ({ ...t, webhookUrl: e.target.value }))}
                    placeholder="https://hooks.example.com/action"
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1">Template Output (supports {'{{param}}'})</label>
                  <input
                    value={newTool.templateOutput}
                    onChange={(e) => setNewTool((t) => ({ ...t, templateOutput: e.target.value }))}
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
              )}
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1">Parameters JSON Schema</label>
                <textarea
                  rows={6}
                  value={newTool.parametersSchema}
                  onChange={(e) => setNewTool((t) => ({ ...t, parametersSchema: e.target.value }))}
                  className="w-full p-3 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-d4d4d8)]"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-[var(--ui-303036)] flex justify-end gap-2">
              <button type="button" onClick={() => setToolModalOpen(false)} className="px-3.5 py-2 text-xs text-[var(--ui-a1a1aa)]">
                Cancel
              </button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] rounded-md">
                Save Tool
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
