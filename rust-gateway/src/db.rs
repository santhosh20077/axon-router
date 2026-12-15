use crate::crypto::{decrypt_secret, derive_aes_key, encrypt_secret, mask_api_key};
use crate::models::{ApiKeyRecord, ModelCatalogEntry, ProviderRecord, ProviderType, RoutingConfig};
use chrono::Utc;
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[derive(Clone)]
pub struct OmniRouteDb {
    conn: Arc<Mutex<Connection>>,
    aes_key: [u8; 32],
}

impl OmniRouteDb {
    pub fn open(path: &str) -> rusqlite::Result<Self> {
        if let Some(parent) = Path::new(path).parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        Self::init_schema(&conn)?;

        let seed = Self::get_or_create_seed(&conn)?;
        let aes_key = derive_aes_key(&seed);

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            aes_key,
        })
    }

    fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS providers (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, base_url TEXT NOT NULL,
                custom_headers TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1,
                priority INTEGER NOT NULL DEFAULT 10, is_built_in INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS models (
                id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model_name TEXT NOT NULL,
                display_name TEXT NOT NULL, input_cost_per_1m REAL NOT NULL DEFAULT 0,
                output_cost_per_1m REAL NOT NULL DEFAULT 0, context_window INTEGER NOT NULL DEFAULT 32768,
                speed_score INTEGER NOT NULL DEFAULT 50, capability_score INTEGER NOT NULL DEFAULT 50,
                supports_tools INTEGER NOT NULL DEFAULT 1, supports_streaming INTEGER NOT NULL DEFAULT 1,
                classes TEXT NOT NULL DEFAULT '[\"balanced\"]', enabled INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE IF NOT EXISTS api_keys (
                id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, label TEXT NOT NULL,
                encrypted_key TEXT NOT NULL DEFAULT '', masked_key TEXT NOT NULL,
                use_env_secret INTEGER NOT NULL DEFAULT 0, env_var_name TEXT,
                weight INTEGER NOT NULL DEFAULT 1, rpm_limit INTEGER NOT NULL DEFAULT 60,
                tpm_limit INTEGER NOT NULL DEFAULT 100000, enabled INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'available', consecutive_failures INTEGER NOT NULL DEFAULT 0,
                circuit_open_until TEXT, last_error TEXT, last_checked_at TEXT,
                avg_latency_ms REAL NOT NULL DEFAULT 0, total_requests INTEGER NOT NULL DEFAULT 0,
                total_errors INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
                total_cost_usd REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS routing_config (
                id INTEGER PRIMARY KEY CHECK (id = 1), config_json TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS request_logs (
                id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, requested_model TEXT NOT NULL,
                resolved_model TEXT NOT NULL, provider_id TEXT NOT NULL, provider_name TEXT NOT NULL,
                key_id TEXT NOT NULL, key_label TEXT NOT NULL, strategy TEXT NOT NULL,
                status TEXT NOT NULL, http_status INTEGER NOT NULL, error_category TEXT,
                error_message TEXT, prompt_tokens INTEGER NOT NULL DEFAULT 0,
                completion_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
                cost_usd REAL NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0,
                streamed INTEGER NOT NULL DEFAULT 0, cache_hit INTEGER NOT NULL DEFAULT 0,
                attempt_count INTEGER NOT NULL DEFAULT 1, attempts_json TEXT NOT NULL DEFAULT '[]'
            );
            CREATE TABLE IF NOT EXISTS response_cache (
                cache_key TEXT PRIMARY KEY, response_json TEXT NOT NULL,
                created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, hit_count INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS gateway_auth_keys (
                id TEXT PRIMARY KEY, label TEXT NOT NULL, prefix TEXT NOT NULL, salt TEXT NOT NULL,
                key_hash TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_used_at TEXT, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS custom_tools (
                id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
                parameters_schema TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'template',
                webhook_url TEXT, webhook_method TEXT NOT NULL DEFAULT 'POST',
                webhook_headers TEXT NOT NULL DEFAULT '{}', template_output TEXT,
                enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS agent_sessions (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, system_prompt TEXT NOT NULL,
                planner_class TEXT NOT NULL DEFAULT 'balanced', execution_class TEXT NOT NULL DEFAULT 'fast-small',
                strategy TEXT NOT NULL DEFAULT 'fastest', enabled_tools TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS agent_messages (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL,
                content TEXT NOT NULL, traces_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_logs_ts ON request_logs(timestamp DESC);
            CREATE INDEX IF NOT EXISTS idx_logs_provider ON request_logs(provider_id);
            ",
        )
    }

    fn get_or_create_seed(conn: &Connection) -> rusqlite::Result<String> {
        let mut stmt = conn.prepare("SELECT value FROM vault_meta WHERE key = ?1")?;
        if let Ok(existing) = stmt.query_row(params!["vault_seed"], |row| row.get::<_, String>(0)) {
            return Ok(existing);
        }
        let seed = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO vault_meta (key, value) VALUES (?1, ?2)",
            params!["vault_seed", seed],
        )?;
        Ok(seed)
    }

    pub fn list_providers(&self) -> rusqlite::Result<Vec<ProviderRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, type, base_url, custom_headers, enabled, priority FROM providers ORDER BY priority ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let ptype_str: String = r.get(2)?;
            let headers_str: String = r.get(4)?;
            Ok(ProviderRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                provider_type: serde_json::from_str(&format!("\"{}\"", ptype_str))
                    .unwrap_or(ProviderType::Custom),
                base_url: r.get(3)?,
                custom_headers: serde_json::from_str::<HashMap<String, String>>(&headers_str)
                    .unwrap_or_default(),
                enabled: r.get::<_, i32>(5)? != 0,
                priority: r.get(6)?,
            })
        })?;
        rows.collect()
    }

    pub fn list_models(&self) -> rusqlite::Result<Vec<ModelCatalogEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, provider_id, model_name, display_name, input_cost_per_1m, output_cost_per_1m,
                    context_window, speed_score, capability_score, supports_tools, supports_streaming,
                    classes, enabled
             FROM models",
        )?;
        let rows = stmt.query_map([], |r| {
            let classes_str: String = r.get(11)?;
            Ok(ModelCatalogEntry {
                id: r.get(0)?,
                provider_id: r.get(1)?,
                model_name: r.get(2)?,
                display_name: r.get(3)?,
                input_cost_per_1m: r.get(4)?,
                output_cost_per_1m: r.get(5)?,
                context_window: r.get(6)?,
                speed_score: r.get(7)?,
                capability_score: r.get(8)?,
                supports_tools: r.get::<_, i32>(9)? != 0,
                supports_streaming: r.get::<_, i32>(10)? != 0,
                classes: serde_json::from_str(&classes_str).unwrap_or_else(|_| vec!["balanced".into()]),
                enabled: r.get::<_, i32>(12)? != 0,
            })
        })?;
        rows.collect()
    }

    pub fn list_keys_with_secrets(&self) -> rusqlite::Result<Vec<(ApiKeyRecord, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, provider_id, label, encrypted_key, masked_key, use_env_secret, env_var_name,
                    weight, rpm_limit, tpm_limit, enabled, status, consecutive_failures, circuit_open_until, avg_latency_ms
             FROM api_keys WHERE enabled = 1",
        )?;
        let rows = stmt.query_map([], |r| {
            let enc: String = r.get(3)?;
            let use_env = r.get::<_, i32>(5)? != 0;
            let env_var: Option<String> = r.get(6)?;
            let secret = if use_env {
                env_var
                    .as_deref()
                    .and_then(|v| std::env::var(v).ok())
                    .unwrap_or_default()
            } else {
                decrypt_secret(&enc, &self.aes_key).unwrap_or_default()
            };
            Ok((
                ApiKeyRecord {
                    id: r.get(0)?,
                    provider_id: r.get(1)?,
                    label: r.get(2)?,
                    masked_key: r.get(4)?,
                    use_env_secret: use_env,
                    env_var_name: env_var,
                    weight: r.get(7)?,
                    rpm_limit: r.get(8)?,
                    tpm_limit: r.get(9)?,
                    enabled: r.get::<_, i32>(10)? != 0,
                    status: r.get(11)?,
                    consecutive_failures: r.get(12)?,
                    circuit_open_until: r.get(13)?,
                    avg_latency_ms: r.get(14)?,
                },
                secret,
            ))
        })?;
        rows.collect()
    }

    pub fn insert_api_key(
        &self,
        provider_id: &str,
        label: &str,
        raw_key: &str,
        weight: u32,
        rpm_limit: u32,
        tpm_limit: u64,
    ) -> Result<String, String> {
        let encrypted = encrypt_secret(raw_key.trim(), &self.aes_key).map_err(|e| e.to_string())?;
        let masked = mask_api_key(raw_key);
        let id = format!("key_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO api_keys (id, provider_id, label, encrypted_key, masked_key, use_env_secret, weight, rpm_limit, tpm_limit, enabled, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?8, 1, 'available', ?9)",
            params![id, provider_id, label.trim(), encrypted, masked, weight, rpm_limit, tpm_limit, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    }

    pub fn get_routing_config(&self) -> rusqlite::Result<RoutingConfig> {
        let conn = self.conn.lock().unwrap();
        let raw: String =
            conn.query_row("SELECT config_json FROM routing_config WHERE id = 1", [], |r| r.get(0))?;
        serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)
    }
}
