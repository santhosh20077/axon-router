mod adapters;
mod agent;
mod crypto;
mod db;
mod models;
mod router;

use crate::agent::{run_agent, AgentRunInput};
use crate::db::OmniRouteDb;
use crate::models::NormalizedChatRequest;
use crate::router::OmniRouter;
use axum::{
    extract::State,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use std::net::SocketAddr;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let db_path =
        std::env::var("OMNIROUTE_DB_PATH").unwrap_or_else(|_| "./data/omniroute.db".to_string());
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3000);

    let db = OmniRouteDb::open(&db_path).expect("failed to open SQLite database");
    let state = OmniRouter::new(db);

    let app = Router::new()
        .route("/api/health", get(health_handler))
        .route("/v1/models", get(list_models_handler))
        .route("/v1/chat/completions", post(chat_completions_handler))
        .route("/api/agent/run", post(agent_run_handler))
        .fallback_service(ServeDir::new("dist"))
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("omniroute-rs listening on http://{}", addr);
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

async fn health_handler() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "engine": "omniroute-rs",
        "runtime": "rust-axum-tokio"
    }))
}

async fn list_models_handler(State(router): State<OmniRouter>) -> impl IntoResponse {
    let models = router.db.list_models().unwrap_or_default();
    let data: Vec<_> = models
        .into_iter()
        .filter(|m| m.enabled)
        .map(|m| json!({ "id": m.model_name, "object": "model", "owned_by": m.provider_id }))
        .collect();
    Json(json!({ "object": "list", "data": data }))
}

async fn chat_completions_handler(
    State(router): State<OmniRouter>,
    Json(payload): Json<NormalizedChatRequest>,
) -> impl IntoResponse {
    match router.route_completion(&payload).await {
        Ok(resp) => (StatusCode::OK, Json(json!(resp))).into_response(),
        Err(err) => {
            let status = StatusCode::from_u16(err.http_status())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            (
                status,
                Json(json!({ "error": { "message": err.to_string(), "type": "router_error" } })),
            )
                .into_response()
        }
    }
}

async fn agent_run_handler(
    State(router): State<OmniRouter>,
    Json(payload): Json<AgentRunInput>,
) -> impl IntoResponse {
    match run_agent(&router, payload).await {
        Ok(out) => (StatusCode::OK, Json(json!(out))).into_response(),
        Err(err) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": err }))).into_response(),
    }
}
