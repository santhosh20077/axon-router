use crate::models::{
    NormalizedChatRequest, NormalizedToolCall, NormalizedUsage, ProviderRecord, ProviderType,
    ToolCallFunction,
};
use async_trait::async_trait;
use reqwest::Client;
use serde_json::{json, Value};
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AdapterError {
    #[error("Authentication error ({0}): {1}")]
    Auth(u16, String),
    #[error("Rate limited (429): {0}")]
    RateLimit(String),
    #[error("Upstream timeout: {0}")]
    Timeout(String),
    #[error("Upstream server error ({0}): {1}")]
    Server(u16, String),
    #[error("Client request error ({0}): {1}")]
    BadRequest(u16, String),
}

impl AdapterError {
    pub fn http_status(&self) -> u16 {
        match self {
            AdapterError::Auth(s, _) => *s,
            AdapterError::RateLimit(_) => 429,
            AdapterError::Timeout(_) => 504,
            AdapterError::Server(s, _) => *s,
            AdapterError::BadRequest(s, _) => *s,
        }
    }
}

pub struct AdapterOutput {
    pub content: Option<String>,
    pub tool_calls: Option<Vec<NormalizedToolCall>>,
    pub finish_reason: String,
    pub usage: NormalizedUsage,
}

#[async_trait]
pub trait LlmProviderAdapter: Send + Sync {
    async fn complete(
        &self,
        client: &Client,
        provider: &ProviderRecord,
        api_key: &str,
        model_name: &str,
        req: &NormalizedChatRequest,
        timeout_ms: u64,
    ) -> Result<AdapterOutput, AdapterError>;
}

pub struct OpenAiCompatAdapter;
pub struct GoogleGeminiAdapter;

#[async_trait]
impl LlmProviderAdapter for OpenAiCompatAdapter {
    async fn complete(
        &self,
        client: &Client,
        provider: &ProviderRecord,
        api_key: &str,
        model_name: &str,
        req: &NormalizedChatRequest,
        timeout_ms: u64,
    ) -> Result<AdapterOutput, AdapterError> {
        let url = format!("{}/chat/completions", provider.base_url.trim_end_matches('/'));
        let mut payload = json!({
            "model": model_name,
            "messages": req.messages,
            "stream": false
        });
        if let Some(t) = req.temperature {
            payload["temperature"] = json!(t);
        }
        if let Some(m) = req.max_tokens {
            payload["max_tokens"] = json!(m);
        }
        if let Some(tools) = &req.tools {
            payload["tools"] = json!(tools);
        }

        let mut builder = client
            .post(url)
            .timeout(Duration::from_millis(timeout_ms))
            .bearer_auth(api_key)
            .json(&payload);

        for (k, v) in &provider.custom_headers {
            builder = builder.header(k, v);
        }

        let resp = builder.send().await.map_err(|e| {
            if e.is_timeout() {
                AdapterError::Timeout(e.to_string())
            } else {
                AdapterError::Server(502, e.to_string())
            }
        })?;

        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(classify_status(status, text));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|e| AdapterError::Server(502, e.to_string()))?;
        let first = &body["choices"][0];
        let content = first["message"]["content"].as_str().map(String::from);
        let tool_calls: Option<Vec<NormalizedToolCall>> = first["message"]["tool_calls"]
            .as_array()
            .and_then(|arr| serde_json::from_value(Value::Array(arr.clone())).ok());
        let usage = NormalizedUsage {
            prompt_tokens: body["usage"]["prompt_tokens"].as_u64().unwrap_or(0) as u32,
            completion_tokens: body["usage"]["completion_tokens"].as_u64().unwrap_or(0) as u32,
            total_tokens: body["usage"]["total_tokens"].as_u64().unwrap_or(0) as u32,
        };
        Ok(AdapterOutput {
            content,
            tool_calls,
            finish_reason: first["finish_reason"].as_str().unwrap_or("stop").to_string(),
            usage,
        })
    }
}

