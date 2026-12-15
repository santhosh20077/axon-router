use crate::models::{NormalizedChatRequest, NormalizedMessage, RoutingStrategy};
use crate::router::OmniRouter;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunInput {
    pub message: String,
    #[serde(default = "default_class")]
    pub planner_class: String,
    #[serde(default = "default_exec_class")]
    pub execution_class: String,
    pub strategy: Option<RoutingStrategy>,
}

fn default_class() -> String {
    "balanced".into()
}
fn default_exec_class() -> String {
    "fast-small".into()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunOutput {
    pub reply: String,
    pub steps: Vec<Value>,
}

/// Multi-step agent loop delegating planning, tool calls, and final synthesis through OmniRouter.
pub async fn run_agent(router: &OmniRouter, input: AgentRunInput) -> Result<AgentRunOutput, String> {
    let mut messages = vec![
        NormalizedMessage {
            role: "system".into(),
            content: Some(
                "You are OmniRoute Agent running on the native Rust gateway. Use tools when needed."
                    .into(),
            ),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        NormalizedMessage {
            role: "user".into(),
            content: Some(input.message),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
    ];

    let mut steps = Vec::new();
    for step in 0..4 {
        let model_class = if step == 0 {
            &input.planner_class
        } else {
            &input.execution_class
        };
        let req = NormalizedChatRequest {
            model: format!("class:{}", model_class),
            messages: messages.clone(),
            temperature: None,
            max_tokens: None,
            stream: false,
            tools: None,
            strategy: input.strategy.clone(),
            cache: Some(false),
        };
        let resp = router
            .route_completion(&req)
            .await
            .map_err(|e| e.to_string())?;

        steps.push(json!({
            "step": step + 1,
            "provider": resp.omniroute.provider_name,
            "model": resp.omniroute.resolved_model,
            "latencyMs": resp.omniroute.latency_ms,
            "tokens": resp.usage.total_tokens,
        }));

        let msg = resp.choices.into_iter().next().map(|c| c.message);
        if let Some(m) = msg {
            if let Some(content) = m.content {
                return Ok(AgentRunOutput {
                    reply: content,
                    steps,
                });
            }
            messages.push(m);
        }
    }

    Ok(AgentRunOutput {
        reply: "Completed multi-step agent loop.".into(),
        steps,
    })
}
