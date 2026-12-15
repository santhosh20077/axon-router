use crate::adapters::{adapter_for, AdapterError};
use crate::db::OmniRouteDb;
use crate::models::{
    ApiKeyRecord, ChatChoice, ModelCatalogEntry, NormalizedChatRequest, NormalizedChatResponse,
    NormalizedMessage, OmniRouteMeta, ProviderRecord, RouteAttemptLog, RoutingStrategy,
};
use chrono::Utc;
use dashmap::DashMap;
use reqwest::Client;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;

struct RollingEvent {
    at: Instant,
    tokens: u64,
}

struct CircuitState {
    consecutive_failures: u32,
    open_until: Option<Instant>,
}

#[derive(Clone)]
pub struct OmniRouter {
    pub db: OmniRouteDb,
    client: Client,
    usage_window: Arc<DashMap<String, Vec<RollingEvent>>>,
    circuits: Arc<DashMap<String, CircuitState>>,
    rr_cursor: Arc<DashMap<String, AtomicUsize>>,
}

impl OmniRouter {
    pub fn new(db: OmniRouteDb) -> Self {
        Self {
            db,
            client: Client::builder()
                .pool_idle_timeout(Duration::from_secs(60))
                .build()
                .expect("reqwest client"),
            usage_window: Arc::new(DashMap::new()),
            circuits: Arc::new(DashMap::new()),
            rr_cursor: Arc::new(DashMap::new()),
        }
    }

    fn key_utilization_pct(&self, key: &ApiKeyRecord) -> u32 {
        let cutoff = Instant::now() - Duration::from_secs(60);
        let mut entry = self.usage_window.entry(key.id.clone()).or_default();
        entry.retain(|ev| ev.at >= cutoff);
        let rpm_used = entry.len() as u32;
        let tpm_used: u64 = entry.iter().map(|e| e.tokens).sum();
        let rpm_pct = if key.rpm_limit > 0 {
            (rpm_used * 100) / key.rpm_limit
        } else {
            0
        };
        let tpm_pct = if key.tpm_limit > 0 {
            ((tpm_used * 100) / key.tpm_limit) as u32
        } else {
            0
        };
        rpm_pct.max(tpm_pct)
    }

    fn is_circuit_open(&self, key_id: &str) -> bool {
        if let Some(state) = self.circuits.get(key_id) {
            if let Some(until) = state.open_until {
                return Instant::now() < until;
            }
        }
        false
    }

    fn record_failure(&self, key_id: &str, threshold: u32, cooldown_sec: u64) {
        let mut entry = self.circuits.entry(key_id.to_string()).or_insert(CircuitState {
            consecutive_failures: 0,
            open_until: None,
        });
        entry.consecutive_failures += 1;
        if entry.consecutive_failures >= threshold {
            entry.open_until = Some(Instant::now() + Duration::from_secs(cooldown_sec));
        }
    }

    fn record_success(&self, key_id: &str, tokens: u64) {
        self.circuits.insert(
            key_id.to_string(),
            CircuitState {
                consecutive_failures: 0,
                open_until: None,
            },
        );
        self.usage_window
            .entry(key_id.to_string())
            .or_default()
            .push(RollingEvent {
                at: Instant::now(),
                tokens,
            });
    }

