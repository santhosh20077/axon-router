import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  decryptSecret,
  deriveAesKey,
  encryptSecret,
  generateGatewayToken,
  maskApiKey,
  verifyGatewayToken,
} from './crypto.ts';
import type {
  AgentMessageRecord,
  AgentSessionRecord,
  AgentStepTrace,
  ApiKeyRecord,
  ApiKeyWithSecret,
  CustomToolRecord,
  GatewayAuthKeyRecord,
  KeyHealthStatus,
  ModelCatalogEntry,
  ModelClassId,
  OrchestratorMode,
  ProviderRecord,
  ProviderType,
  RequestLogRecord,
  RouteAttemptLog,
  RoutingConfig,
  RoutingStrategy,
  SubAgentConfig,
} from './types.ts';

const DEFAULT_DB_PATH = process.env.OMNIROUTE_DB_PATH || './data/omniroute.db';

function ensureDbDirectory(filePath: string) {
  const dir = path.dirname(path.resolve(filePath));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export class OmniRouteDB {
  public readonly db: Database.Database;
  private readonly aesKey: Buffer;

  constructor(dbPath: string = DEFAULT_DB_PATH) {
    ensureDbDirectory(dbPath);
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
    const seed = this.getOrCreateVaultSeed();
    this.aesKey = deriveAesKey(seed);
    this.seedDefaultsIfEmpty();
  }

  private initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vault_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        base_url TEXT NOT NULL,
        custom_headers TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 10,
        is_built_in INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        input_cost_per_1m REAL NOT NULL DEFAULT 0,
        output_cost_per_1m REAL NOT NULL DEFAULT 0,
        context_window INTEGER NOT NULL DEFAULT 32768,
        speed_score INTEGER NOT NULL DEFAULT 50,
        capability_score INTEGER NOT NULL DEFAULT 50,
        supports_tools INTEGER NOT NULL DEFAULT 1,
        supports_streaming INTEGER NOT NULL DEFAULT 1,
        classes TEXT NOT NULL DEFAULT '["balanced"]',
        enabled INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY(provider_id) REFERENCES providers(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        label TEXT NOT NULL,
        encrypted_key TEXT NOT NULL DEFAULT '',
        masked_key TEXT NOT NULL,
        use_env_secret INTEGER NOT NULL DEFAULT 0,
        env_var_name TEXT,
        weight INTEGER NOT NULL DEFAULT 1,
        rpm_limit INTEGER NOT NULL DEFAULT 60,
        tpm_limit INTEGER NOT NULL DEFAULT 100000,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'available',
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        circuit_open_until TEXT,
        last_error TEXT,
        last_checked_at TEXT,
        avg_latency_ms REAL NOT NULL DEFAULT 0,
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_errors INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY(provider_id) REFERENCES providers(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS routing_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        resolved_model TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        key_id TEXT NOT NULL,
        key_label TEXT NOT NULL,
        strategy TEXT NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        error_category TEXT,
        error_message TEXT,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        streamed INTEGER NOT NULL DEFAULT 0,
        cache_hit INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        attempts_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_logs_ts ON request_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_provider ON request_logs(provider_id);

      CREATE TABLE IF NOT EXISTS response_cache (
        cache_key TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS gateway_auth_keys (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        prefix TEXT NOT NULL,
        salt TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS custom_tools (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL,
        parameters_schema TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'template',
        webhook_url TEXT,
        webhook_method TEXT NOT NULL DEFAULT 'POST',
        webhook_headers TEXT NOT NULL DEFAULT '{}',
        template_output TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        planner_class TEXT NOT NULL DEFAULT 'balanced',
        execution_class TEXT NOT NULL DEFAULT 'fast-small',
        preferred_model TEXT DEFAULT NULL,
        orchestrator_mode TEXT NOT NULL DEFAULT 'auto',
        selected_subagent_ids TEXT NOT NULL DEFAULT '[]',
        strategy TEXT NOT NULL DEFAULT 'fastest',
        enabled_tools TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS custom_subagents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        model_name TEXT DEFAULT NULL,
        model_class TEXT NOT NULL DEFAULT 'balanced',
        instructions TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        traces_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY(session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
      );
    `);

    const sessionCols = this.db.prepare("PRAGMA table_info('agent_sessions')").all() as Array<{ name: string }>;
    if (!sessionCols.some((c) => c.name === 'preferred_model')) {
      this.db.exec('ALTER TABLE agent_sessions ADD COLUMN preferred_model TEXT DEFAULT NULL');
    }
    if (!sessionCols.some((c) => c.name === 'orchestrator_mode')) {
      this.db.exec("ALTER TABLE agent_sessions ADD COLUMN orchestrator_mode TEXT NOT NULL DEFAULT 'auto'");
    }
    if (!sessionCols.some((c) => c.name === 'selected_subagent_ids')) {
      this.db.exec("ALTER TABLE agent_sessions ADD COLUMN selected_subagent_ids TEXT NOT NULL DEFAULT '[]'");
    }

    const seededFlag = this.db.prepare('SELECT value FROM vault_meta WHERE key = ?').get('seeded_subagents_v1') as
      | { value: string }
      | undefined;
    if (!seededFlag) {
      const countRow = this.db.prepare('SELECT COUNT(*) as c FROM custom_subagents').get() as { c: number };
      if (countRow.c === 0) {
        const now = new Date().toISOString();
        const starters = [
          {
            id: 'sa_code_specialist',
            name: 'Code Specialist',
            role: 'Implementation & Architecture',
            modelName: null,
            modelClass: 'code',
            instructions: 'Provide clean production code, edge cases, and concrete technical specifics.',
          },
          {
            id: 'sa_fast_reviewer',
            name: 'Fast Reviewer',
            role: 'Risk & Latency Audit',
            modelName: null,
            modelClass: 'fast-small',
            instructions: 'Check performance bottlenecks, failure modes, and security pitfalls concisely.',
          },
          {
            id: 'sa_deep_analyst',
            name: 'Deep Analyst',
            role: 'Tradeoffs & Design',
            modelName: null,
            modelClass: 'reasoning-large',
            instructions: 'Evaluate architectural tradeoffs, scalability limits, and clearest recommendation.',
          },
        ];
        const insertSa = this.db.prepare(
          `INSERT INTO custom_subagents (id, name, role, model_name, model_class, instructions, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const s of starters) {
          insertSa.run(s.id, s.name, s.role, s.modelName, s.modelClass, s.instructions, now);
        }
      }
      this.db.prepare('INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)').run('seeded_subagents_v1', '1');
    }
  }

  private getOrCreateVaultSeed(): string {
    const row = this.db.prepare('SELECT value FROM vault_meta WHERE key = ?').get('vault_seed') as
      | { value: string }
      | undefined;
    if (row) return row.value;
    const seed = crypto.randomBytes(32).toString('hex');
    this.db.prepare('INSERT INTO vault_meta (key, value) VALUES (?, ?)').run('vault_seed', seed);
    return seed;
  }

  private seedDefaultsIfEmpty() {
    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM providers').get() as { c: number };
    if (countRow.c > 0) return;

    const now = new Date().toISOString();

    const defaultProviders: Array<{
      id: string;
      name: string;
      type: ProviderType;
      baseUrl: string;
      priority: number;
    }> = [
      {
        id: 'prov_gemini',
        name: 'Google AI (Gemini)',
        type: 'google-gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        priority: 1,
      },
      {
        id: 'prov_groq',
        name: 'Groq Cloud',
        type: 'groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        priority: 2,
      },
      {
        id: 'prov_nim',
        name: 'NVIDIA NIM',
        type: 'nvidia-nim',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        priority: 3,
      },
      {
        id: 'prov_sandbase',
        name: 'SandBase',
        type: 'sandbase',
        baseUrl: 'https://api.sandbase.ai/v1',
        priority: 4,
      },
    ];

    const insertProvider = this.db.prepare(`
      INSERT INTO providers (id, name, type, base_url, custom_headers, enabled, priority, is_built_in, created_at, updated_at)
      VALUES (?, ?, ?, ?, '{}', 1, ?, 1, ?, ?)
    `);

    for (const p of defaultProviders) {
      insertProvider.run(p.id, p.name, p.type, p.baseUrl, p.priority, now, now);
    }

    const defaultModels: Array<Omit<ModelCatalogEntry, 'enabled'>> = [
      // Google AI (Gemini) — using active SDK models
      {
        id: 'mod_gemini_hydrogen',
        providerId: 'prov_gemini',
        modelName: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        inputCostPer1M: 0.15,
        outputCostPer1M: 0.6,
        contextWindow: 1000000,
        speedScore: 90,
        capabilityScore: 88,
        supportsTools: true,
        supportsStreaming: true,
        classes: ['fast-small', 'balanced', 'code', 'tool-use', 'reasoning-large'],
      },
      {
        id: 'mod_gemini_lite',
        providerId: 'prov_gemini',
        modelName: 'gemini-3.5-flash-lite',
        displayName: 'Gemini 3.5 Flash Lite',
        inputCostPer1M: 0.075,
        outputCostPer1M: 0.3,
        contextWindow: 1000000,
        speedScore: 95,
        capabilityScore: 76,
        supportsTools: true,
        supportsStreaming: true,
        classes: ['fast-small', 'balanced'],
      },
      // Groq Cloud
      {
        id: 'mod_groq_llama8b',
        providerId: 'prov_groq',
        modelName: 'llama-3.1-8b-instant',
        displayName: 'Llama 3.1 8B Instant',
        inputCostPer1M: 0.05,
        outputCostPer1M: 0.08,
        contextWindow: 131072,
        speedScore: 98,
        capabilityScore: 72,
        supportsTools: true,
        supportsStreaming: true,
        classes: ['fast-small'],
      },
      {
        id: 'mod_groq_llama70b',
        providerId: 'prov_groq',
        modelName: 'llama-3.3-70b-versatile',
        displayName: 'Llama 3.3 70B Versatile',
        inputCostPer1M: 0.59,
        outputCostPer1M: 0.79,
        contextWindow: 131072,
        speedScore: 92,
        capabilityScore: 86,
        supportsTools: true,
        supportsStreaming: true,
        classes: ['balanced', 'code', 'tool-use', 'reasoning-large'],
      },
      // NVIDIA NIM
      {
        id: 'mod_nim_llama70b',
        providerId: 'prov_nim',
        modelName: 'meta/llama-3.3-70b-instruct',
        displayName: 'Meta Llama 3.3 70B (NIM)',
        inputCostPer1M: 0.4,
        outputCostPer1M: 0.6,
        contextWindow: 131072,
        speedScore: 82,
        capabilityScore: 86,
        supportsTools: true,
        supportsStreaming: true,
        classes: ['balanced', 'code', 'tool-use'],
      },
      {
        id: 'mod_nim_deepseek',
        providerId: 'prov_nim',
        modelName: 'deepseek-ai/deepseek-r1',
        displayName: 'DeepSeek R1 (NIM)',
        inputCostPer1M: 0.55,
        outputCostPer1M: 2.19,
        contextWindow: 128000,
        speedScore: 68,
        capabilityScore: 94,
        supportsTools: false,
        supportsStreaming: true,
        classes: ['reasoning-large', 'code'],
      },
      // SandBase
      {
        id: 'mod_sandbase_general',
        providerId: 'prov_sandbase',
        modelName: 'sandbase-default',
        displayName: 'SandBase Default Model',
        inputCostPer1M: 0.2,
        outputCostPer1M: 0.5,
        contextWindow: 65536,
        speedScore: 80,
        capabilityScore: 78,
        supportsTools: false,
        supportsStreaming: true,
        classes: ['fast-small', 'balanced', 'code'],
      },
    ];

    const insertModel = this.db.prepare(`
      INSERT INTO models (
        id, provider_id, model_name, display_name, input_cost_per_1m, output_cost_per_1m,
        context_window, speed_score, capability_score, supports_tools, supports_streaming, classes, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);

    for (const m of defaultModels) {
      insertModel.run(
        m.id,
        m.providerId,
        m.modelName,
        m.displayName,
        m.inputCostPer1M,
        m.outputCostPer1M,
        m.contextWindow,
        m.speedScore,
        m.capabilityScore,
        m.supportsTools ? 1 : 0,
        m.supportsStreaming ? 1 : 0,
        JSON.stringify(m.classes),
      );
    }

    // Seed built-in environment-backed Google AI key slot so gateway works immediately
    this.db
      .prepare(
        `INSERT INTO api_keys (
          id, provider_id, label, encrypted_key, masked_key, use_env_secret, env_var_name,
          weight, rpm_limit, tpm_limit, enabled, status, created_at
        ) VALUES (?, ?, ?, '', ?, 1, 'GEMINI_API_KEY', 2, 60, 250000, 1, 'available', ?)`,
      )
      .run(
        'key_gemini_env_default',
        'prov_gemini',
        'Server Environment (GEMINI_API_KEY)',
        'env:GEMINI_API_KEY',
        now,
      );

    // Seed default routing config
    const defaultConfig: RoutingConfig = {
      globalStrategy: 'fastest',
      rateLimitGuardPercent: 85,
      maxRetries: 3,
      baseBackoffMs: 350,
      requestTimeoutMs: 45000,
      circuitFailureThreshold: 3,
      circuitCooldownSec: 60,
      cacheEnabled: true,
      cacheTtlSec: 300,
      enforceGatewayAuth: false,
      fallbackChains: {
        'fast-small': ['prov_groq', 'prov_gemini', 'prov_nim', 'prov_sandbase'],
        balanced: ['prov_gemini', 'prov_groq', 'prov_nim', 'prov_sandbase'],
        'reasoning-large': ['prov_nim', 'prov_gemini', 'prov_groq', 'prov_sandbase'],
        code: ['prov_gemini', 'prov_groq', 'prov_nim', 'prov_sandbase'],
        'tool-use': ['prov_gemini', 'prov_groq', 'prov_nim', 'prov_sandbase'],
      },
    };

    this.db
      .prepare('INSERT INTO routing_config (id, config_json, updated_at) VALUES (1, ?, ?)')
      .run(JSON.stringify(defaultConfig), now);

    // Seed an initial Agent session
    const defaultTools = [
      'mdn_docs_search', 'github_latest_release',
      'github_issue_search', 'github_read_file', 'stackoverflow_search', 'stackoverflow_answer',
      'pypi_package_info', 'osv_dependency_check',
      'github_repo_search',
      'npm_package_info',
      'wikipedia_search',
      'crossref_paper_search',
      'math_evaluate',
      'web_fetch_extract',
      'router_health_inspector',
      'http_webhook_call',
      'json_validate_format',
    ];
    this.db
      .prepare(
        `INSERT INTO agent_sessions (
          id, title, system_prompt, planner_class, execution_class, strategy, enabled_tools, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'sess_default',
        'Gateway Operations Assistant',
        'You are OmniRoute Agent, a precise multi-step engineering assistant operating on top of the OmniRoute-Lite multi-provider LLM router. Use your available tools whenever calculation, live router health inspection, JSON validation, or external web fetching improves accuracy. Keep responses structured and concise.',
        'balanced',
        'fast-small',
        'fastest',
        JSON.stringify(defaultTools),
        now,
        now,
      );
  }

  // ---- Providers ----
  listProviders(): ProviderRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM providers ORDER BY priority ASC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      type: String(r.type) as ProviderType,
      baseUrl: String(r.base_url),
      customHeaders: JSON.parse(String(r.custom_headers || '{}')),
      enabled: Boolean(r.enabled),
      priority: Number(r.priority),
      isBuiltIn: Boolean(r.is_built_in),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getProvider(id: string): ProviderRecord | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      type: String(row.type) as ProviderType,
      baseUrl: String(row.base_url),
      customHeaders: JSON.parse(String(row.custom_headers || '{}')),
      enabled: Boolean(row.enabled),
      priority: Number(row.priority),
      isBuiltIn: Boolean(row.is_built_in),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createProvider(input: {
    name: string;
    type: ProviderType;
    baseUrl: string;
    customHeaders?: Record<string, string>;
    priority?: number;
    defaultModelName?: string;
  }): ProviderRecord {
    const id = `prov_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const priority = typeof input.priority === 'number' && Number.isFinite(input.priority) ? Math.trunc(input.priority) : 10;
    this.db
      .prepare(
        `INSERT INTO providers (id, name, type, base_url, custom_headers, enabled, priority, is_built_in, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, 0, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.type,
        input.baseUrl.trim(),
        JSON.stringify(input.customHeaders ?? {}),
        priority,
        now,
        now,
      );

    if (input.defaultModelName?.trim()) {
      this.createModel({
        providerId: id,
        modelName: input.defaultModelName.trim(),
        displayName: `${input.name.trim()} (${input.defaultModelName.trim()})`,
        inputCostPer1M: 0.25,
        outputCostPer1M: 0.75,
        contextWindow: 65536,
        speedScore: 80,
        capabilityScore: 80,
        supportsTools: true,
        supportsStreaming: true,
        classes: ['balanced', 'fast-small'],
      });
    }

    return this.getProvider(id)!;
  }

  updateProvider(
    id: string,
    patch: Partial<{
      name: string;
      baseUrl: string;
      customHeaders: Record<string, string>;
      enabled: boolean;
      priority: number;
    }>,
  ): ProviderRecord | null {
    const existing = this.getProvider(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE providers
         SET name = ?, base_url = ?, custom_headers = ?, enabled = ?, priority = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.baseUrl ?? existing.baseUrl,
        JSON.stringify(patch.customHeaders ?? existing.customHeaders),
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        typeof patch.priority === 'number' && Number.isFinite(patch.priority) ? Math.trunc(patch.priority) : existing.priority,
        now,
        id,
      );
    return this.getProvider(id);
  }

  deleteProvider(id: string): boolean {
    const existing = this.getProvider(id);
    if (!existing || existing.isBuiltIn) return false;
    const res = this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // ---- Models ----
  listModels(providerId?: string): ModelCatalogEntry[] {
    const rows = (
      providerId
        ? this.db.prepare('SELECT * FROM models WHERE provider_id = ? ORDER BY display_name ASC').all(providerId)
        : this.db.prepare('SELECT * FROM models ORDER BY provider_id ASC, display_name ASC').all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      providerId: String(r.provider_id),
      modelName: String(r.model_name),
      displayName: String(r.display_name),
      inputCostPer1M: Number(r.input_cost_per_1m),
      outputCostPer1M: Number(r.output_cost_per_1m),
      contextWindow: Number(r.context_window),
      speedScore: Number(r.speed_score),
      capabilityScore: Number(r.capability_score),
      supportsTools: Boolean(r.supports_tools),
      supportsStreaming: Boolean(r.supports_streaming),
      classes: JSON.parse(String(r.classes || '["balanced"]')),
      enabled: Boolean(r.enabled),
    }));
  }

  createModel(input: Omit<ModelCatalogEntry, 'id' | 'enabled'> & { enabled?: boolean }): ModelCatalogEntry {
    const id = `mod_${crypto.randomBytes(6).toString('hex')}`;
    const finiteOr = (val: unknown, fallback: number) =>
      typeof val === 'number' && Number.isFinite(val) ? val : fallback;

    this.db
      .prepare(
        `INSERT INTO models (
          id, provider_id, model_name, display_name, input_cost_per_1m, output_cost_per_1m,
          context_window, speed_score, capability_score, supports_tools, supports_streaming, classes, enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.providerId,
        input.modelName,
        input.displayName,
        Math.max(0, finiteOr(input.inputCostPer1M, 0.2)),
        Math.max(0, finiteOr(input.outputCostPer1M, 0.6)),
        Math.max(1024, Math.trunc(finiteOr(input.contextWindow, 65536))),
        Math.min(100, Math.max(1, Math.trunc(finiteOr(input.speedScore, 80)))),
        Math.min(100, Math.max(1, Math.trunc(finiteOr(input.capabilityScore, 80)))),
        input.supportsTools ? 1 : 0,
        input.supportsStreaming ? 1 : 0,
        JSON.stringify(input.classes),
        input.enabled === false ? 0 : 1,
      );
    return this.listModels().find((m) => m.id === id)!;
  }

  updateModel(id: string, patch: Partial<ModelCatalogEntry>): ModelCatalogEntry | null {
    const existing = this.listModels().find((m) => m.id === id);
    if (!existing) return null;
    const finiteOr = (val: unknown, fallback: number) =>
      typeof val === 'number' && Number.isFinite(val) ? val : fallback;

    this.db
      .prepare(
        `UPDATE models SET
          model_name = ?, display_name = ?, input_cost_per_1m = ?, output_cost_per_1m = ?,
          context_window = ?, speed_score = ?, capability_score = ?, supports_tools = ?,
          supports_streaming = ?, classes = ?, enabled = ?
         WHERE id = ?`,
      )
      .run(
        patch.modelName ?? existing.modelName,
        patch.displayName ?? existing.displayName,
        Math.max(0, finiteOr(patch.inputCostPer1M, existing.inputCostPer1M)),
        Math.max(0, finiteOr(patch.outputCostPer1M, existing.outputCostPer1M)),
        Math.max(1024, Math.trunc(finiteOr(patch.contextWindow, existing.contextWindow))),
        Math.min(100, Math.max(1, Math.trunc(finiteOr(patch.speedScore, existing.speedScore)))),
        Math.min(100, Math.max(1, Math.trunc(finiteOr(patch.capabilityScore, existing.capabilityScore)))),
        (patch.supportsTools ?? existing.supportsTools) ? 1 : 0,
        (patch.supportsStreaming ?? existing.supportsStreaming) ? 1 : 0,
        JSON.stringify(patch.classes ?? existing.classes),
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        id,
      );
    return this.listModels().find((m) => m.id === id) ?? null;
  }

  deleteModel(id: string): boolean {
    return this.db.prepare('DELETE FROM models WHERE id = ?').run(id).changes > 0;
  }

  // ---- Encrypted API Keys ----
  private mapKeyRow(r: Record<string, unknown>): ApiKeyRecord {
    return {
      id: String(r.id),
      providerId: String(r.provider_id),
      label: String(r.label),
      maskedKey: String(r.masked_key),
      useEnvSecret: Boolean(r.use_env_secret),
      envVarName: r.env_var_name ? String(r.env_var_name) : null,
      weight: Number(r.weight),
      rpmLimit: Number(r.rpm_limit),
      tpmLimit: Number(r.tpm_limit),
      enabled: Boolean(r.enabled),
      status: String(r.status) as KeyHealthStatus,
      consecutiveFailures: Number(r.consecutive_failures),
      circuitOpenUntil: r.circuit_open_until ? String(r.circuit_open_until) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
      avgLatencyMs: Number(r.avg_latency_ms),
      totalRequests: Number(r.total_requests),
      totalErrors: Number(r.total_errors),
      totalTokens: Number(r.total_tokens),
      totalCostUsd: Number(r.total_cost_usd),
      createdAt: String(r.created_at),
    };
  }

  listApiKeys(providerId?: string): ApiKeyRecord[] {
    const rows = (
      providerId
        ? this.db.prepare('SELECT * FROM api_keys WHERE provider_id = ? ORDER BY created_at ASC').all(providerId)
        : this.db.prepare('SELECT * FROM api_keys ORDER BY provider_id ASC, created_at ASC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapKeyRow(r));
  }

  getApiKeyWithSecret(id: string): ApiKeyWithSecret | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const base = this.mapKeyRow(row);
    let decryptedKey = '';
    if (base.useEnvSecret && base.envVarName) {
      decryptedKey = process.env[base.envVarName] || '';
    } else if (row.encrypted_key) {
      try {
        decryptedKey = decryptSecret(String(row.encrypted_key), this.aesKey);
      } catch {
        decryptedKey = '';
      }
    }
    return { ...base, decryptedKey };
  }

  createApiKey(input: {
    providerId: string;
    label: string;
    rawKey: string;
    weight?: number;
    rpmLimit?: number;
    tpmLimit?: number;
  }): ApiKeyRecord {
    const id = `key_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const encrypted = encryptSecret(input.rawKey.trim(), this.aesKey);
    const masked = maskApiKey(input.rawKey);
    const weight = typeof input.weight === 'number' && Number.isFinite(input.weight) ? input.weight : 1;
    const rpmLimit = typeof input.rpmLimit === 'number' && Number.isFinite(input.rpmLimit) ? input.rpmLimit : 60;
    const tpmLimit = typeof input.tpmLimit === 'number' && Number.isFinite(input.tpmLimit) ? input.tpmLimit : 100000;

    this.db
      .prepare(
        `INSERT INTO api_keys (
          id, provider_id, label, encrypted_key, masked_key, use_env_secret, env_var_name,
          weight, rpm_limit, tpm_limit, enabled, status, created_at
        ) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, 1, 'available', ?)`,
      )
      .run(
        id,
        input.providerId,
        input.label.trim(),
        encrypted,
        masked,
        Math.max(1, Math.trunc(weight)),
        Math.max(1, Math.trunc(rpmLimit)),
        Math.max(1000, Math.trunc(tpmLimit)),
        now,
      );
    return this.listApiKeys().find((k) => k.id === id)!;
  }

  updateApiKey(
    id: string,
    patch: Partial<{
      label: string;
      rawKey: string;
      weight: number;
      rpmLimit: number;
      tpmLimit: number;
      enabled: boolean;
    }>,
  ): ApiKeyRecord | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const existing = this.mapKeyRow(row);
    let encryptedKey = String(row.encrypted_key || '');
    let maskedKey = existing.maskedKey;
    const replacedRawKey = Boolean(patch.rawKey && patch.rawKey.trim().length > 0 && !existing.useEnvSecret);
    if (replacedRawKey && patch.rawKey) {
      encryptedKey = encryptSecret(patch.rawKey.trim(), this.aesKey);
      maskedKey = maskApiKey(patch.rawKey);
    }

    const weight = typeof patch.weight === 'number' && Number.isFinite(patch.weight) ? patch.weight : existing.weight;
    const rpmLimit = typeof patch.rpmLimit === 'number' && Number.isFinite(patch.rpmLimit) ? patch.rpmLimit : existing.rpmLimit;
    const tpmLimit = typeof patch.tpmLimit === 'number' && Number.isFinite(patch.tpmLimit) ? patch.tpmLimit : existing.tpmLimit;

    this.db
      .prepare(
        `UPDATE api_keys SET
          label = ?, encrypted_key = ?, masked_key = ?, weight = ?, rpm_limit = ?, tpm_limit = ?, enabled = ?,
          status = ?, consecutive_failures = ?, circuit_open_until = ?, last_error = ?
         WHERE id = ?`,
      )
      .run(
        patch.label ?? existing.label,
        encryptedKey,
        maskedKey,
        Math.max(1, Math.trunc(weight)),
        Math.max(1, Math.trunc(rpmLimit)),
        Math.max(1000, Math.trunc(tpmLimit)),
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        replacedRawKey ? 'available' : existing.status,
        replacedRawKey ? 0 : existing.consecutiveFailures,
        replacedRawKey ? null : existing.circuitOpenUntil,
        replacedRawKey ? null : existing.lastError,
        id,
      );
    return this.listApiKeys().find((k) => k.id === id) ?? null;
  }

  deleteApiKey(id: string): boolean {
    return this.db.prepare('DELETE FROM api_keys WHERE id = ?').run(id).changes > 0;
  }

  recordKeyOutcome(params: {
    keyId: string;
    success: boolean;
    latencyMs: number;
    tokens: number;
    costUsd: number;
    status: KeyHealthStatus;
    consecutiveFailures: number;
    circuitOpenUntil: string | null;
    lastError: string | null;
  }) {
    const row = this.db.prepare('SELECT avg_latency_ms, total_requests FROM api_keys WHERE id = ?').get(params.keyId) as
      | { avg_latency_ms: number; total_requests: number }
      | undefined;
    if (!row) return;
    const prevAvg = Number(row.avg_latency_ms || 0);
    const nextAvg =
      prevAvg === 0 ? params.latencyMs : Math.round(prevAvg * 0.75 + params.latencyMs * 0.25);

    this.db
      .prepare(
        `UPDATE api_keys SET
          status = ?,
          consecutive_failures = ?,
          circuit_open_until = ?,
          last_error = ?,
          last_checked_at = ?,
          avg_latency_ms = ?,
          total_requests = total_requests + 1,
          total_errors = total_errors + ?,
          total_tokens = total_tokens + ?,
          total_cost_usd = total_cost_usd + ?
         WHERE id = ?`,
      )
      .run(
        params.status,
        params.consecutiveFailures,
        params.circuitOpenUntil,
        params.lastError,
        new Date().toISOString(),
        nextAvg,
        params.success ? 0 : 1,
        params.tokens,
        params.costUsd,
        params.keyId,
      );
  }

  updateKeyHealth(
    keyId: string,
    status: KeyHealthStatus,
    consecutiveFailures: number,
    circuitOpenUntil: string | null,
    lastError: string | null,
    latencyMs?: number,
  ) {
    if (typeof latencyMs === 'number') {
      this.db
        .prepare(
          `UPDATE api_keys SET status = ?, consecutive_failures = ?, circuit_open_until = ?, last_error = ?, last_checked_at = ?, avg_latency_ms = ? WHERE id = ?`,
        )
        .run(status, consecutiveFailures, circuitOpenUntil, lastError, new Date().toISOString(), latencyMs, keyId);
    } else {
      this.db
        .prepare(
          `UPDATE api_keys SET status = ?, consecutive_failures = ?, circuit_open_until = ?, last_error = ?, last_checked_at = ? WHERE id = ?`,
        )
        .run(status, consecutiveFailures, circuitOpenUntil, lastError, new Date().toISOString(), keyId);
    }
  }

  // ---- Routing Config ----
  getRoutingConfig(): RoutingConfig {
    const row = this.db.prepare('SELECT config_json FROM routing_config WHERE id = 1').get() as {
      config_json: string;
    };
    return JSON.parse(row.config_json) as RoutingConfig;
  }

  saveRoutingConfig(config: RoutingConfig): RoutingConfig {
    this.db
      .prepare('UPDATE routing_config SET config_json = ?, updated_at = ? WHERE id = 1')
      .run(JSON.stringify(config), new Date().toISOString());
    return this.getRoutingConfig();
  }

  // ---- Request Logs & Analytics ----
  insertRequestLog(log: RequestLogRecord) {
    this.db
      .prepare(
        `INSERT INTO request_logs (
          id, timestamp, requested_model, resolved_model, provider_id, provider_name,
          key_id, key_label, strategy, status, http_status, error_category, error_message,
          prompt_tokens, completion_tokens, total_tokens, cost_usd, latency_ms,
          streamed, cache_hit, attempt_count, attempts_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        log.id,
        log.timestamp,
        log.requestedModel,
        log.resolvedModel,
        log.providerId,
        log.providerName,
        log.keyId,
        log.keyLabel,
        log.strategy,
        log.status,
        log.httpStatus,
        log.errorCategory,
        log.errorMessage,
        log.promptTokens,
        log.completionTokens,
        log.totalTokens,
        log.costUsd,
        log.latencyMs,
        log.streamed ? 1 : 0,
        log.cacheHit ? 1 : 0,
        log.attemptCount,
        JSON.stringify(log.attempts),
      );
  }

  listRequestLogs(limit = 100): RequestLogRecord[] {
    const safeLimit = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.floor(limit))) : 100;
    const rows = this.db
      .prepare('SELECT * FROM request_logs ORDER BY timestamp DESC LIMIT ?')
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      timestamp: String(r.timestamp),
      requestedModel: String(r.requested_model),
      resolvedModel: String(r.resolved_model),
      providerId: String(r.provider_id),
      providerName: String(r.provider_name),
      keyId: String(r.key_id),
      keyLabel: String(r.key_label),
      strategy: String(r.strategy) as RoutingStrategy,
      status: String(r.status) as 'success' | 'error',
      httpStatus: Number(r.http_status),
      errorCategory: r.error_category ? String(r.error_category) : null,
      errorMessage: r.error_message ? String(r.error_message) : null,
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      totalTokens: Number(r.total_tokens),
      costUsd: Number(r.cost_usd),
      latencyMs: Number(r.latency_ms),
      streamed: Boolean(r.streamed),
      cacheHit: Boolean(r.cache_hit),
      attemptCount: Number(r.attempt_count),
      attempts: JSON.parse(String(r.attempts_json || '[]')) as RouteAttemptLog[],
    }));
  }

  clearRequestLogs() {
    this.db.prepare('DELETE FROM request_logs').run();
  }

  // ---- Response Cache ----
  getCachedResponse(cacheKey: string): string | null {
    const now = Date.now();
    const row = this.db
      .prepare('SELECT response_json, expires_at FROM response_cache WHERE cache_key = ?')
      .get(cacheKey) as { response_json: string; expires_at: number } | undefined;
    if (!row) return null;
    if (row.expires_at < now) {
      this.db.prepare('DELETE FROM response_cache WHERE cache_key = ?').run(cacheKey);
      return null;
    }
    this.db.prepare('UPDATE response_cache SET hit_count = hit_count + 1 WHERE cache_key = ?').run(cacheKey);
    return row.response_json;
  }

  setCachedResponse(cacheKey: string, responseJson: string, ttlSec: number) {
    const now = Date.now();
    const expiresAt = now + ttlSec * 1000;
    this.db
      .prepare(
        `INSERT INTO response_cache (cache_key, response_json, created_at, expires_at, hit_count)
         VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, created_at = excluded.created_at, expires_at = excluded.expires_at`,
      )
      .run(cacheKey, responseJson, now, expiresAt);
  }

  clearCache(): number {
    return this.db.prepare('DELETE FROM response_cache').run().changes;
  }

  getCacheStats(): { entries: number; totalHits: number } {
    const now = Date.now();
    this.db.prepare('DELETE FROM response_cache WHERE expires_at < ?').run(now);
    const row = this.db
      .prepare('SELECT COUNT(*) as entries, COALESCE(SUM(hit_count), 0) as hits FROM response_cache')
      .get() as { entries: number; hits: number };
    return { entries: Number(row.entries), totalHits: Number(row.hits) };
  }

  // ---- Gateway Auth Keys ----
  listGatewayAuthKeys(): GatewayAuthKeyRecord[] {
    const rows = this.db
      .prepare('SELECT id, label, prefix, enabled, last_used_at, created_at FROM gateway_auth_keys ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      label: String(r.label),
      prefix: String(r.prefix),
      enabled: Boolean(r.enabled),
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      createdAt: String(r.created_at),
    }));
  }

  createGatewayAuthKey(label: string): { record: GatewayAuthKeyRecord; rawToken: string } {
    const id = `gw_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const { rawToken, prefix, salt, hash } = generateGatewayToken();
    this.db
      .prepare(
        `INSERT INTO gateway_auth_keys (id, label, prefix, salt, key_hash, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(id, label.trim() || 'External Client Key', prefix, salt, hash, now);
    const record = this.listGatewayAuthKeys().find((k) => k.id === id)!;
    return { record, rawToken };
  }

  revokeGatewayAuthKey(id: string): boolean {
    return this.db.prepare('DELETE FROM gateway_auth_keys WHERE id = ?').run(id).changes > 0;
  }

  verifyGatewayBearer(rawToken: string): boolean {
    if (!rawToken || !rawToken.startsWith('orl_')) return false;
    const prefix = rawToken.slice(0, 10);
    const rows = this.db
      .prepare('SELECT id, salt, key_hash FROM gateway_auth_keys WHERE prefix = ? AND enabled = 1')
      .all(prefix) as Array<{ id: string; salt: string; key_hash: string }>;
    for (const row of rows) {
      if (verifyGatewayToken(rawToken, row.salt, row.key_hash)) {
        this.db
          .prepare('UPDATE gateway_auth_keys SET last_used_at = ? WHERE id = ?')
          .run(new Date().toISOString(), row.id);
        return true;
      }
    }
    return false;
  }

  // ---- Custom Agent Tools ----
  listCustomTools(): CustomToolRecord[] {
    const rows = this.db.prepare('SELECT * FROM custom_tools ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      parametersSchema: JSON.parse(String(r.parameters_schema || '{}')),
      mode: String(r.mode) as 'webhook' | 'template',
      webhookUrl: r.webhook_url ? String(r.webhook_url) : null,
      webhookMethod: String(r.webhook_method || 'POST'),
      webhookHeaders: JSON.parse(String(r.webhook_headers || '{}')),
      templateOutput: r.template_output ? String(r.template_output) : null,
      enabled: Boolean(r.enabled),
      createdAt: String(r.created_at),
    }));
  }

  createCustomTool(input: {
    name: string;
    description: string;
    parametersSchema: Record<string, unknown>;
    mode: 'webhook' | 'template';
    webhookUrl?: string | null;
    webhookMethod?: string;
    webhookHeaders?: Record<string, string>;
    templateOutput?: string | null;
  }): CustomToolRecord {
    const id = `tool_${crypto.randomBytes(6).toString('hex')}`;
    const safeName = input.name.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO custom_tools (
          id, name, description, parameters_schema, mode, webhook_url, webhook_method, webhook_headers, template_output, enabled, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        id,
        safeName,
        input.description.trim(),
        JSON.stringify(input.parametersSchema),
        input.mode,
        input.webhookUrl ?? null,
        input.webhookMethod ?? 'POST',
        JSON.stringify(input.webhookHeaders ?? {}),
        input.templateOutput ?? null,
        now,
      );
    return this.listCustomTools().find((t) => t.id === id)!;
  }

  deleteCustomTool(id: string): boolean {
    return this.db.prepare('DELETE FROM custom_tools WHERE id = ?').run(id).changes > 0;
  }

  // ---- Custom Sub-Agents ----
  listSubAgents(): SubAgentConfig[] {
    const rows = this.db.prepare('SELECT * FROM custom_subagents ORDER BY created_at ASC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      role: String(r.role),
      modelName: r.model_name ? String(r.model_name) : null,
      modelClass: String(r.model_class || 'balanced') as ModelClassId,
      instructions: String(r.instructions || ''),
      createdAt: String(r.created_at),
    }));
  }

  getSubAgent(id: string): SubAgentConfig | null {
    return this.listSubAgents().find((s) => s.id === id) ?? null;
  }

  createSubAgent(input: {
    name: string;
    role: string;
    modelName?: string | null;
    modelClass?: ModelClassId;
    instructions?: string;
  }): SubAgentConfig {
    const id = `sa_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const name = input.name.trim() || 'Custom Sub-Agent';
    const role = input.role.trim() || 'Specialist';
    const modelName = input.modelName && input.modelName.trim() ? input.modelName.trim() : null;
    const modelClass: ModelClassId = input.modelClass || 'balanced';
    const instructions = input.instructions?.trim() || '';
    this.db
      .prepare(
        `INSERT INTO custom_subagents (id, name, role, model_name, model_class, instructions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, role, modelName, modelClass, instructions, now);
    return this.getSubAgent(id)!;
  }

  updateSubAgent(
    id: string,
    patch: Partial<{
      name: string;
      role: string;
      modelName: string | null;
      modelClass: ModelClassId;
      instructions: string;
    }>,
  ): SubAgentConfig | null {
    const existing = this.getSubAgent(id);
    if (!existing) return null;
    const nextModelName =
      patch.modelName === undefined ? existing.modelName : patch.modelName ? String(patch.modelName).trim() : null;
    this.db
      .prepare(
        `UPDATE custom_subagents SET name = ?, role = ?, model_name = ?, model_class = ?, instructions = ? WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
        patch.role !== undefined ? patch.role.trim() || existing.role : existing.role,
        nextModelName,
        patch.modelClass ?? existing.modelClass,
        patch.instructions !== undefined ? patch.instructions.trim() : existing.instructions,
        id,
      );
    return this.getSubAgent(id);
  }

  deleteSubAgent(id: string): boolean {
    const res = this.db.prepare('DELETE FROM custom_subagents WHERE id = ?').run(id);
    if (res.changes === 0) return false;
    const sessions = this.listAgentSessions();
    for (const s of sessions) {
      if (s.selectedSubagentIds && s.selectedSubagentIds.includes(id)) {
        this.updateAgentSession(s.id, {
          selectedSubagentIds: s.selectedSubagentIds.filter((sid) => sid !== id),
        });
      }
    }
    return true;
  }

  // ---- Agent Sessions & Messages ----
  listAgentSessions(): AgentSessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_sessions ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      systemPrompt: String(r.system_prompt),
      plannerClass: String(r.planner_class) as ModelClassId,
      executionClass: String(r.execution_class) as ModelClassId,
      preferredModel: r.preferred_model ? String(r.preferred_model) : null,
      orchestratorMode: (r.orchestrator_mode ? String(r.orchestrator_mode) : 'auto') as OrchestratorMode,
      selectedSubagentIds: JSON.parse(String(r.selected_subagent_ids || '[]')) as string[],
      strategy: String(r.strategy) as RoutingStrategy,
      enabledTools: JSON.parse(String(r.enabled_tools || '[]')),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getAgentSession(id: string): AgentSessionRecord | null {
    return this.listAgentSessions().find((s) => s.id === id) ?? null;
  }

  createAgentSession(input?: Partial<Omit<AgentSessionRecord, 'id' | 'createdAt' | 'updatedAt'>>): AgentSessionRecord {
    const id = `sess_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const defaultTools = [
      'mdn_docs_search', 'github_latest_release',
      'github_issue_search', 'github_read_file', 'stackoverflow_search', 'stackoverflow_answer',
      'pypi_package_info', 'osv_dependency_check',
      'github_repo_search',
      'npm_package_info',
      'wikipedia_search',
      'crossref_paper_search',
      'math_evaluate',
      'web_fetch_extract',
      'router_health_inspector',
      'http_webhook_call',
      'json_validate_format',
    ];
    this.db
      .prepare(
        `INSERT INTO agent_sessions (
          id, title, system_prompt, planner_class, execution_class, preferred_model, orchestrator_mode, selected_subagent_ids, strategy, enabled_tools, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input?.title?.trim() || 'New Agent Session',
        input?.systemPrompt ||
          'You are OmniRoute Agent, a multi-step engineering assistant running through OmniRoute-Lite. Use tools when helpful and present crisp, verified answers.',
        input?.plannerClass || 'balanced',
        input?.executionClass || 'fast-small',
        input?.preferredModel ? String(input.preferredModel).trim() : null,
        input?.orchestratorMode || 'auto',
        JSON.stringify(Array.isArray(input?.selectedSubagentIds) ? input.selectedSubagentIds : []),
        input?.strategy || 'fastest',
        JSON.stringify(input?.enabledTools ?? defaultTools),
        now,
        now,
      );
    return this.getAgentSession(id)!;
  }

  updateAgentSession(
    id: string,
    patch: Partial<Omit<AgentSessionRecord, 'id' | 'createdAt' | 'updatedAt'>>,
  ): AgentSessionRecord | null {
    const existing = this.getAgentSession(id);
    if (!existing) return null;
    const nextPreferredModel =
      patch.preferredModel === undefined
        ? existing.preferredModel ?? null
        : patch.preferredModel
          ? String(patch.preferredModel).trim()
          : null;
    const nextOrchMode = patch.orchestratorMode ?? existing.orchestratorMode ?? 'auto';
    const nextSelectedSubagentIds =
      patch.selectedSubagentIds !== undefined ? patch.selectedSubagentIds : (existing.selectedSubagentIds ?? []);
    this.db
      .prepare(
        `UPDATE agent_sessions SET
          title = ?, system_prompt = ?, planner_class = ?, execution_class = ?, preferred_model = ?, orchestrator_mode = ?, selected_subagent_ids = ?, strategy = ?, enabled_tools = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? existing.title,
        patch.systemPrompt ?? existing.systemPrompt,
        patch.plannerClass ?? existing.plannerClass,
        patch.executionClass ?? existing.executionClass,
        nextPreferredModel,
        nextOrchMode,
        JSON.stringify(nextSelectedSubagentIds),
        patch.strategy ?? existing.strategy,
        JSON.stringify(patch.enabledTools ?? existing.enabledTools),
        new Date().toISOString(),
        id,
      );
    return this.getAgentSession(id);
  }

  deleteAgentSession(id: string): boolean {
    return this.db.prepare('DELETE FROM agent_sessions WHERE id = ?').run(id).changes > 0;
  }

  listAgentMessages(sessionId: string): AgentMessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      role: String(r.role) as 'user' | 'assistant',
      content: String(r.content),
      traces: JSON.parse(String(r.traces_json || '[]')) as AgentStepTrace[],
      createdAt: String(r.created_at),
    }));
  }

  addAgentMessage(sessionId: string, role: 'user' | 'assistant', content: string, traces: AgentStepTrace[] = []): AgentMessageRecord {
    const id = `msg_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_messages (id, session_id, role, content, traces_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sessionId, role, content, JSON.stringify(traces), now);
    this.db.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    return { id, sessionId, role, content, traces, createdAt: now };
  }

  replaceAgentReply(sessionId: string, id: string, content: string, traces: AgentStepTrace[]): AgentMessageRecord {
    const existing = this.listAgentMessages(sessionId).find((m) => m.id === id && m.role === 'assistant');
    if (!existing) throw new Error('Response not found');
    const changed = this.db.prepare('UPDATE agent_messages SET content = ?, traces_json = ? WHERE id = ? AND session_id = ? AND role = ?')
      .run(content, JSON.stringify(traces), id, sessionId, 'assistant');
    if (!changed.changes) throw new Error('Response not found');
    return { ...existing, content, traces };
  }

  clearAgentMessages(sessionId: string) {
    this.db.prepare('DELETE FROM agent_messages WHERE session_id = ?').run(sessionId);
  }
}

export const db = new OmniRouteDB();
