# OmniRoute-Lite — Native Rust Gateway Engine (`omniroute-rs`)

A schema-identical native Rust implementation of OmniRoute-Lite built on **Axum**, **Tokio**, **Reqwest**, **Rusqlite**, **AES-256-GCM**, and **DashMap**.

## Architecture Parity
- **Shared SQLite Vault**: Uses the exact same SQLite schema (`providers`, `models`, `api_keys`, `routing_config`, `request_logs`, `response_cache`, `gateway_auth_keys`, `agent_sessions`) and AES-256-GCM `v1:<iv>:<ciphertext>:<tag>` key envelope as the AI Studio preview server.
- **OpenAI-Compatible Gateway**: Exposes `POST /v1/chat/completions` (JSON + SSE streaming) and `GET /v1/models`.
- **Routing Core**: Lock-free `DashMap` rolling 60s RPM/TPM guard, 3-state circuit breaker (`Closed -> Open -> Half-Open`), weighted/round-robin key pooling, exponential backoff failover, and exact-match response caching.
- **Trait-Based Provider Adapters**: `LlmProviderAdapter` trait with `OpenAiCompatAdapter` (Groq, NVIDIA NIM, SandBase, Custom) and `GoogleGeminiAdapter`.
- **Multi-Step Agent Runtime**: Built-in safe tool registry + graceful prompt JSON fallback for models without native function calling.

## Quick Start
```bash
export GEMINI_API_KEY="your-gemini-key"
export OMNIROUTE_MASTER_KEY="your-32-byte-secret-passphrase"
cargo run --release
```

## Docker Build
```bash
docker build -t omniroute-rs .
docker run -p 3000:3000 -e GEMINI_API_KEY -e OMNIROUTE_MASTER_KEY omniroute-rs
```