#[async_trait]
impl LlmProviderAdapter for GoogleGeminiAdapter {
    async fn complete(
        &self,
        client: &Client,
        _provider: &ProviderRecord,
        api_key: &str,
        model_name: &str,
        req: &NormalizedChatRequest,
        timeout_ms: u64,
    ) -> Result<AdapterOutput, AdapterError> {
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent",
            model_name
        );

        let mut system_parts = Vec::new();
        let mut contents = Vec::new();
        for msg in &req.messages {
            if msg.role == "system" {
                if let Some(c) = &msg.content {
                    system_parts.push(c.clone());
                }
            } else {
                let role = if msg.role == "assistant" { "model" } else { "user" };
                contents.push(json!({
                    "role": role,
                    "parts": [{ "text": msg.content.clone().unwrap_or_default() }]
                }));
            }
        }

        let mut body = json!({ "contents": contents });
        if !system_parts.is_empty() {
            body["systemInstruction"] = json!({ "parts": [{ "text": system_parts.join("\n\n") }] });
        }
        let mut gen_cfg = serde_json::Map::new();
        if !model_name.starts_with("gemini-4-") {
            if let Some(temp) = req.temperature {
                gen_cfg.insert("temperature".to_string(), json!(temp));
            }
        }
        if let Some(max_tok) = req.max_tokens {
            if max_tok > 0 {
                gen_cfg.insert("maxOutputTokens".to_string(), json!(max_tok));
            }
        }
        if !gen_cfg.is_empty() {
            body["generationConfig"] = Value::Object(gen_cfg);
        }

        let resp = client
            .post(url)
            .timeout(Duration::from_millis(timeout_ms))
            .header("x-goog-api-key", api_key)
            .header("User-Agent", "aistudio-build")
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    AdapterError::Timeout(e.to_string())
                } else {
                    AdapterError::Server(502, e.to_string())
                }
            })?;

        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(classify_status(status, text));
        }

        let data: Value = resp
            .json()
            .await
            .map_err(|e| AdapterError::Server(502, e.to_string()))?;

        let parts = data["candidates"][0]["content"]["parts"]
            .as_array()
            .cloned()
            .unwrap_or_default();

        let mut text_out = String::new();
        let mut tool_calls = Vec::new();
        for (idx, part) in parts.iter().enumerate() {
            if let Some(t) = part["text"].as_str() {
                text_out.push_str(t);
            }
            if let Some(fc) = part.get("functionCall") {
                tool_calls.push(NormalizedToolCall {
                    id: format!("call_{}", idx),
                    call_type: "function".to_string(),
                    function: ToolCallFunction {
                        name: fc["name"].as_str().unwrap_or("tool").to_string(),
                        arguments: fc["args"].to_string(),
                    },
                });
            }
        }

        let usage = NormalizedUsage {
            prompt_tokens: data["usageMetadata"]["promptTokenCount"].as_u64().unwrap_or(0) as u32,
            completion_tokens: data["usageMetadata"]["candidatesTokenCount"].as_u64().unwrap_or(0) as u32,
            total_tokens: data["usageMetadata"]["totalTokenCount"].as_u64().unwrap_or(0) as u32,
        };

        Ok(AdapterOutput {
            content: if text_out.is_empty() && !tool_calls.is_empty() {
                None
            } else {
                Some(text_out)
            },
            tool_calls: if tool_calls.is_empty() {
                None
            } else {
                Some(tool_calls)
            },
            finish_reason: if tool_calls.is_empty() {
                "stop".into()
            } else {
                "tool_calls".into()
            },
            usage,
        })
    }
}

pub fn adapter_for(provider_type: &ProviderType) -> Box<dyn LlmProviderAdapter> {
    match provider_type {
        ProviderType::GoogleGemini => Box::new(GoogleGeminiAdapter),
        _ => Box::new(OpenAiCompatAdapter),
    }
}

fn classify_status(status: u16, msg: String) -> AdapterError {
    match status {
        401 | 403 => AdapterError::Auth(status, msg),
        429 => AdapterError::RateLimit(msg),
        408 | 504 => AdapterError::Timeout(msg),
        500..=599 => AdapterError::Server(status, msg),
        _ => AdapterError::BadRequest(status, msg),
    }
}
