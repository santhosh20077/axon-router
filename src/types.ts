export type ProviderType = 'groq' | 'nvidia-nim' | 'sandbase' | 'google-gemini' | 'custom';
export type KeyHealthStatus = 'available' | 'degraded' | 'rate-limited' | 'circuit-open' | 'dead';
export type RoutingStrategy =
  | 'cheapest'
  | 'fastest'
  | 'most-capable'
  | 'round-robin'
  | 'weighted'
  | 'manual-priority';
export type ModelClassId = 'fast-small' | 'balanced' | 'reasoning-large' | 'code' | 'tool-use';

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

export interface ModelCatalogEntry {
  id: string;
  providerId: string;
  modelName: string;
  displayName: string;
  inputCostPer1M: number;
  outputCostPer1M: number;
  contextWindow: number;
  speedScore: number;
  capabilityScore: number;
  supportsTools: boolean;
  supportsStreaming: boolean;
  classes: ModelClassId[];
  enabled: boolean;
}

export interface KeyWindowUsage {
  rpmUsed: number;
  tpmUsed: number;
  rpmPct: number;
  tpmPct: number;
  utilizationPct: number;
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
  windowUsage?: KeyWindowUsage;
}

export interface RoutingConfig {
  globalStrategy: RoutingStrategy;
  rateLimitGuardPercent: number;
  maxRetries: number;
  baseBackoffMs: number;
  requestTimeoutMs: number;
  circuitFailureThreshold: number;
  circuitCooldownSec: number;
  cacheEnabled: boolean;
  cacheTtlSec: number;
  enforceGatewayAuth: boolean;
  fallbackChains: Record<ModelClassId, string[]>;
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

export interface AnalyticsSummary {
  overview: {
    totalRequests: number;
    successRate: number;
    cacheHitRate: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    totalTokens: number;
    totalCostUsd: number;
    activeKeys: number;
    totalKeys: number;
    cacheStats: { entries: number; totalHits: number };
  };
  providerBreakdown: Array<{
    providerId: string;
    providerName: string;
    requests: number;
    errors: number;
    tokens: number;
    costUsd: number;
    avgLatencyMs: number;
  }>;
  errorBreakdown: Array<{ category: string; count: number }>;
  keyPerformance: Array<
    ApiKeyRecord & {
      providerName: string;
      successRate: number;
      windowUsage: KeyWindowUsage;
    }
  >;
  latencySeries: Array<{
    index: number;
    time: string;
    latencyMs: number;
    tokens: number;
    provider: string;
    status: string;
  }>;
}

export interface GatewayAuthKeyRecord {
  id: string;
  label: string;
  prefix: string;
  enabled: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface BuiltInToolInfo {
  name: string;
  title: string;
  description: string;
  parameters: Record<string, unknown>;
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

export interface RustWorkspaceFile {
  relativePath: string;
  language: string;
  sizeBytes: number;
  content: string;
}

export interface RustWorkspacePayload {
  crateName: string;
  rustEdition: string;
  stack: string[];
  files: RustWorkspaceFile[];
}
