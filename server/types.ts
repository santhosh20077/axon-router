export type ProviderType =
  | 'groq'
  | 'nvidia-nim'
  | 'sandbase'
  | 'google-gemini'
  | 'custom';

export type KeyHealthStatus =
  | 'available'
  | 'degraded'
  | 'rate-limited'
  | 'circuit-open'
  | 'dead';

export type RoutingStrategy =
  | 'cheapest'
  | 'fastest'
  | 'most-capable'
  | 'round-robin'
  | 'weighted'
  | 'manual-priority';

export type ModelClassId =
  | 'fast-small'
  | 'balanced'
  | 'reasoning-large'
  | 'code'
  | 'tool-use';

export interface ModelCatalogEntry {
  id: string;
  providerId: string;
  modelName: string;
  displayName: string;
  inputCostPer1M: number;
  outputCostPer1M: number;
  contextWindow: number;
  speedScore: number; // 1-100 (higher is faster)
  capabilityScore: number; // 1-100 (higher is more capable)
  supportsTools: boolean;
  supportsStreaming: boolean;
  classes: ModelClassId[];
  enabled: boolean;
}

export interface ProviderRecord {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  customHeaders: Record<string, string>;
  enabled: boolean;
  priority: number;
  isBuiltIn: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKeyRecord {
  id: string;
  providerId: string;
  label: string;
  maskedKey: string;
  useEnvSecret: boolean;
  envVarName: string | null;
  weight: number;
  rpmLimit: number;
  tpmLimit: number;
  enabled: boolean;
  status: KeyHealthStatus;
  consecutiveFailures: number;
  circuitOpenUntil: string | null;
  lastError: string | null;
  lastCheckedAt: string | null;
  avgLatencyMs: number;
  totalRequests: number;
  totalErrors: number;
  totalTokens: number;
  totalCostUsd: number;
  createdAt: string;
}

export interface ApiKeyWithSecret extends ApiKeyRecord {
  decryptedKey: string;
}

export interface RoutingConfig {
  globalStrategy: RoutingStrategy;
  rateLimitGuardPercent: number; // e.g. 85 => route away above 85% RPM/TPM
  maxRetries: number;
  baseBackoffMs: number;
  requestTimeoutMs: number;
  circuitFailureThreshold: number;
  circuitCooldownSec: number;
  cacheEnabled: boolean;
  cacheTtlSec: number;
  enforceGatewayAuth: boolean;
  fallbackChains: Record<ModelClassId, string[]>; // ordered providerIds
}

export interface NormalizedToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface NormalizedToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface NormalizedMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: NormalizedToolCall[];
}

export interface NormalizedChatRequest {
  model: string;
  /** Internal per-attempt timeout override, in milliseconds. */
  timeoutMs?: number;
  messages: NormalizedMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream?: boolean;
  tools?: NormalizedToolDefinition[];
  tool_choice?: 'auto' | 'none' | { type: 'function'; function: { name: string } };
  // OmniRoute optional overrides
  strategy?: RoutingStrategy;
  cache?: boolean;
  fallback_chain?: string[];
  preferred_provider?: string;
  simulate_failure_providers?: string[];
}

export interface NormalizedUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface RouteAttemptLog {
  providerId: string;
  providerName: string;
  keyId: string;
  keyLabel: string;
  modelName: string;
  status: 'success' | 'failed' | 'skipped-rate-limit' | 'skipped-circuit';
  httpStatus?: number;
  latencyMs: number;
  error?: string;
}

export interface NormalizedChatResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content: string | null;
      tool_calls?: NormalizedToolCall[];
    };
    finish_reason: 'stop' | 'length' | 'tool_calls' | 'error';
  }>;
  usage: NormalizedUsage;
  omniroute: {
    providerId: string;
    providerName: string;
    keyId: string;
    keyLabel: string;
    resolvedModel: string;
    strategyUsed: RoutingStrategy;
    latencyMs: number;
    costUsd: number;
    cacheHit: boolean;
    attempts: RouteAttemptLog[];
  };
}

export interface NormalizedStreamChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: 'assistant';
      content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: 'function';
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: 'stop' | 'length' | 'tool_calls' | null;
  }>;
  usage?: NormalizedUsage;
}

export interface RequestLogRecord {
  id: string;
  timestamp: string;
  requestedModel: string;
  resolvedModel: string;
  providerId: string;
  providerName: string;
  keyId: string;
  keyLabel: string;
  strategy: RoutingStrategy;
  status: 'success' | 'error';
  httpStatus: number;
  errorCategory: string | null;
  errorMessage: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  latencyMs: number;
  streamed: boolean;
  cacheHit: boolean;
  attemptCount: number;
  attempts: RouteAttemptLog[];
}

export interface GatewayAuthKeyRecord {
  id: string;
  label: string;
  prefix: string;
  enabled: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CustomToolRecord {
  id: string;
  name: string;
  description: string;
  parametersSchema: Record<string, unknown>;
  mode: 'webhook' | 'template';
  webhookUrl: string | null;
  webhookMethod: string;
  webhookHeaders: Record<string, string>;
  templateOutput: string | null;
  enabled: boolean;
  createdAt: string;
}

export type OrchestratorMode = 'off' | 'auto' | 'always';

export interface SubAgentConfig {
  id: string;
  name: string;
  role: string;
  modelName: string | null;
  modelClass: ModelClassId;
  instructions: string;
  createdAt: string;
}

export interface AgentStepTrace {
  stepNumber: number;
  stage: 'plan' | 'tool-decision' | 'tool-exec' | 'subagent' | 'synthesize';
  modelClass: string;
  providerName?: string;
  keyLabel?: string;
  resolvedModel?: string;
  latencyMs: number;
  tokens?: number;
  costUsd?: number;
  cacheHit?: boolean;
  failoverCount?: number;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: string;
  toolFallbackMode?: boolean;
  subagentRole?: string;
  subagentTask?: string;
  subagentStatus?: 'queued' | 'running' | 'success' | 'failed';
  summary: string;
}

export interface AgentMessageRecord {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  traces: AgentStepTrace[];
  createdAt: string;
}

export interface AgentSessionRecord {
  id: string;
  title: string;
  systemPrompt: string;
  plannerClass: ModelClassId;
  executionClass: ModelClassId;
  preferredModel?: string | null;
  orchestratorMode?: OrchestratorMode;
  selectedSubagentIds?: string[];
  strategy: RoutingStrategy;
  enabledTools: string[];
  createdAt: string;
  updatedAt: string;
}
