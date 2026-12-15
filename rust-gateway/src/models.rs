use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderType {
    Groq,
    NvidiaNim,
    Sandbase,
    GoogleGemini,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RoutingStrategy {
    Cheapest,
    Fastest,
    MostCapable,
    RoundRobin,
    Weighted,
    ManualPriority,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRecord {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub provider_type: ProviderType,
    pub base_url: String,
    pub custom_headers: HashMap<String, String>,
    pub enabled: bool,
    pub priority: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogEntry {
    pub id: String,
    pub provider_id: String,
    pub model_name: String,
    pub display_name: String,
    #[serde(rename = "inputCostPer1M")]
    pub input_cost_per_1m: f64,
    #[serde(rename = "outputCostPer1M")]
    pub output_cost_per_1m: f64,
    pub context_window: u32,
    pub speed_score: u32,
    pub capability_score: u32,
    pub supports_tools: bool,
    pub supports_streaming: bool,
    pub classes: Vec<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyRecord {
    pub id: String,
    pub provider_id: String,
    pub label: String,
    pub masked_key: String,
    pub use_env_secret: bool,
    pub env_var_name: Option<String>,
    pub weight: u32,
    pub rpm_limit: u32,
    pub tpm_limit: u64,
    pub enabled: bool,
    pub status: String,
    pub consecutive_failures: u32,
    pub circuit_open_until: Option<String>,
    pub avg_latency_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingConfig {
    pub global_strategy: RoutingStrategy,
    pub rate_limit_guard_percent: u32,
    pub max_retries: usize,
    pub base_backoff_ms: u64,
    pub request_timeout_ms: u64,
    pub circuit_failure_threshold: u32,
    pub circuit_cooldown_sec: u64,
    pub cache_enabled: bool,
    pub cache_ttl_sec: u64,
    pub enforce_gateway_auth: bool,
    pub fallback_chains: HashMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizedMessage {
    pub role: String,
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<NormalizedToolCall>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizedToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub call_type: String,
    pub function: ToolCallFunction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallFunction {
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizedChatRequest {
    #[serde(default = "default_model")]
    pub model: String,
    pub messages: Vec<NormalizedMessage>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub stream: bool,
    pub tools: Option<Vec<serde_json::Value>>,
    pub strategy: Option<RoutingStrategy>,
    pub cache: Option<bool>,
}

fn default_model() -> String {
    "class:balanced".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NormalizedUsage {
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub total_tokens: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteAttemptLog {
    pub provider_id: String,
    pub provider_name: String,
    pub key_id: String,
    pub key_label: String,
    pub model_name: String,
    pub status: String,
    pub http_status: Option<u16>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizedChatResponse {
    pub id: String,
    pub object: String,
    pub created: i64,
    pub model: String,
    pub choices: Vec<ChatChoice>,
    pub usage: NormalizedUsage,
    pub omniroute: OmniRouteMeta,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatChoice {
    pub index: u32,
    pub message: NormalizedMessage,
    pub finish_reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmniRouteMeta {
    pub provider_id: String,
    pub provider_name: String,
    pub key_id: String,
    pub key_label: String,
    pub resolved_model: String,
    pub strategy_used: RoutingStrategy,
    pub latency_ms: u64,
    pub cost_usd: f64,
    pub cache_hit: bool,
    pub attempts: Vec<RouteAttemptLog>,
}