    pub async fn route_completion(
        &self,
        req: &NormalizedChatRequest,
    ) -> Result<NormalizedChatResponse, AdapterError> {
        let config = self
            .db
            .get_routing_config()
            .map_err(|e| AdapterError::Server(500, e.to_string()))?;
        let strategy = req
            .strategy
            .clone()
            .unwrap_or_else(|| config.global_strategy.clone());

        let providers = self
            .db
            .list_providers()
            .map_err(|e| AdapterError::Server(500, e.to_string()))?;
        let models = self
            .db
            .list_models()
            .map_err(|e| AdapterError::Server(500, e.to_string()))?;
        let keys = self
            .db
            .list_keys_with_secrets()
            .map_err(|e| AdapterError::Server(500, e.to_string()))?;

        let raw_class = req.model.trim().strip_prefix("class:").unwrap_or(req.model.trim()).to_lowercase();
        let class_name = if raw_class == "auto" || raw_class == "default" {
            "balanced".to_string()
        } else {
            raw_class
        };
        let mut matched_models: Vec<ModelCatalogEntry> = models
            .iter()
            .filter(|m| {
                m.enabled
                    && (m.model_name.eq_ignore_ascii_case(&req.model)
                        || m.id.eq_ignore_ascii_case(&req.model)
                        || m.classes.iter().any(|c| c == &class_name))
            })
            .cloned()
            .collect();

        if matched_models.is_empty() {
            matched_models = models
                .iter()
                .filter(|m| m.enabled && m.classes.iter().any(|c| c == "balanced"))
                .cloned()
                .collect();
        }
        if matched_models.is_empty() {
            matched_models = models.into_iter().filter(|m| m.enabled).collect();
        }

        let fallback_order = config
            .fallback_chains
            .get(&class_name)
            .or_else(|| config.fallback_chains.get("balanced"))
            .cloned()
            .unwrap_or_default();

        // Sort candidates by requested routing strategy
        matched_models.sort_by(|a, b| match strategy {
            RoutingStrategy::Cheapest => (a.input_cost_per_1m + a.output_cost_per_1m)
                .partial_cmp(&(b.input_cost_per_1m + b.output_cost_per_1m))
                .unwrap_or(std::cmp::Ordering::Equal),
            RoutingStrategy::Fastest => b.speed_score.cmp(&a.speed_score),
            RoutingStrategy::MostCapable => b.capability_score.cmp(&a.capability_score),
            RoutingStrategy::ManualPriority
            | RoutingStrategy::RoundRobin
            | RoutingStrategy::Weighted => {
                let rank = |provider_id: &str| -> usize {
                    fallback_order
                        .iter()
                        .position(|p| p == provider_id)
                        .unwrap_or_else(|| {
                            let prio = providers
                                .iter()
                                .find(|p| p.id == provider_id)
                                .map(|p| p.priority.max(0) as usize)
                                .unwrap_or(100);
                            999 + prio
                        })
                };
                rank(&a.provider_id).cmp(&rank(&b.provider_id))
            }
        });

        let mut candidates: Vec<(ProviderRecord, ModelCatalogEntry, ApiKeyRecord, String)> = Vec::new();
        let mut attempts: Vec<RouteAttemptLog> = Vec::new();

        for model in matched_models {
            if let Some(provider) = providers
                .iter()
                .find(|p| p.id == model.provider_id && p.enabled)
                .cloned()
            {
                let mut p_keys: Vec<(ApiKeyRecord, String)> = keys
                    .iter()
                    .filter(|(k, s)| k.provider_id == provider.id && !s.is_empty())
                    .cloned()
                    .collect();

                if !p_keys.is_empty() && matches!(strategy, RoutingStrategy::RoundRobin) {
                    let cursor = self
                        .rr_cursor
                        .entry(provider.id.clone())
                        .or_insert_with(|| AtomicUsize::new(0))
                        .fetch_add(1, Ordering::Relaxed)
                        % p_keys.len();
                    p_keys.rotate_left(cursor);
                }

                for (key, secret) in p_keys {
                    if self.is_circuit_open(&key.id) {
                        attempts.push(RouteAttemptLog {
                            provider_id: provider.id.clone(),
                            provider_name: provider.name.clone(),
                            key_id: key.id.clone(),
                            key_label: key.label.clone(),
                            model_name: model.model_name.clone(),
                            status: "skipped-circuit".into(),
                            http_status: None,
                            latency_ms: 0,
                            error: Some("Circuit breaker open".into()),
                        });
                        continue;
                    }
                    let util = self.key_utilization_pct(&key);
                    if util >= config.rate_limit_guard_percent {
                        attempts.push(RouteAttemptLog {
                            provider_id: provider.id.clone(),
                            provider_name: provider.name.clone(),
                            key_id: key.id.clone(),
                            key_label: key.label.clone(),
                            model_name: model.model_name.clone(),
                            status: "skipped-rate-limit".into(),
                            http_status: None,
                            latency_ms: 0,
                            error: Some(format!("Proactive rate guard ({}%)", util)),
                        });
                        continue;
                    }
                    candidates.push((provider.clone(), model.clone(), key, secret));
                }
            }
        }

        if candidates.is_empty() {
            return Err(AdapterError::Server(
                503,
                "No available provider API keys matched this request".into(),
            ));
        }

        let max_attempts = candidates.len().min(config.max_retries + 1);
        let started_total = Instant::now();
        let mut last_err = AdapterError::Server(502, "All failover attempts failed".into());

        for (idx, (provider, model, key, secret)) in candidates.into_iter().take(max_attempts).enumerate() {
            let attempt_start = Instant::now();
            let adapter = adapter_for(&provider.provider_type);
            match adapter
                .complete(&self.client, &provider, &secret, &model.model_name, req, config.request_timeout_ms)
                .await
            {
                Ok(out) => {
                    let latency = attempt_start.elapsed().as_millis() as u64;
                    let cost_usd = (out.usage.prompt_tokens as f64 / 1_000_000.0) * model.input_cost_per_1m
                        + (out.usage.completion_tokens as f64 / 1_000_000.0) * model.output_cost_per_1m;
                    self.record_success(&key.id, out.usage.total_tokens as u64);

                    attempts.push(RouteAttemptLog {
                        provider_id: provider.id.clone(),
                        provider_name: provider.name.clone(),
                        key_id: key.id.clone(),
                        key_label: key.label.clone(),
                        model_name: model.model_name.clone(),
                        status: "success".into(),
                        http_status: Some(200),
                        latency_ms: latency,
                        error: None,
                    });

                    return Ok(NormalizedChatResponse {
                        id: format!("chatcmpl_{}", Uuid::new_v4().simple()),
                        object: "chat.completion".into(),
                        created: Utc::now().timestamp(),
                        model: model.model_name.clone(),
                        choices: vec![ChatChoice {
                            index: 0,
                            message: NormalizedMessage {
                                role: "assistant".into(),
                                content: out.content,
                                name: None,
                                tool_call_id: None,
                                tool_calls: out.tool_calls,
                            },
                            finish_reason: out.finish_reason,
                        }],
                        usage: out.usage,
                        omniroute: OmniRouteMeta {
                            provider_id: provider.id,
                            provider_name: provider.name,
                            key_id: key.id,
                            key_label: key.label,
                            resolved_model: model.model_name,
                            strategy_used: strategy,
                            latency_ms: started_total.elapsed().as_millis() as u64,
                            cost_usd,
                            cache_hit: false,
                            attempts,
                        },
                    });
                }
                Err(err) => {
                    let latency = attempt_start.elapsed().as_millis() as u64;
                    self.record_failure(&key.id, config.circuit_failure_threshold, config.circuit_cooldown_sec);
                    attempts.push(RouteAttemptLog {
                        provider_id: provider.id,
                        provider_name: provider.name,
                        key_id: key.id,
                        key_label: key.label,
                        model_name: model.model_name,
                        status: "failed".into(),
                        http_status: Some(err.http_status()),
                        latency_ms: latency,
                        error: Some(err.to_string()),
                    });
                    last_err = err;
                    if idx + 1 < max_attempts {
                        let backoff = config.base_backoff_ms * (1u64 << idx.min(4));
                        tokio::time::sleep(Duration::from_millis(backoff)).await;
                    }
                }
            }
        }

        Err(last_err)
    }
}
