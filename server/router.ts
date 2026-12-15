import crypto from 'node:crypto';
import {
  discoverProviderModels,
  invokeProviderCompletion,
  invokeProviderStream,
  probeProviderKey,
  ProviderCallError,
} from './adapters.ts';
import { hashPromptCacheKey } from './crypto.ts';
import { db, type OmniRouteDB } from './db.ts';
import type {
  ApiKeyRecord,
  ApiKeyWithSecret,
  KeyHealthStatus,
  ModelCatalogEntry,
  ModelClassId,
  NormalizedChatRequest,
  NormalizedChatResponse,
  NormalizedStreamChunk,
  NormalizedUsage,
  ProviderRecord,
  RouteAttemptLog,
  RoutingConfig,
  RoutingStrategy,
} from './types.ts';

interface RollingEvent {
  ts: number;
  tokens: number;
}

interface CandidateRoute {
  provider: ProviderRecord;
  model: ModelCatalogEntry;
  key: ApiKeyWithSecret;
  estimatedCostPer1k: number;
}

const VALID_CLASSES: ModelClassId[] = ['fast-small', 'balanced', 'reasoning-large', 'code', 'tool-use'];

export class OmniRouteEngine {
  private readonly store: OmniRouteDB;
  private readonly rollingUsage = new Map<string, RollingEvent[]>();
  private readonly roundRobinCursor = new Map<string, number>();
  private readonly modelLatencyEma = new Map<string, number>();
  private readonly unavailableModels = new Set<string>();

  constructor(store: OmniRouteDB = db) {
    this.store = store;
    // Seed per-model EMA latency from recent successful logs so fastest routing learns over restarts
    const recent = this.store.listRequestLogs(200);
    for (let i = recent.length - 1; i >= 0; i--) {
      const log = recent[i];
      if (log.status === 'success' && !log.cacheHit && log.latencyMs > 0) {
        this.recordModelLatency(log.providerId, log.resolvedModel, log.latencyMs);
      }
    }
  }

  private recordModelLatency(providerId: string, modelName: string, latencyMs: number) {
    if (!Number.isFinite(latencyMs) || latencyMs <= 0) return;
    const key = `${providerId}:${modelName}`;
    const prev = this.modelLatencyEma.get(key);
    this.modelLatencyEma.set(key, prev ? Math.round(prev * 0.65 + latencyMs * 0.35) : latencyMs);
  }

  private pruneWindow(keyId: string): RollingEvent[] {
    const cutoff = Date.now() - 60_000;
    const events = (this.rollingUsage.get(keyId) || []).filter((e) => e.ts >= cutoff);
    this.rollingUsage.set(keyId, events);
    return events;
  }

  public getKeyWindowUsage(key: ApiKeyRecord): {
    rpmUsed: number;
    tpmUsed: number;
    rpmPct: number;
    tpmPct: number;
    utilizationPct: number;
  } {
    const events = this.pruneWindow(key.id);
    const rpmUsed = events.length;
    const tpmUsed = events.reduce((acc, e) => acc + e.tokens, 0);
    const rpmPct = key.rpmLimit > 0 ? Math.round((rpmUsed / key.rpmLimit) * 100) : 0;
    const tpmPct = key.tpmLimit > 0 ? Math.round((tpmUsed / key.tpmLimit) * 100) : 0;
    return {
      rpmUsed,
      tpmUsed,
      rpmPct,
      tpmPct,
      utilizationPct: Math.max(rpmPct, tpmPct),
    };
  }

  private recordRollingUsage(keyId: string, tokens: number) {
    const events = this.pruneWindow(keyId);
    events.push({ ts: Date.now(), tokens });
    this.rollingUsage.set(keyId, events);
  }

  private estimateCostUsd(model: ModelCatalogEntry, usage: NormalizedUsage): number {
    const inCost = (usage.prompt_tokens / 1_000_000) * model.inputCostPer1M;
    const outCost = (usage.completion_tokens / 1_000_000) * model.outputCostPer1M;
    return Number((inCost + outCost).toFixed(6));
  }

  private parseRequestedClass(modelString: string): ModelClassId | null {
    const cleaned = modelString.trim().toLowerCase().replace(/^class:/, '');
    if (cleaned === 'auto' || cleaned === 'default') return 'balanced';
    if ((VALID_CLASSES as string[]).includes(cleaned)) {
      return cleaned as ModelClassId;
    }
    return null;
  }

  private isCircuitBlocking(key: ApiKeyRecord): { blocked: boolean; halfOpen: boolean } {
    if (key.status !== 'circuit-open') return { blocked: false, halfOpen: false };
    if (!key.circuitOpenUntil) return { blocked: false, halfOpen: true };
    const until = Date.parse(key.circuitOpenUntil);
    if (Number.isNaN(until) || Date.now() >= until) {
      return { blocked: false, halfOpen: true };
    }
    return { blocked: true, halfOpen: false };
  }

