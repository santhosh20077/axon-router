import type {
  AgentMessageRecord,
  AgentSessionRecord,
  AgentStepTrace,
  AnalyticsSummary,
  ApiKeyRecord,
  BuiltInToolInfo,
  CustomToolRecord,
  GatewayAuthKeyRecord,
  ModelCatalogEntry,
  ModelClassId,
  OrchestratorMode,
  ProviderRecord,
  ProviderType,
  RequestLogRecord,
  RoutingConfig,
  RoutingStrategy,
  RustWorkspacePayload,
  SubAgentConfig,
} from './types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const { headers: initHeaders, ...restInit } = init || {};
  const res = await fetch(url, {
    ...restInit,
    headers: { 'Content-Type': 'application/json', ...(initHeaders || {}) },
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error('The gateway returned an invalid response. Check that the OmniRoute server is running.');
  }
  if (!res.ok) {
    const errObj = data as { error?: string | { message?: string } };
    const msg =
      typeof errObj?.error === 'string'
        ? errObj.error
        : errObj?.error?.message || `HTTP ${res.status} request failed`;
    throw new Error(msg);
  }
  return data as T;
}

export const api = {
  getAnalytics: () => requestJson<AnalyticsSummary>('/api/analytics'),
  getLogs: (limit = 100) => requestJson<{ logs: RequestLogRecord[] }>(`/api/logs?limit=${limit}`),
  clearLogs: () => requestJson<{ ok: boolean }>('/api/logs', { method: 'DELETE' }),
  clearCache: () => requestJson<{ ok: boolean; cleared: number }>('/api/cache/clear', { method: 'POST' }),

  getProvidersBundle: () =>
    requestJson<{ providers: ProviderRecord[]; models: ModelCatalogEntry[]; keys: ApiKeyRecord[] }>('/api/providers'),
  createProvider: (body: {
    name: string;
    type: ProviderType;
    baseUrl: string;
    priority?: number;
    defaultModelName?: string;
  }) => requestJson<{ provider: ProviderRecord }>('/api/providers', { method: 'POST', body: JSON.stringify(body) }),
  updateProvider: (id: string, body: Partial<ProviderRecord>) =>
    requestJson<{ provider: ProviderRecord }>(`/api/providers/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteProvider: (id: string) => requestJson<{ ok: boolean }>(`/api/providers/${id}`, { method: 'DELETE' }),
  syncProviderModels: (id: string) =>
    requestJson<{
      ok: boolean;
      summary: { providerId: string; totalDiscovered: number; added: number; reenabled: number; disabled: number };
    }>(`/api/providers/${id}/sync-models`, { method: 'POST' }),

  createModel: (body: Partial<ModelCatalogEntry> & { providerId: string; modelName: string }) =>
    requestJson<{ model: ModelCatalogEntry }>('/api/models', { method: 'POST', body: JSON.stringify(body) }),
  updateModel: (id: string, body: Partial<ModelCatalogEntry>) =>
    requestJson<{ model: ModelCatalogEntry }>(`/api/models/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteModel: (id: string) => requestJson<{ ok: boolean }>(`/api/models/${id}`, { method: 'DELETE' }),

  createKey: (body: {
    providerId: string;
    label: string;
    rawKey: string;
    weight: number;
    rpmLimit: number;
    tpmLimit: number;
  }) =>
    requestJson<{
      key: ApiKeyRecord;
      syncSummary?: { providerId: string; totalDiscovered: number; added: number; reenabled: number; disabled: number } | null;
    }>('/api/keys', { method: 'POST', body: JSON.stringify(body) }),
  updateKey: (
    id: string,
    body: Partial<{ label: string; rawKey: string; weight: number; rpmLimit: number; tpmLimit: number; enabled: boolean }>,
  ) => requestJson<{ key: ApiKeyRecord }>(`/api/keys/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteKey: (id: string) => requestJson<{ ok: boolean }>(`/api/keys/${id}`, { method: 'DELETE' }),
  probeKey: (id: string) =>
    requestJson<{
      result: { keyId: string; label: string; providerName: string; status: string; latencyMs: number; message: string };
    }>(`/api/keys/${id}/probe`, { method: 'POST' }),
  resetCircuit: (id: string) => requestJson<{ ok: boolean }>(`/api/keys/${id}/reset-circuit`, { method: 'POST' }),
  probeAll: () =>
    requestJson<{ results: Array<{ keyId: string; label: string; status: string; latencyMs: number; message: string }> }>(
      '/api/probe-all',
      { method: 'POST' },
    ),

  getRouting: () => requestJson<{ config: RoutingConfig }>('/api/routing'),
  saveRouting: (config: Partial<RoutingConfig>) =>
    requestJson<{ config: RoutingConfig }>('/api/routing', { method: 'PUT', body: JSON.stringify(config) }),
  exportConfig: async (format: 'json' | 'yaml') => {
    const res = await fetch(`/api/config/export?format=${format}`);
    if (!res.ok) throw new Error('Failed to export config');
    return res.text();
  },
  importConfig: (format: 'json' | 'yaml', content: string) =>
    requestJson<{ ok: boolean; config: RoutingConfig }>('/api/config/import', {
      method: 'POST',
      body: JSON.stringify({ format, content }),
    }),

  getGatewayKeys: () =>
    requestJson<{ enforceGatewayAuth: boolean; keys: GatewayAuthKeyRecord[] }>('/api/gateway-keys'),
  createGatewayKey: (label: string) =>
    requestJson<{ record: GatewayAuthKeyRecord; rawToken: string }>('/api/gateway-keys', {
      method: 'POST',
      body: JSON.stringify({ label }),
    }),
  revokeGatewayKey: (id: string) => requestJson<{ ok: boolean }>(`/api/gateway-keys/${id}`, { method: 'DELETE' }),

  getAgentTools: () => requestJson<{ builtIn: BuiltInToolInfo[]; custom: CustomToolRecord[] }>('/api/agent/tools'),
  createCustomTool: (body: {
    name: string;
    description: string;
    parametersSchema: string;
    mode: 'webhook' | 'template';
    webhookUrl?: string;
    webhookMethod?: string;
    templateOutput?: string;
  }) => requestJson<{ tool: CustomToolRecord }>('/api/agent/tools', { method: 'POST', body: JSON.stringify(body) }),
  deleteCustomTool: (id: string) => requestJson<{ ok: boolean }>(`/api/agent/tools/${id}`, { method: 'DELETE' }),

  getAgentSessions: () => requestJson<{ sessions: AgentSessionRecord[] }>('/api/agent/sessions'),
  getSubAgents: () => requestJson<{ subagents: SubAgentConfig[] }>('/api/agent/subagents'),
  createSubAgent: (body: {
    name: string;
    role: string;
    modelName?: string | null;
    modelClass?: ModelClassId;
    instructions?: string;
  }) =>
    requestJson<{ subagent: SubAgentConfig }>('/api/agent/subagents', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateSubAgent: (id: string, body: Partial<SubAgentConfig>) =>
    requestJson<{ subagent: SubAgentConfig }>(`/api/agent/subagents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteSubAgent: (id: string) => requestJson<{ ok: boolean }>(`/api/agent/subagents/${id}`, { method: 'DELETE' }),
  createAgentSession: (body?: Partial<AgentSessionRecord>) =>
    requestJson<{ session: AgentSessionRecord }>('/api/agent/sessions', {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),
  updateAgentSession: (id: string, body: Partial<AgentSessionRecord>) =>
    requestJson<{ session: AgentSessionRecord }>(`/api/agent/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteAgentSession: (id: string) => requestJson<{ ok: boolean }>(`/api/agent/sessions/${id}`, { method: 'DELETE' }),
  getSessionMessages: (id: string) =>
    requestJson<{ session: AgentSessionRecord; messages: AgentMessageRecord[] }>(`/api/agent/sessions/${id}/messages`),
  clearSessionMessages: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/agent/sessions/${id}/messages`, { method: 'DELETE' }),
  runAgentTurn: (body: {
    sessionId: string;
    message: string;
    plannerClass?: ModelClassId;
    executionClass?: ModelClassId;
    preferredModel?: string | null;
    strategy?: RoutingStrategy;
    orchestratorMode?: OrchestratorMode;
    selectedSubagentIds?: string[];
    enabledTools?: string[];
  }) =>
    requestJson<{ sessionId: string; message: AgentMessageRecord }>('/api/agent/run', {
      method: 'POST',
      headers: { 'x-omniroute-playground': 'true' },
      body: JSON.stringify(body),
    }),
  runAgentTurnStream: async (
    body: {
      sessionId: string;
      message: string;
      plannerClass?: ModelClassId;
      executionClass?: ModelClassId;
      preferredModel?: string | null;
      strategy?: RoutingStrategy;
      orchestratorMode?: OrchestratorMode;
      selectedSubagentIds?: string[];
      enabledTools?: string[];
    },
    onDelta: (delta: string) => void,
    onTrace?: (trace: AgentStepTrace) => void,
    options?: { signal?: AbortSignal; regenerateMessageId?: string },
  ): Promise<{ sessionId: string; message: AgentMessageRecord }> => {
    const res = await fetch('/api/agent/stream', {
      signal: options?.signal,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-omniroute-playground': 'true',
      },
      body: JSON.stringify({ ...body, regenerateMessageId: options?.regenerateMessageId }),
    });
    if (!res.ok || !res.body) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData.error || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let currentEvent = 'message';
    let finalResult: { sessionId: string; message: AgentMessageRecord } | null = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trimEnd();
        if (!line) {
          currentEvent = 'message';
          continue;
        }
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
          continue;
        }
        if (line.startsWith('data:')) {
          const data = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
          if (currentEvent === 'delta' && typeof data.delta === 'string') {
            onDelta(data.delta);
          } else if (currentEvent === 'trace' && onTrace) {
            onTrace(data as unknown as AgentStepTrace);
          } else if (currentEvent === 'done') {
            finalResult = data as { sessionId: string; message: AgentMessageRecord };
          } else if (currentEvent === 'error') {
            throw new Error(String(data.error || 'Stream error'));
          }
        }
      }
    }
    if (!finalResult) {
      throw new Error('Agent stream ended before completion');
    }
    return finalResult;
  },

  getRustWorkspace: () => requestJson<RustWorkspacePayload>('/api/rust-workspace'),
};
