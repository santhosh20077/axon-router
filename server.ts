import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { ProviderCallError } from './server/adapters.ts';
import { AgentSessionBusyError, runAgentTurn } from './server/agent.ts';
import { validateAgentSessionPatch } from './server/agentValidation.ts';
import { AXON_RUNTIME_REVISION } from './shared/runtimeVersion.ts';
import { createLocalAccessGuard } from './server/localAccess.ts';
import { compileReactPreview } from './server/previewCompiler.ts';
import { db } from './server/db.ts';
import { routerEngine } from './server/router.ts';
import { buildRustInstallScript, listRustWorkspaceFiles } from './server/rustExport.ts';
import { BUILT_IN_TOOLS } from './server/tools.ts';
import type {
  ModelClassId,
  NormalizedChatRequest,
  ProviderType,
  RoutingConfig,
  RoutingStrategy,
} from './server/types.ts';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

async function createApp() {
  const app = express();
  const httpServer = createHttpServer(app);
  app.use(createLocalAccessGuard());
  app.use(express.json({ limit: '4mb' }));

  // Optional Gateway Bearer Auth middleware for /v1/* endpoints
  function verifyOptionalGatewayAuth(req: Request, res: Response, next: NextFunction) {
    const config = db.getRoutingConfig();
    if (!config.enforceGatewayAuth) {
      return next();
    }
    // Allow internal Admin Playground calls when explicitly flagged from same-origin UI
    if (req.headers['x-omniroute-playground'] === 'true' && req.headers.origin) {
      const host = req.headers.host;
      try {
        const originHost = new URL(String(req.headers.origin)).host;
        if (host && originHost === host) {
          return next();
        }
      } catch {
        // fall through to bearer check
      }
    }
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || !db.verifyGatewayBearer(token)) {
      return res.status(401).json({
        error: {
          message:
            'Gateway authentication is enabled. Provide a valid Bearer token generated in OmniRoute-Lite Gateway Settings.',
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      });
    }
    return next();
  }

  // =========================================================================
  // 1. UNIFIED OPENAI-COMPATIBLE GATEWAY ENDPOINTS (/v1/*)
  // =========================================================================

  app.get('/v1/models', verifyOptionalGatewayAuth, (_req: Request, res: Response) => {
    const classes: ModelClassId[] = ['fast-small', 'balanced', 'reasoning-large', 'code', 'tool-use'];
    const models = db.listModels().filter((m) => m.enabled);
    const created = Math.floor(Date.now() / 1000);

    const data = [
      ...classes.map((c) => ({
        id: `class:${c}`,
        object: 'model',
        created,
        owned_by: 'omniroute-class',
      })),
      ...models.map((m) => ({
        id: m.modelName,
        object: 'model',
        created,
        owned_by: m.providerId,
      })),
    ];

    res.json({ object: 'list', data });
  });

  app.post('/v1/chat/completions', verifyOptionalGatewayAuth, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Partial<NormalizedChatRequest>;
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return res.status(400).json({
          error: {
            message: 'Field "messages" must be a non-empty array of chat messages.',
            type: 'invalid_request_error',
          },
        });
      }

      const headerStrategy = req.headers['x-omniroute-strategy'] as RoutingStrategy | undefined;
      const headerCache = req.headers['x-omniroute-cache'];
      const headerProvider = req.headers['x-omniroute-provider'] as string | undefined;

      const normalizedRequest: NormalizedChatRequest = {
        model: String(body.model || 'class:balanced'),
        messages: body.messages,
        temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
        max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
        top_p: typeof body.top_p === 'number' ? body.top_p : undefined,
        stream: Boolean(body.stream),
        tools: Array.isArray(body.tools) ? body.tools : undefined,
        tool_choice: body.tool_choice,
        strategy: body.strategy || headerStrategy,
        cache:
          typeof body.cache === 'boolean'
            ? body.cache
            : headerCache === 'false'
              ? false
              : headerCache === 'true'
                ? true
                : undefined,
        fallback_chain: Array.isArray(body.fallback_chain) ? body.fallback_chain : undefined,
        preferred_provider: body.preferred_provider || headerProvider,
        simulate_failure_providers: Array.isArray(body.simulate_failure_providers)
          ? body.simulate_failure_providers
          : undefined,
      };

      if (normalizedRequest.stream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        const abortController = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        };
        res.on('close', onClose);

        try {
          await routerEngine.routeStream(
            normalizedRequest,
            (chunk) => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
              }
            },
            (meta) => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(`event: omniroute_meta\ndata: ${JSON.stringify(meta)}\n\n`);
              }
            },
            abortController.signal,
          );
          if (!res.writableEnded && !res.destroyed) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } catch (streamErr) {
          if (!res.writableEnded && !res.destroyed) {
            const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
            res.write(`data: ${JSON.stringify({ error: { message: msg } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } finally {
          res.off('close', onClose);
        }
        return;
      }

      const completion = await routerEngine.routeCompletion(normalizedRequest);
      res.setHeader('x-omniroute-provider', completion.omniroute.providerName);
      res.setHeader('x-omniroute-model', completion.omniroute.resolvedModel);
      res.setHeader('x-omniroute-cache-hit', String(completion.omniroute.cacheHit));
      res.setHeader('x-omniroute-latency-ms', String(completion.omniroute.latencyMs));
      return res.json(completion);
    } catch (err) {
      const status = err instanceof ProviderCallError ? err.httpStatus : 500;
      const message = err instanceof Error ? err.message : 'Internal routing error';
      return res.status(status).json({
        error: {
          message,
          type: err instanceof ProviderCallError ? err.category : 'server_error',
        },
      });
    }
  });

  // =========================================================================
  // 2. ADMIN CONTROL PLANE API (/api/*)
  // =========================================================================

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'OmniRoute-Lite',
      runtimeRevision: AXON_RUNTIME_REVISION,
      geminiEnvConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0),
      timestamp: new Date().toISOString(),
    });
  });

  // Analytics & Logs
  app.post('/api/preview/compile', async (req: Request, res: Response) => {
    const { code, language } = req.body ?? {};
    if (typeof code !== 'string' || code.length > 100_000 || !['jsx', 'tsx'].includes(language)) {
      return res.status(400).json({ error: 'Provide JSX or TSX code up to 100000 characters' });
    }
    try {
      return res.json({ bundle: await compileReactPreview(code, language) });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message.slice(0, 1500) : 'Preview compilation failed' });
    }
  });

  app.get('/api/analytics', (_req: Request, res: Response) => {
    res.json(routerEngine.getAnalyticsSummary());
  });

  app.get('/api/logs', (req: Request, res: Response) => {
    const rawLimit = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
    res.json({ logs: db.listRequestLogs(limit) });
  });

  app.delete('/api/logs', (_req: Request, res: Response) => {
    db.clearRequestLogs();
    res.json({ ok: true });
  });

  app.post('/api/cache/clear', (_req: Request, res: Response) => {
    const cleared = db.clearCache();
    res.json({ ok: true, cleared });
  });

  // Providers CRUD
  app.get('/api/providers', (_req: Request, res: Response) => {
    const providers = db.listProviders();
    const models = db.listModels();
    const keys = db.listApiKeys().map((k) => ({
      ...k,
      windowUsage: routerEngine.getKeyWindowUsage(k),
    }));
    res.json({ providers, models, keys });
  });

  app.post('/api/providers', (req: Request, res: Response) => {
    const { name, type, baseUrl, customHeaders, priority, defaultModelName } = req.body || {};
    if (!name || !baseUrl) {
      return res.status(400).json({ error: 'Provider name and baseUrl are required' });
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(String(baseUrl));
    } catch {
      return res.status(400).json({ error: 'baseUrl must be a valid URL' });
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return res.status(400).json({ error: 'baseUrl must use http:// or https://' });
    }
    const allowedTypes: ProviderType[] = ['groq', 'nvidia-nim', 'sandbase', 'google-gemini', 'custom'];
    const safeType: ProviderType = allowedTypes.includes(type as ProviderType) ? (type as ProviderType) : 'custom';
    const parsedPriority = Number(priority);
    const created = db.createProvider({
      name: String(name),
      type: safeType,
      baseUrl: String(baseUrl),
      customHeaders:
        typeof customHeaders === 'object' && customHeaders !== null && !Array.isArray(customHeaders)
          ? (customHeaders as Record<string, string>)
          : {},
      priority: Number.isFinite(parsedPriority) ? parsedPriority : 10,
      defaultModelName: defaultModelName ? String(defaultModelName) : undefined,
    });
    return res.status(201).json({ provider: created });
  });

  app.patch('/api/providers/:id', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<
      string,
      unknown
    >;
    if (body.baseUrl !== undefined) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(String(body.baseUrl));
      } catch {
        return res.status(400).json({ error: 'baseUrl must be a valid URL' });
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return res.status(400).json({ error: 'baseUrl must use http:// or https://' });
      }
    }
    if (body.customHeaders !== undefined && (typeof body.customHeaders !== 'object' || body.customHeaders === null || Array.isArray(body.customHeaders))) {
      return res.status(400).json({ error: 'customHeaders must be an object' });
    }
    const updated = db.updateProvider(String(req.params.id), body);
    if (!updated) return res.status(404).json({ error: 'Provider not found' });
    return res.json({ provider: updated });
  });

  app.delete('/api/providers/:id', (req: Request, res: Response) => {
    const ok = db.deleteProvider(String(req.params.id));
    if (!ok) return res.status(400).json({ error: 'Cannot delete built-in provider or provider not found' });
    return res.json({ ok: true });
  });

  app.post('/api/providers/:id/sync-models', async (req: Request, res: Response) => {
    try {
      const summary = await routerEngine.syncProviderModels(String(req.params.id));
      return res.json({ ok: true, summary });
    } catch (err) {
      const status = err instanceof ProviderCallError ? err.httpStatus : 500;
      return res.status(status).json({ error: err instanceof Error ? err.message : 'Model sync failed' });
    }
  });

  // Models Catalog CRUD
  app.post('/api/models', (req: Request, res: Response) => {
    const b = req.body || {};
    if (!b.providerId || !b.modelName) {
      return res.status(400).json({ error: 'providerId and modelName are required' });
    }
    if (!db.getProvider(String(b.providerId))) {
      return res.status(404).json({ error: 'Provider not found' });
    }
    const finiteOr = (val: unknown, fallback: number) => {
      const n = Number(val);
      return Number.isFinite(n) ? n : fallback;
    };
    const model = db.createModel({
      providerId: String(b.providerId),
      modelName: String(b.modelName).trim(),
      displayName: String(b.displayName || b.modelName).trim(),
      inputCostPer1M: finiteOr(b.inputCostPer1M ?? 0.2, 0.2),
      outputCostPer1M: finiteOr(b.outputCostPer1M ?? 0.6, 0.6),
      contextWindow: finiteOr(b.contextWindow ?? 65536, 65536),
      speedScore: finiteOr(b.speedScore ?? 80, 80),
      capabilityScore: finiteOr(b.capabilityScore ?? 80, 80),
      supportsTools: b.supportsTools !== false,
      supportsStreaming: b.supportsStreaming !== false,
      classes: Array.isArray(b.classes) && b.classes.length > 0 ? b.classes : ['balanced'],
      enabled: b.enabled !== false,
    });
    return res.status(201).json({ model });
  });

  app.patch('/api/models/:id', (req: Request, res: Response) => {
    const updated = db.updateModel(String(req.params.id), req.body || {});
    if (!updated) return res.status(404).json({ error: 'Model not found' });
    return res.json({ model: updated });
  });

  app.delete('/api/models/:id', (req: Request, res: Response) => {
    const ok = db.deleteModel(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Model not found' });
    return res.json({ ok: true });
  });

  // Encrypted API Keys CRUD & Health Probes
  app.post('/api/keys', async (req: Request, res: Response) => {
    const { providerId, label, rawKey, weight, rpmLimit, tpmLimit, syncModels } = req.body || {};
    if (!providerId || !label || !rawKey || !String(rawKey).trim()) {
      return res.status(400).json({ error: 'providerId, label, and rawKey are required' });
    }
    if (!db.getProvider(String(providerId))) {
      return res.status(404).json({ error: 'Provider not found' });
    }
    const finiteOr = (val: unknown, fallback: number) => {
      const n = Number(val);
      return Number.isFinite(n) ? n : fallback;
    };
    const created = db.createApiKey({
      providerId: String(providerId),
      label: String(label),
      rawKey: String(rawKey),
      weight: finiteOr(weight ?? 1, 1),
      rpmLimit: finiteOr(rpmLimit ?? 60, 60),
      tpmLimit: finiteOr(tpmLimit ?? 100000, 100000),
    });
    let syncSummary: Awaited<ReturnType<typeof routerEngine.syncProviderModels>> | null = null;
    if (syncModels !== false) {
      try {
        syncSummary = await routerEngine.syncProviderModels(String(providerId));
      } catch {
        // Non-fatal if provider /models discovery is unavailable
      }
    }
    return res.status(201).json({ key: created, syncSummary });
  });

  app.patch('/api/keys/:id', (req: Request, res: Response) => {
    const updated = db.updateApiKey(String(req.params.id), req.body || {});
    if (!updated) return res.status(404).json({ error: 'API key not found' });
    return res.json({ key: updated });
  });

  app.delete('/api/keys/:id', (req: Request, res: Response) => {
    const ok = db.deleteApiKey(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'API key not found' });
    return res.json({ ok: true });
  });

  app.post('/api/keys/:id/probe', async (req: Request, res: Response) => {
    try {
      const results = await routerEngine.runHealthProbe(String(req.params.id));
      if (results.length === 0) return res.status(404).json({ error: 'Key not found' });
      return res.json({ result: results[0] });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Health probe failed' });
    }
  });

  app.post('/api/keys/:id/reset-circuit', (req: Request, res: Response) => {
    const keyId = String(req.params.id);
    if (!db.getApiKeyWithSecret(keyId)) {
      return res.status(404).json({ error: 'API key not found' });
    }
    db.updateKeyHealth(keyId, 'available', 0, null, null);
    return res.json({ ok: true });
  });

  app.post('/api/probe-all', async (_req: Request, res: Response) => {
    try {
      const results = await routerEngine.runHealthProbe();
      return res.json({ results });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Fleet health probe failed' });
    }
  });

  // Routing Config & JSON/YAML Config Portability
  app.get('/api/routing', (_req: Request, res: Response) => {
    res.json({ config: db.getRoutingConfig() });
  });

  app.put('/api/routing', (req: Request, res: Response) => {
    const incoming = (req.body && typeof req.body === 'object' ? req.body : {}) as Partial<RoutingConfig>;
    const current = db.getRoutingConfig();
    const numOr = (val: unknown, fallback: number, min: number, max: number) => {
      const n = Number(val);
      return typeof val === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    const merged: RoutingConfig = {
      ...current,
      ...incoming,
      rateLimitGuardPercent: numOr(incoming.rateLimitGuardPercent, current.rateLimitGuardPercent, 10, 100),
      maxRetries: Math.trunc(numOr(incoming.maxRetries, current.maxRetries, 0, 10)),
      baseBackoffMs: Math.trunc(numOr(incoming.baseBackoffMs, current.baseBackoffMs, 50, 10000)),
      requestTimeoutMs: Math.trunc(numOr(incoming.requestTimeoutMs, current.requestTimeoutMs, 1000, 300000)),
      circuitFailureThreshold: Math.trunc(numOr(incoming.circuitFailureThreshold, current.circuitFailureThreshold, 1, 20)),
      circuitCooldownSec: Math.trunc(numOr(incoming.circuitCooldownSec, current.circuitCooldownSec, 5, 3600)),
      cacheTtlSec: Math.trunc(numOr(incoming.cacheTtlSec, current.cacheTtlSec, 1, 86400)),
      fallbackChains: {
        ...current.fallbackChains,
        ...(incoming.fallbackChains || {}),
      },
    };
    const saved = db.saveRoutingConfig(merged);
    res.json({ config: saved });
  });

  app.get('/api/config/export', (req: Request, res: Response) => {
    const format = String(req.query.format || 'json').toLowerCase();
    const payload = {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      routing: db.getRoutingConfig(),
      providers: db.listProviders().map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        baseUrl: p.baseUrl,
        enabled: p.enabled,
        priority: p.priority,
      })),
      models: db.listModels(),
    };
    if (format === 'yaml' || format === 'yml') {
      res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
      return res.send(yaml.dump(payload, { lineWidth: 100 }));
    }
    return res.json(payload);
  });

  app.post('/api/config/import', (req: Request, res: Response) => {
    try {
      const { format, content } = req.body || {};
      if (!content || typeof content !== 'string') {
        return res.status(400).json({ error: 'Config content string is required' });
      }
      const parsed = (
        String(format).toLowerCase() === 'yaml' || String(format).toLowerCase() === 'yml'
          ? yaml.load(content)
          : JSON.parse(content)
      ) as { routing?: Partial<RoutingConfig>; providers?: Array<{ id: string; baseUrl?: string; enabled?: boolean; priority?: number }> };

      if (!parsed || typeof parsed !== 'object') {
        return res.status(400).json({ error: 'Parsed config is empty or invalid' });
      }
      if (parsed.routing) {
        const current = db.getRoutingConfig();
        db.saveRoutingConfig({
          ...current,
          ...parsed.routing,
          fallbackChains: {
            ...current.fallbackChains,
            ...(parsed.routing.fallbackChains || {}),
          },
        });
      }
      if (Array.isArray(parsed.providers)) {
        for (const p of parsed.providers) {
          if (p.id && db.getProvider(p.id)) {
            db.updateProvider(p.id, {
              baseUrl: p.baseUrl,
              enabled: p.enabled,
              priority: p.priority,
            });
          }
        }
      }
      return res.json({ ok: true, config: db.getRoutingConfig() });
    } catch (err) {
      return res.status(400).json({ error: `Invalid config syntax: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  // Optional Gateway Auth Keys
  app.get('/api/gateway-keys', (_req: Request, res: Response) => {
    res.json({
      enforceGatewayAuth: db.getRoutingConfig().enforceGatewayAuth,
      keys: db.listGatewayAuthKeys(),
    });
  });

  app.post('/api/gateway-keys', (req: Request, res: Response) => {
    const label = String(req.body?.label || 'External Client Key');
    const created = db.createGatewayAuthKey(label);
    return res.status(201).json(created);
  });

  app.delete('/api/gateway-keys/:id', (req: Request, res: Response) => {
    const ok = db.revokeGatewayAuthKey(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Gateway key not found' });
    return res.json({ ok: true });
  });

  // =========================================================================
  // 3. AGENT LAYER API (/api/agent/*)
  // =========================================================================

  app.get('/api/agent/tools', (_req: Request, res: Response) => {
    res.json({
      builtIn: BUILT_IN_TOOLS.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        parameters: t.definition.function.parameters,
      })),
      custom: db.listCustomTools(),
    });
  });

  app.post('/api/agent/tools', (req: Request, res: Response) => {
    const b = req.body || {};
    if (!b.name || !b.description) {
      return res.status(400).json({ error: 'Tool name and description are required' });
    }
    const sanitizedName = String(b.name).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!sanitizedName || /^_+$/.test(sanitizedName)) {
      return res.status(400).json({ error: 'Tool name must contain alphanumeric characters' });
    }
    if (BUILT_IN_TOOLS.some((t) => t.name === sanitizedName)) {
      return res.status(400).json({ error: `Tool name "${sanitizedName}" is reserved by a built-in tool` });
    }
    if (b.mode === 'webhook') {
      if (!b.webhookUrl) {
        return res.status(400).json({ error: 'webhookUrl is required for webhook tools' });
      }
      let parsedWebhook: URL;
      try {
        parsedWebhook = new URL(String(b.webhookUrl));
      } catch {
        return res.status(400).json({ error: 'webhookUrl must be a valid URL' });
      }
      if (parsedWebhook.protocol !== 'http:' && parsedWebhook.protocol !== 'https:') {
        return res.status(400).json({ error: 'webhookUrl must use http:// or https://' });
      }
    }
    try {
      const schema =
        typeof b.parametersSchema === 'string' ? JSON.parse(b.parametersSchema) : b.parametersSchema || { type: 'object', properties: {} };
      const created = db.createCustomTool({
        name: String(b.name),
        description: String(b.description),
        parametersSchema: schema,
        mode: b.mode === 'webhook' ? 'webhook' : 'template',
        webhookUrl: b.webhookUrl ? String(b.webhookUrl) : null,
        webhookMethod: b.webhookMethod ? String(b.webhookMethod) : 'POST',
        webhookHeaders:
          typeof b.webhookHeaders === 'object' && b.webhookHeaders && !Array.isArray(b.webhookHeaders)
            ? b.webhookHeaders
            : {},
        templateOutput: b.templateOutput ? String(b.templateOutput) : null,
      });
      return res.status(201).json({ tool: created });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create tool' });
    }
  });

  app.delete('/api/agent/tools/:id', (req: Request, res: Response) => {
    const ok = db.deleteCustomTool(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Custom tool not found' });
    return res.json({ ok: true });
  });

  app.get('/api/agent/sessions', (_req: Request, res: Response) => {
    res.json({ sessions: db.listAgentSessions() });
  });

  app.get('/api/agent/subagents', (_req: Request, res: Response) => {
    res.json({ subagents: db.listSubAgents() });
  });

  app.post('/api/agent/subagents', (req: Request, res: Response) => {
    const b = req.body || {};
    if (!b.name || typeof b.name !== 'string' || !b.name.trim()) {
      return res.status(400).json({ error: 'Sub-agent name is required' });
    }
    const subagent = db.createSubAgent({
      name: String(b.name),
      role: b.role ? String(b.role) : 'Specialist',
      modelName: b.modelName ? String(b.modelName) : null,
      modelClass: b.modelClass,
      instructions: b.instructions ? String(b.instructions) : '',
    });
    return res.status(201).json({ subagent });
  });

  app.patch('/api/agent/subagents/:id', (req: Request, res: Response) => {
    const updated = db.updateSubAgent(String(req.params.id), req.body || {});
    if (!updated) return res.status(404).json({ error: 'Sub-agent not found' });
    return res.json({ subagent: updated });
  });

  app.delete('/api/agent/subagents/:id', (req: Request, res: Response) => {
    const ok = db.deleteSubAgent(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Sub-agent not found' });
    return res.json({ ok: true });
  });

  app.post('/api/agent/sessions', (req: Request, res: Response) => {
    const validationError = validateAgentSessionPatch(req.body ?? {});
    if (validationError) return res.status(400).json({ error: validationError });
    const session = db.createAgentSession(req.body || {});
    res.status(201).json({ session });
  });

  app.patch('/api/agent/sessions/:id', (req: Request, res: Response) => {
    const validationError = validateAgentSessionPatch(req.body ?? {});
    if (validationError) return res.status(400).json({ error: validationError });
    const updated = db.updateAgentSession(String(req.params.id), req.body || {});
    if (!updated) return res.status(404).json({ error: 'Session not found' });
    res.json({ session: updated });
  });

  app.delete('/api/agent/sessions/:id', (req: Request, res: Response) => {
    const ok = db.deleteAgentSession(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Session not found' });
    res.json({ ok: true });
  });

  app.get('/api/agent/sessions/:id/messages', (req: Request, res: Response) => {
    const session = db.getAgentSession(String(req.params.id));
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json({ session, messages: db.listAgentMessages(session.id) });
  });

  app.delete('/api/agent/sessions/:id/messages', (req: Request, res: Response) => {
    db.clearAgentMessages(String(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/agent/run', verifyOptionalGatewayAuth, async (req: Request, res: Response) => {
    try {
      const {
        sessionId,
        message,
        plannerClass,
        executionClass,
        preferredModel,
        orchestratorMode,
        selectedSubagentIds,
        strategy,
        enabledTools,
        maxSteps,
      } = req.body || {};
      if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'message is required' });
      }
      let targetSessionId = sessionId ? String(sessionId) : '';
      if (!targetSessionId || !db.getAgentSession(targetSessionId)) {
        const created = db.createAgentSession({ title: message.slice(0, 42) });
        targetSessionId = created.id;
      }

      const result = await runAgentTurn({
        sessionId: targetSessionId,
        message: message.trim(),
        plannerClass,
        executionClass,
        preferredModel,
        orchestratorMode,
        selectedSubagentIds: Array.isArray(selectedSubagentIds) ? selectedSubagentIds : undefined,
        strategy,
        enabledTools,
        maxSteps,
      });
      return res.json(result);
    } catch (err) {
      const status = err instanceof ProviderCallError ? err.httpStatus : 500;
      return res.status(err instanceof AgentSessionBusyError ? 409 : status).json({ error: err instanceof Error ? err.message : 'Agent execution failed' });
    }
  });

  app.post('/api/agent/stream', verifyOptionalGatewayAuth, async (req: Request, res: Response) => {
    const {
      sessionId,
      message,
      plannerClass,
      executionClass,
      preferredModel,
      orchestratorMode,
      selectedSubagentIds,
      strategy,
      enabledTools,
      maxSteps,
      regenerateMessageId,
    } = req.body || {};
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'message is required' });
    }
    let targetSessionId = sessionId ? String(sessionId) : '';
    if (!targetSessionId || !db.getAgentSession(targetSessionId)) {
      const created = db.createAgentSession({ title: message.slice(0, 42) });
      targetSessionId = created.id;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onClose);

    const writeEvent = (event: string, payload: unknown) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      const result = await runAgentTurn(
        {
          sessionId: targetSessionId,
          message: message.trim(),
          plannerClass,
          executionClass,
          preferredModel,
          orchestratorMode,
          selectedSubagentIds: Array.isArray(selectedSubagentIds) ? selectedSubagentIds : undefined,
          strategy,
          enabledTools,
          maxSteps,
        },
        {
          onDelta: (delta) => writeEvent('delta', { delta }),
          onTrace: (trace) => writeEvent('trace', trace),
          signal: abortController.signal,
          regenerateMessageId: typeof regenerateMessageId === 'string' ? regenerateMessageId : undefined,
        },
      );
      writeEvent('done', result);
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Agent execution failed';
      writeEvent('error', { error: msg });
      if (!res.writableEnded && !res.destroyed) res.end();
    } finally {
      res.off('close', onClose);
    }
  });

  // =========================================================================
  // 4. COMPANION RUST WORKSPACE VIEWER & EXPORT (/api/rust-workspace)
  // =========================================================================

  app.get('/api/rust-workspace', (_req: Request, res: Response) => {
    const files = listRustWorkspaceFiles();
    res.json({
      crateName: 'omniroute-rs',
      rustEdition: '2021',
      stack: ['axum 0.8', 'tokio 1', 'reqwest 0.12', 'rusqlite 0.32', 'aes-gcm 0.10', 'dashmap 6'],
      files,
    });
  });

  app.get('/api/rust-workspace/download', (_req: Request, res: Response) => {
    const script = buildRustInstallScript();
    res.setHeader('Content-Type', 'application/x-sh; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="install-omniroute-rs.sh"');
    res.send(script);
  });

  // =========================================================================
  // 5. FRONTEND VITE MIDDLEWARE (DEV) OR STATIC DIST (PROD)
  // =========================================================================

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, ws: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer } },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  // Periodic background health probe every 5 minutes
  setInterval(() => {
    routerEngine.runHealthProbe().catch(() => {
      // silent background check
    });
  }, 5 * 60 * 1000).unref();

  const host = process.env.AXON_HOST || '127.0.0.1';
  httpServer.listen(PORT, host, () => {
    console.log(`AXON gateway listening on http://${host}:${PORT}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start OmniRoute-Lite server:', err);
  process.exit(1);
});