  private selectKeysForProvider(
    providerId: string,
    keys: ApiKeyWithSecret[],
    strategy: RoutingStrategy,
  ): ApiKeyWithSecret[] {
    if (keys.length <= 1) return keys;
    const healthyKeys = keys.filter((k) => k.status !== 'dead');
    const deadKeys = keys.filter((k) => k.status === 'dead');
    const pool = healthyKeys.length > 0 ? healthyKeys : keys;

    if (strategy === 'weighted') {
      // Weighted shuffle prioritizing higher-weight keys while spreading load
      const expanded: ApiKeyWithSecret[] = [];
      for (const k of pool) {
        for (let i = 0; i < Math.min(10, Math.max(1, k.weight)); i++) {
          expanded.push(k);
        }
      }
      const cursor = (this.roundRobinCursor.get(providerId) ?? 0) % expanded.length;
      this.roundRobinCursor.set(providerId, cursor + 1);
      const primary = expanded[cursor];
      return [
        primary,
        ...pool.filter((k) => k.id !== primary.id),
        ...(healthyKeys.length > 0 ? deadKeys : []),
      ];
    }
    if (strategy === 'round-robin') {
      const cursor = (this.roundRobinCursor.get(providerId) ?? 0) % pool.length;
      this.roundRobinCursor.set(providerId, cursor + 1);
      return [
        ...pool.slice(cursor),
        ...pool.slice(0, cursor),
        ...(healthyKeys.length > 0 ? deadKeys : []),
      ];
    }
    // Default: sort by healthiest + lowest latency + highest weight
    return [...keys].sort((a, b) => {
      const healthRank = (s: KeyHealthStatus) =>
        s === 'available' ? 0 : s === 'degraded' ? 1 : s === 'rate-limited' ? 2 : 3;
      const diff = healthRank(a.status) - healthRank(b.status);
      if (diff !== 0) return diff;
      const latA = a.avgLatencyMs || 250;
      const latB = b.avgLatencyMs || 250;
      return latA - latB || b.weight - a.weight;
    });
  }

  private buildCandidateList(
    request: NormalizedChatRequest,
    config: RoutingConfig,
  ): {
    strategy: RoutingStrategy;
    resolvedClass: ModelClassId | null;
    candidates: CandidateRoute[];
    skippedAttempts: RouteAttemptLog[];
  } {
    const strategy = request.strategy || config.globalStrategy;
    const providers = this.store.listProviders().filter((p) => p.enabled);
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const allModels = this.store.listModels().filter((m) => m.enabled && providerMap.has(m.providerId));
    const allKeys = this.store
      .listApiKeys()
      .filter((k) => k.enabled && providerMap.has(k.providerId))
      .map((k) => this.store.getApiKeyWithSecret(k.id))
      .filter((k): k is ApiKeyWithSecret => Boolean(k && k.decryptedKey.trim().length > 0));

    const requestedClass = this.parseRequestedClass(request.model);
    let matchedModels: ModelCatalogEntry[] = [];

    if (requestedClass) {
      matchedModels = allModels.filter((m) => m.classes.includes(requestedClass));
    } else {
      // Exact model name match or id match
      matchedModels = allModels.filter(
        (m) =>
          m.modelName.toLowerCase() === request.model.toLowerCase() ||
          m.id.toLowerCase() === request.model.toLowerCase(),
      );
      if (matchedModels.length === 0) {
        // Fallback to balanced class models if caller sent an external model string (e.g., "gpt-4o-mini")
        matchedModels = allModels.filter((m) => m.classes.includes('balanced'));
      }
    }

    if (matchedModels.length === 0) {
      matchedModels = allModels;
    }

    if (request.preferred_provider) {
      const pref = matchedModels.filter((m) => m.providerId === request.preferred_provider);
      if (pref.length > 0) {
        const rest = matchedModels.filter((m) => m.providerId !== request.preferred_provider);
        matchedModels = [...pref, ...rest];
      }
    }

    const fallbackOrder =
      request.fallback_chain ||
      (requestedClass ? config.fallbackChains[requestedClass] : config.fallbackChains.balanced) ||
      [];
    const needsTools = Boolean(request.tools && request.tools.length > 0 && request.tool_choice !== 'none');

    // Score & order models according to preferred_provider, tool support, availability, and strategy
    const orderedModels = [...matchedModels].sort((a, b) => {
      const unavailA = this.unavailableModels.has(`${a.providerId}:${a.modelName}`) ? 1 : 0;
      const unavailB = this.unavailableModels.has(`${b.providerId}:${b.modelName}`) ? 1 : 0;
      if (unavailA !== unavailB) return unavailA - unavailB;

      if (request.preferred_provider) {
        const prefA = a.providerId === request.preferred_provider ? 0 : 1;
        const prefB = b.providerId === request.preferred_provider ? 0 : 1;
        if (prefA !== prefB) return prefA - prefB;
      }

      if (needsTools && a.supportsTools !== b.supportsTools) {
        return a.supportsTools ? -1 : 1;
      }

      const provA = providerMap.get(a.providerId)!;
      const provB = providerMap.get(b.providerId)!;

      if (strategy === 'cheapest') {
        const costA = a.inputCostPer1M + a.outputCostPer1M;
        const costB = b.inputCostPer1M + b.outputCostPer1M;
        return costA - costB || b.speedScore - a.speedScore;
      }
      if (strategy === 'fastest') {
        const modelLatency = (m: ModelCatalogEntry) => {
          const observed = this.modelLatencyEma.get(`${m.providerId}:${m.modelName}`);
          if (typeof observed === 'number' && observed > 0) {
            return observed;
          }
          const pKeys = allKeys.filter((k) => k.providerId === m.providerId && k.status !== 'dead');
          const nonZero = pKeys.map((k) => k.avgLatencyMs).filter((l) => l > 0);
          const provLat = nonZero.length > 0 ? Math.min(...nonZero) : 250;
          return provLat + (100 - m.speedScore) * 20;
        };
        const latA = modelLatency(a);
        const latB = modelLatency(b);
        return latA - latB || b.speedScore - a.speedScore;
      }
      if (strategy === 'most-capable') {
        return b.capabilityScore - a.capabilityScore || b.contextWindow - a.contextWindow;
      }
      if (strategy === 'manual-priority') {
        const idxA = fallbackOrder.indexOf(a.providerId);
        const idxB = fallbackOrder.indexOf(b.providerId);
        const rankA = idxA === -1 ? 999 + provA.priority : idxA;
        const rankB = idxB === -1 ? 999 + provB.priority : idxB;
        return rankA - rankB;
      }
      // round-robin / weighted: honor fallback order first, rotate keys
      const idxA = fallbackOrder.indexOf(a.providerId);
      const idxB = fallbackOrder.indexOf(b.providerId);
      const rankA = idxA === -1 ? 999 + provA.priority : idxA;
      const rankB = idxB === -1 ? 999 + provB.priority : idxB;
      return rankA - rankB;
    });

    const eligible: CandidateRoute[] = [];
    const nearLimitFallback: CandidateRoute[] = [];
    const skippedAttempts: RouteAttemptLog[] = [];

    for (const model of orderedModels) {
      const provider = providerMap.get(model.providerId)!;
      const providerKeys = this.selectKeysForProvider(
        provider.id,
        allKeys.filter((k) => k.providerId === provider.id),
        strategy,
      );

      for (const key of providerKeys) {
        const circuit = this.isCircuitBlocking(key);
        if (circuit.blocked) {
          skippedAttempts.push({
            providerId: provider.id,
            providerName: provider.name,
            keyId: key.id,
            keyLabel: key.label,
            modelName: model.modelName,
            status: 'skipped-circuit',
            latencyMs: 0,
            error: `Circuit open until ${key.circuitOpenUntil}`,
          });
          continue;
        }

        const usage = this.getKeyWindowUsage(key);
        const candidate: CandidateRoute = {
          provider,
          model,
          key,
          estimatedCostPer1k: (model.inputCostPer1M + model.outputCostPer1M) / 2000,
        };

        if (usage.utilizationPct >= config.rateLimitGuardPercent) {
          skippedAttempts.push({
            providerId: provider.id,
            providerName: provider.name,
            keyId: key.id,
            keyLabel: key.label,
            modelName: model.modelName,
            status: 'skipped-rate-limit',
            latencyMs: 0,
            error: `Proactive rate guard (${usage.utilizationPct}% >= ${config.rateLimitGuardPercent}%)`,
          });
          nearLimitFallback.push(candidate);
        } else {
          eligible.push(candidate);
        }
      }
    }

    return {
      strategy,
      resolvedClass: requestedClass,
      candidates: eligible.length > 0 ? eligible : nearLimitFallback,
      skippedAttempts,
    };
  }

  private handleKeyFailure(
    key: ApiKeyRecord,
    err: ProviderCallError,
    latencyMs: number,
    config: RoutingConfig,
    priorFailuresInRequest = 0,
  ) {
    const nextFailures = key.consecutiveFailures + 1 + priorFailuresInRequest;
    let status: KeyHealthStatus = 'degraded';
    let circuitOpenUntil: string | null = key.circuitOpenUntil;

    if (err.category === 'auth') {
      status = 'dead';
    } else if (err.category === 'rate_limit') {
      status = 'rate-limited';
    }

    if (nextFailures >= config.circuitFailureThreshold) {
      status = 'circuit-open';
      circuitOpenUntil = new Date(Date.now() + config.circuitCooldownSec * 1000).toISOString();
    }

    this.store.recordKeyOutcome({
      keyId: key.id,
      success: false,
      latencyMs,
      tokens: 0,
      costUsd: 0,
      status,
      consecutiveFailures: nextFailures,
      circuitOpenUntil,
      lastError: err.message.slice(0, 300),
    });
  }

  private async sleep(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  public async routeCompletion(request: NormalizedChatRequest, signal?: AbortSignal): Promise<NormalizedChatResponse> {
    signal?.throwIfAborted();
    const config = this.store.getRoutingConfig();
    const strategy = request.strategy || config.globalStrategy;
    const allowCache = (request.cache ?? config.cacheEnabled) && !request.stream;
    const cacheKey = hashPromptCacheKey({
      model: request.model,
      messages: request.messages,
      temperature: request.temperature,
      max_tokens: request.max_tokens,
      top_p: request.top_p,
      tools: request.tools,
      tool_choice: request.tool_choice,
      strategy: request.strategy,
      preferred_provider: request.preferred_provider,
    });

    if (allowCache) {
      const cachedJson = this.store.getCachedResponse(cacheKey);
      if (cachedJson) {
        try {
          const parsed = JSON.parse(cachedJson) as NormalizedChatResponse;
          const cachedResp: NormalizedChatResponse = {
            ...parsed,
            id: `chatcmpl_${crypto.randomBytes(8).toString('hex')}`,
            created: Math.floor(Date.now() / 1000),
            omniroute: {
              ...parsed.omniroute,
              latencyMs: 2,
              costUsd: 0,
              cacheHit: true,
              attempts: [],
            },
          };
          this.store.insertRequestLog({
            id: `log_${crypto.randomBytes(6).toString('hex')}`,
            timestamp: new Date().toISOString(),
            requestedModel: request.model,
            resolvedModel: cachedResp.omniroute.resolvedModel,
            providerId: cachedResp.omniroute.providerId,
            providerName: cachedResp.omniroute.providerName,
            keyId: cachedResp.omniroute.keyId,
            keyLabel: cachedResp.omniroute.keyLabel,
            strategy,
            status: 'success',
            httpStatus: 200,
            errorCategory: null,
            errorMessage: null,
            promptTokens: cachedResp.usage.prompt_tokens,
            completionTokens: cachedResp.usage.completion_tokens,
            totalTokens: cachedResp.usage.total_tokens,
            costUsd: 0,
            latencyMs: 2,
            streamed: false,
            cacheHit: true,
            attemptCount: 1,
            attempts: [],
          });
          return cachedResp;
        } catch {
          // ignore malformed cache entry and proceed with live routing
        }
      }
    }

    const { candidates, skippedAttempts } = this.buildCandidateList(request, config);
    const attempts: RouteAttemptLog[] = [...skippedAttempts];

    if (candidates.length === 0) {
      const errMsg =
        'No active provider API keys are available for this request. Add or enable an API key in Providers & Keys.';
      this.store.insertRequestLog({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        timestamp: new Date().toISOString(),
        requestedModel: request.model,
        resolvedModel: request.model,
        providerId: 'none',
        providerName: 'Unrouted',
        keyId: 'none',
        keyLabel: 'None',
        strategy,
        status: 'error',
        httpStatus: 503,
        errorCategory: 'no_available_key',
        errorMessage: errMsg,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        latencyMs: 0,
        streamed: false,
        cacheHit: false,
        attemptCount: attempts.length,
        attempts,
      });
      throw new ProviderCallError(errMsg, 503, 'server', false);
    }

    const maxAttempts = Math.max(1, config.maxRetries + 1);
    let attemptsRun = 0;
    let lastError: ProviderCallError | null = null;
    const totalStart = Date.now();
    const authFailedKeyIds = new Set<string>();
    const failuresByKeyId = new Map<string, number>();

    for (let i = 0; i < candidates.length && attemptsRun < maxAttempts; i++) {
      signal?.throwIfAborted();
      const candidate = candidates[i];
      if (authFailedKeyIds.has(candidate.key.id)) {
        continue;
      }
      attemptsRun += 1;
      const attemptStart = Date.now();

      try {
        // Optional playground failover simulation
        if (request.simulate_failure_providers?.includes(candidate.provider.id)) {
          throw new ProviderCallError(
            `Simulated 429 rate-limit fault on ${candidate.provider.name}`,
            429,
            'rate_limit',
            true,
          );
        }

        const result = await invokeProviderCompletion({
          provider: candidate.provider,
          apiKey: candidate.key.decryptedKey,
          modelName: candidate.model.modelName,
          request,
          timeoutMs: Math.max(config.requestTimeoutMs, Math.min(600_000, request.timeoutMs ?? 0)),
          signal,
        });

        const latencyMs = Date.now() - attemptStart;
        const costUsd = this.estimateCostUsd(candidate.model, result.usage);

        this.recordModelLatency(candidate.provider.id, candidate.model.modelName, latencyMs);
        this.recordRollingUsage(candidate.key.id, result.usage.total_tokens);
        this.store.recordKeyOutcome({
          keyId: candidate.key.id,
          success: true,
          latencyMs,
          tokens: result.usage.total_tokens,
          costUsd,
          status: 'available',
          consecutiveFailures: 0,
          circuitOpenUntil: null,
          lastError: null,
        });

        attempts.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          keyId: candidate.key.id,
          keyLabel: candidate.key.label,
          modelName: candidate.model.modelName,
          status: 'success',
          httpStatus: 200,
          latencyMs,
        });

        const response: NormalizedChatResponse = {
          id: `chatcmpl_${crypto.randomBytes(8).toString('hex')}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: candidate.model.modelName,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: result.content,
                ...(result.toolCalls ? { tool_calls: result.toolCalls } : {}),
              },
              finish_reason: result.finishReason,
            },
          ],
          usage: result.usage,
          omniroute: {
            providerId: candidate.provider.id,
            providerName: candidate.provider.name,
            keyId: candidate.key.id,
            keyLabel: candidate.key.label,
            resolvedModel: candidate.model.modelName,
            strategyUsed: strategy,
            latencyMs: Date.now() - totalStart,
            costUsd,
            cacheHit: false,
            attempts,
          },
        };

        if (allowCache && !result.toolCalls) {
          this.store.setCachedResponse(cacheKey, JSON.stringify(response), config.cacheTtlSec);
        }

        this.store.insertRequestLog({
          id: `log_${crypto.randomBytes(6).toString('hex')}`,
          timestamp: new Date().toISOString(),
          requestedModel: request.model,
          resolvedModel: candidate.model.modelName,
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          keyId: candidate.key.id,
          keyLabel: candidate.key.label,
          strategy,
          status: 'success',
          httpStatus: 200,
          errorCategory: null,
          errorMessage: null,
          promptTokens: result.usage.prompt_tokens,
          completionTokens: result.usage.completion_tokens,
          totalTokens: result.usage.total_tokens,
          costUsd,
          latencyMs: Date.now() - totalStart,
          streamed: false,
          cacheHit: false,
          attemptCount: attempts.length,
          attempts,
        });

        return response;
      } catch (err) {
        signal?.throwIfAborted();
        const pErr =
          err instanceof ProviderCallError
            ? err
            : new ProviderCallError(err instanceof Error ? err.message : String(err), 500, 'server', true);
        const latencyMs = Date.now() - attemptStart;
        lastError = pErr;

        const isModelMissing404 =
          pErr.httpStatus === 404 && /not found|does not exist|unknown model/i.test(pErr.message);
        if (isModelMissing404) {
          this.unavailableModels.add(`${candidate.provider.id}:${candidate.model.modelName}`);
        } else {
          const priorFails = failuresByKeyId.get(candidate.key.id) ?? 0;
          this.handleKeyFailure(candidate.key, pErr, latencyMs, config, priorFails);
          failuresByKeyId.set(candidate.key.id, priorFails + 1);
        }
        if (pErr.category === 'auth') {
          authFailedKeyIds.add(candidate.key.id);
        }
        attempts.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          keyId: candidate.key.id,
          keyLabel: candidate.key.label,
          modelName: candidate.model.modelName,
          status: 'failed',
          httpStatus: pErr.httpStatus,
          latencyMs,
          error: pErr.message,
        });

        if (attemptsRun < maxAttempts && i < candidates.length - 1 && pErr.category !== 'auth') {
          if (!isModelMissing404) {
            const backoff = Math.min(
              4000,
              config.baseBackoffMs * Math.pow(2, attemptsRun - 1) + Math.floor(Math.random() * 120),
            );
            await this.sleep(backoff);
            signal?.throwIfAborted();
          }
        }
      }
    }

    const finalErr = lastError || new ProviderCallError('All provider attempts failed', 502, 'server', false);
    const lastAttempt = attempts[attempts.length - 1];
    this.store.insertRequestLog({
      id: `log_${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      requestedModel: request.model,
      resolvedModel: lastAttempt?.modelName || request.model,
      providerId: lastAttempt?.providerId || 'none',
      providerName: lastAttempt?.providerName || 'Failed',
      keyId: lastAttempt?.keyId || 'none',
      keyLabel: lastAttempt?.keyLabel || 'None',
      strategy,
      status: 'error',
      httpStatus: finalErr.httpStatus,
      errorCategory: finalErr.category,
      errorMessage: finalErr.message,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      latencyMs: Date.now() - totalStart,
      streamed: false,
      cacheHit: false,
      attemptCount: attempts.length,
      attempts,
    });
    throw finalErr;
  }

  public async routeStream(
    request: NormalizedChatRequest,
    onChunk: (chunk: NormalizedStreamChunk) => void,
    onMeta?: (meta: {
      providerId: string;
      providerName: string;
      keyLabel: string;
      resolvedModel: string;
      attempts: RouteAttemptLog[];
    }) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const config = this.store.getRoutingConfig();
    const strategy = request.strategy || config.globalStrategy;
    const { candidates, skippedAttempts } = this.buildCandidateList(request, config);
    const attempts: RouteAttemptLog[] = [...skippedAttempts];

    if (candidates.length === 0) {
      const errMsg = 'No active provider keys available for streaming';
      this.store.insertRequestLog({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        timestamp: new Date().toISOString(),
        requestedModel: request.model,
        resolvedModel: request.model,
        providerId: 'none',
        providerName: 'Unrouted',
        keyId: 'none',
        keyLabel: 'None',
        strategy,
        status: 'error',
        httpStatus: 503,
        errorCategory: 'no_available_key',
        errorMessage: errMsg,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        latencyMs: 0,
        streamed: true,
        cacheHit: false,
        attemptCount: attempts.length,
        attempts,
      });
      throw new ProviderCallError(errMsg, 503, 'server', false);
    }

    const maxAttempts = Math.max(1, config.maxRetries + 1);
    let attemptsRun = 0;
    const completionId = `chatcmpl_${crypto.randomBytes(8).toString('hex')}`;
    const totalStart = Date.now();
    let lastError: ProviderCallError | null = null;
    const authFailedKeyIds = new Set<string>();
    const failuresByKeyId = new Map<string, number>();

    for (let i = 0; i < candidates.length && attemptsRun < maxAttempts; i++) {
      if (signal?.aborted) {
        return;
      }
      const candidate = candidates[i];
      if (authFailedKeyIds.has(candidate.key.id)) {
        continue;
      }
      attemptsRun += 1;
      const attemptStart = Date.now();
      let emittedAnyChunk = false;

      try {
        if (request.simulate_failure_providers?.includes(candidate.provider.id)) {
          throw new ProviderCallError(
            `Simulated 429 rate-limit fault on ${candidate.provider.name}`,
            429,
            'rate_limit',
            true,
          );
        }

        const gen = invokeProviderStream({
          provider: candidate.provider,
          apiKey: candidate.key.decryptedKey,
          modelName: candidate.model.modelName,
          request,
          timeoutMs: Math.max(config.requestTimeoutMs, Math.min(600_000, request.timeoutMs ?? 0)),
          completionId,
          signal,
        });

        let finalUsage: NormalizedUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
        const pendingChunks: NormalizedStreamChunk[] = [];
        while (true) {
          if (signal?.aborted) {
            await gen.return(finalUsage).catch(() => {});
            break;
          }
          const next = await gen.next();
          if (next.done) {
            finalUsage = next.value;
            break;
          }
          if (!emittedAnyChunk) {
            pendingChunks.push(next.value);
            const hasContent = next.value.choices.some((choice) =>
              Boolean(choice.delta.content) || Boolean(choice.delta.tool_calls?.length));
            if (!hasContent) continue;
            emittedAnyChunk = true;
            onMeta?.({
              providerId: candidate.provider.id,
              providerName: candidate.provider.name,
              keyLabel: candidate.key.label,
              resolvedModel: candidate.model.modelName,
              attempts: [
                ...attempts,
                {
                  providerId: candidate.provider.id,
                  providerName: candidate.provider.name,
                  keyId: candidate.key.id,
                  keyLabel: candidate.key.label,
                  modelName: candidate.model.modelName,
                  status: 'success',
                  httpStatus: 200,
                  latencyMs: Date.now() - attemptStart,
                },
              ],
            });
            for (const chunk of pendingChunks) onChunk(chunk);
            pendingChunks.length = 0;
            continue;
          }
          onChunk(next.value);
        }

        signal?.throwIfAborted();
        if (!emittedAnyChunk) throw new ProviderCallError(`${candidate.provider.name} returned an empty stream`, 502, 'server', true);

        const latencyMs = Date.now() - attemptStart;
        const costUsd = this.estimateCostUsd(candidate.model, finalUsage);
        this.recordModelLatency(candidate.provider.id, candidate.model.modelName, latencyMs);
        this.recordRollingUsage(candidate.key.id, finalUsage.total_tokens);
        this.store.recordKeyOutcome({
          keyId: candidate.key.id,
          success: true,
          latencyMs,
          tokens: finalUsage.total_tokens,
          costUsd,
          status: 'available',
          consecutiveFailures: 0,
          circuitOpenUntil: null,
          lastError: null,
        });

        attempts.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          keyId: candidate.key.id,
          keyLabel: candidate.key.label,
          modelName: candidate.model.modelName,
          status: 'success',
          httpStatus: 200,
          latencyMs,
        });

        this.store.insertRequestLog({
          id: `log_${crypto.randomBytes(6).toString('hex')}`,
          timestamp: new Date().toISOString(),
          requestedModel: request.model,
          resolvedModel: candidate.model.modelName,
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          keyId: candidate.key.id,
          keyLabel: candidate.key.label,
          strategy,
          status: 'success',
          httpStatus: 200,
          errorCategory: null,
          errorMessage: null,
          promptTokens: finalUsage.prompt_tokens,
          completionTokens: finalUsage.completion_tokens,
          totalTokens: finalUsage.total_tokens,
          costUsd,
          latencyMs: Date.now() - totalStart,
          streamed: true,
          cacheHit: false,
          attemptCount: attempts.length,
          attempts,
        });

        return;
      } catch (err) {
        if (signal?.aborted) {
          return;
        }
        const pErr =
          err instanceof ProviderCallError
            ? err
            : new ProviderCallError(err instanceof Error ? err.message : String(err), 500, 'server', true);
        const latencyMs = Date.now() - attemptStart;
        lastError = pErr;

        const isModelMissing404 =
          pErr.httpStatus === 404 && /not found|does not exist|unknown model/i.test(pErr.message);
        if (isModelMissing404) {
          this.unavailableModels.add(`${candidate.provider.id}:${candidate.model.modelName}`);
        } else {
          const priorFails = failuresByKeyId.get(candidate.key.id) ?? 0;
          this.handleKeyFailure(candidate.key, pErr, latencyMs, config, priorFails);
          failuresByKeyId.set(candidate.key.id, priorFails + 1);
        }
        if (pErr.category === 'auth') {
          authFailedKeyIds.add(candidate.key.id);
        }
        attempts.push({
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          keyId: candidate.key.id,
          keyLabel: candidate.key.label,
          modelName: candidate.model.modelName,
          status: 'failed',
          httpStatus: pErr.httpStatus,
          latencyMs,
          error: pErr.message,
        });

        // If chunks were already streamed to client, we cannot cleanly restart mid-stream
        if (emittedAnyChunk) {
          break;
        }
        if (attemptsRun < maxAttempts && i < candidates.length - 1 && pErr.category !== 'auth' && !isModelMissing404) {
          await this.sleep(Math.min(2500, config.baseBackoffMs * Math.pow(2, attemptsRun - 1)));
        }
      }
    }

    const finalErr = lastError || new ProviderCallError('All streaming candidates failed', 502, 'server', false);
    const lastAttempt = attempts[attempts.length - 1];
    this.store.insertRequestLog({
      id: `log_${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      requestedModel: request.model,
      resolvedModel: lastAttempt?.modelName || request.model,
      providerId: lastAttempt?.providerId || 'none',
      providerName: lastAttempt?.providerName || 'Failed',
      keyId: lastAttempt?.keyId || 'none',
      keyLabel: lastAttempt?.keyLabel || 'None',
      strategy,
      status: 'error',
      httpStatus: finalErr.httpStatus,
      errorCategory: finalErr.category,
      errorMessage: finalErr.message,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      latencyMs: Date.now() - totalStart,
      streamed: true,
      cacheHit: false,
      attemptCount: attempts.length,
      attempts,
    });
    throw finalErr;
  }

  public async runHealthProbe(keyId?: string) {
    const keys = keyId
      ? this.store.listApiKeys().filter((k) => k.id === keyId)
      : this.store.listApiKeys().filter((k) => k.enabled);
    const providers = new Map(this.store.listProviders().map((p) => [p.id, p]));
    const results: Array<{
      keyId: string;
      label: string;
      providerName: string;
      status: KeyHealthStatus;
      latencyMs: number;
      message: string;
    }> = [];

    for (const k of keys) {
      const provider = providers.get(k.providerId);
      const secretRecord = this.store.getApiKeyWithSecret(k.id);
      if (!provider || !secretRecord) continue;
      const probe = await probeProviderKey({ provider, apiKey: secretRecord.decryptedKey });
      this.store.updateKeyHealth(
        k.id,
        probe.status,
        probe.ok ? 0 : k.consecutiveFailures + 1,
        probe.ok ? null : k.circuitOpenUntil,
        probe.ok ? null : probe.message,
        probe.latencyMs,
      );
      results.push({
        keyId: k.id,
        label: k.label,
        providerName: provider.name,
        status: probe.status,
        latencyMs: probe.latencyMs,
        message: probe.message,
      });
    }
    return results;
  }

  public async syncProviderModels(providerId: string): Promise<{
    providerId: string;
    totalDiscovered: number;
    added: number;
    reenabled: number;
    disabled: number;
  }> {
    const provider = this.store.getProvider(providerId);
    if (!provider) {
      throw new ProviderCallError('Provider not found', 404, 'bad_request', false);
    }

    const activeKeys = this.store
      .listApiKeys(providerId)
      .filter((k) => k.enabled)
      .map((k) => this.store.getApiKeyWithSecret(k.id))
      .filter((k): k is ApiKeyWithSecret => Boolean(k && k.decryptedKey.trim().length > 0));

    if (activeKeys.length === 0) {
      throw new ProviderCallError(
        `No active API key configured for ${provider.name} to discover models`,
        400,
        'auth',
        false,
      );
    }

    let discovered: Awaited<ReturnType<typeof discoverProviderModels>> | null = null;
    let lastErr: unknown = null;
    for (const key of activeKeys) {
      try {
        discovered = await discoverProviderModels({ provider, apiKey: key.decryptedKey });
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!discovered) {
      throw lastErr instanceof Error ? lastErr : new Error('Failed to discover models from provider');
    }

    const existingModels = this.store.listModels(providerId);
    const existingByName = new Map(existingModels.map((m) => [m.modelName, m]));
    const discoveredNames = new Set(discovered.map((m) => m.modelName));

    let added = 0;
    let reenabled = 0;
    let disabled = 0;

    for (const model of discovered) {
      const existing = existingByName.get(model.modelName);
      if (!existing) {
        this.store.createModel({
          providerId,
          ...model,
          enabled: true,
        });
        added += 1;
      } else {
        const classesChanged = JSON.stringify(existing.classes) !== JSON.stringify(model.classes);
        const profileChanged =
          existing.speedScore !== model.speedScore ||
          existing.capabilityScore !== model.capabilityScore ||
          existing.supportsTools !== model.supportsTools ||
          classesChanged;
        if (!existing.enabled || profileChanged) {
          this.store.updateModel(existing.id, {
            enabled: true,
            speedScore: model.speedScore,
            capabilityScore: model.capabilityScore,
            supportsTools: model.supportsTools,
            classes: model.classes,
          });
          if (!existing.enabled) reenabled += 1;
        }
      }
    }

    for (const existing of existingModels) {
      if (existing.enabled && !discoveredNames.has(existing.modelName)) {
        this.store.updateModel(existing.id, { enabled: false });
        disabled += 1;
      }
    }

    return {
      providerId,
      totalDiscovered: discovered.length,
      added,
      reenabled,
      disabled,
    };
  }

  public getAnalyticsSummary() {
    const logs = this.store.listRequestLogs(300);
    const keys = this.store.listApiKeys();
    const providers = this.store.listProviders();
    const providerMap = new Map(providers.map((p) => [p.id, p]));

    const totalRequests = logs.length;
    const successCount = logs.filter((l) => l.status === 'success').length;
    const cacheHits = logs.filter((l) => l.cacheHit).length;
    const totalTokens = logs.reduce((acc, l) => acc + l.totalTokens, 0);
    const totalCostUsd = Number(logs.reduce((acc, l) => acc + l.costUsd, 0).toFixed(6));

    const latencies = logs
      .filter((l) => l.status === 'success' && !l.cacheHit)
      .map((l) => l.latencyMs)
      .sort((a, b) => a - b);
    const p50LatencyMs = latencies.length > 0 ? latencies[Math.floor(latencies.length * 0.5)] : 0;
    const p95LatencyMs = latencies.length > 0 ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0;

    const errorBreakdownMap = new Map<string, number>();
    for (const l of logs) {
      if (l.status === 'error') {
        const cat = l.errorCategory || `http_${l.httpStatus}`;
        errorBreakdownMap.set(cat, (errorBreakdownMap.get(cat) || 0) + 1);
      }
    }

    const providerStatsMap = new Map<
      string,
      { providerId: string; providerName: string; requests: number; errors: number; tokens: number; costUsd: number; latencySum: number }
    >();
    for (const l of logs) {
      const existing = providerStatsMap.get(l.providerId) || {
        providerId: l.providerId,
        providerName: l.providerName,
        requests: 0,
        errors: 0,
        tokens: 0,
        costUsd: 0,
        latencySum: 0,
      };
      existing.requests += 1;
      if (l.status === 'error') existing.errors += 1;
      existing.tokens += l.totalTokens;
      existing.costUsd = Number((existing.costUsd + l.costUsd).toFixed(6));
      existing.latencySum += l.latencyMs;
      providerStatsMap.set(l.providerId, existing);
    }

    const keyPerformance = keys.map((k) => {
      const win = this.getKeyWindowUsage(k);
      const prov = providerMap.get(k.providerId);
      const successRate =
        k.totalRequests > 0 ? Number((((k.totalRequests - k.totalErrors) / k.totalRequests) * 100).toFixed(1)) : 100;
      return {
        ...k,
        providerName: prov?.name || k.providerId,
        successRate,
        windowUsage: win,
      };
    });

    // Recent latency trend (chronological up to 24 latest requests)
    const latencySeries = [...logs]
      .slice(0, 24)
      .reverse()
      .map((l, idx) => ({
        index: idx + 1,
        time: new Date(l.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        latencyMs: l.latencyMs,
        tokens: l.totalTokens,
        provider: l.providerName,
        status: l.status,
      }));

    return {
      overview: {
        totalRequests,
        successRate: totalRequests > 0 ? Number(((successCount / totalRequests) * 100).toFixed(1)) : 100,
        cacheHitRate: totalRequests > 0 ? Number(((cacheHits / totalRequests) * 100).toFixed(1)) : 0,
        p50LatencyMs,
        p95LatencyMs,
        totalTokens,
        totalCostUsd,
        activeKeys: keys.filter((k) => k.enabled && k.status === 'available').length,
        totalKeys: keys.length,
        cacheStats: this.store.getCacheStats(),
      },
      providerBreakdown: Array.from(providerStatsMap.values()).map((p) => ({
        ...p,
        avgLatencyMs: p.requests > 0 ? Math.round(p.latencySum / p.requests) : 0,
      })),
      errorBreakdown: Array.from(errorBreakdownMap.entries()).map(([category, count]) => ({
        category,
        count,
      })),
      keyPerformance,
      latencySeries,
    };
  }
}

export const routerEngine = new OmniRouteEngine(db);
