import { useEffect, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Download,
  KeyRound,
  Play,
  Shield,
  Terminal,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import type {
  GatewayAuthKeyRecord,
  ModelCatalogEntry,
  ProviderRecord,
  RouteAttemptLog,
  RoutingStrategy,
  RustWorkspacePayload,
} from '../types';

interface GatewayViewProps {
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}

export function GatewayView({ onNotify }: GatewayViewProps) {
  const [subTab, setSubTab] = useState<'playground' | 'sdk' | 'rust'>('playground');

  // Playground state
  const [providers, setProviders] = useState<ProviderRecord[]>([]);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [modelTarget, setModelTarget] = useState('class:fast-small');
  const [strategy, setStrategy] = useState<RoutingStrategy>('fastest');
  const [stream, setStream] = useState(true);
  const [useCache, setUseCache] = useState(true);
  const [simulateFailProviders, setSimulateFailProviders] = useState<string[]>([]);
  const [prompt, setPrompt] = useState(
    'Explain in 4 concise bullet points how exponential backoff with a circuit breaker prevents cascading LLM outages.',
  );
  const [output, setOutput] = useState('');
  const [running, setRunning] = useState(false);
  const [meta, setMeta] = useState<{
    providerName: string;
    resolvedModel: string;
    keyLabel: string;
    latencyMs?: number;
    cacheHit?: boolean;
    costUsd?: number;
    attempts: RouteAttemptLog[];
  } | null>(null);

  // Gateway API keys
  const [enforceAuth, setEnforceAuth] = useState(false);
  const [gwKeys, setGwKeys] = useState<GatewayAuthKeyRecord[]>([]);
  const [newKeyLabel, setNewKeyLabel] = useState('');
  const [mintedToken, setMintedToken] = useState<string | null>(null);

  // Rust workspace viewer
  const [rustWorkspace, setRustWorkspace] = useState<RustWorkspacePayload | null>(null);
  const [selectedRustFile, setSelectedRustFile] = useState<string>('Cargo.toml');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';

  async function loadData() {
    try {
      const [bundle, gw, rust] = await Promise.all([
        api.getProvidersBundle(),
        api.getGatewayKeys(),
        api.getRustWorkspace(),
      ]);
      setProviders(bundle.providers);
      setModels(bundle.models);
      setEnforceAuth(gw.enforceGatewayAuth);
      setGwKeys(gw.keys);
      setRustWorkspace(rust);
      if (rust.files.length > 0 && !rust.files.some((f) => f.relativePath === selectedRustFile)) {
        setSelectedRustFile(rust.files[0].relativePath);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load gateway data', 'err');
    }
  }

  useEffect(() => {
    loadData();
  }, []);

  async function copyText(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      onNotify('Copied to clipboard');
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    } catch {
      onNotify('Clipboard write failed — copy text manually', 'err');
    }
  }

  async function handleRunCompletion() {
    if (!prompt.trim() || running) return;
    setRunning(true);
    setOutput('');
    setMeta(null);
    const started = Date.now();

    try {
      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-omniroute-strategy': strategy,
          'x-omniroute-cache': String(useCache),
          'x-omniroute-playground': 'true',
        },
        body: JSON.stringify({
          model: modelTarget,
          messages: [{ role: 'user', content: prompt }],
          stream,
          cache: useCache,
          simulate_failure_providers: simulateFailProviders,
        }),
      });

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(errJson.error?.message || `HTTP ${res.status}`);
      }

      if (stream && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const raw of lines) {
            const line = raw.trim();
            if (!line) {
              currentEvent = 'message';
              continue;
            }
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
              continue;
            }
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;
            let parsed: Record<string, any> | null = null;
            try {
              parsed = JSON.parse(payload) as Record<string, any>;
            } catch {
              // ignore partial/malformed SSE JSON frame
              continue;
            }
            if (currentEvent === 'omniroute_meta') {
              setMeta({
                providerName: parsed.providerName,
                resolvedModel: parsed.resolvedModel,
                keyLabel: parsed.keyLabel,
                attempts: parsed.attempts || [],
                latencyMs: Date.now() - started,
              });
              currentEvent = 'message';
            } else if (parsed.error?.message) {
              throw new Error(parsed.error.message);
            } else {
              const delta = parsed.choices?.[0]?.delta?.content;
              if (delta) setOutput((prev) => prev + delta);
            }
          }
        }
        setMeta((prev) => (prev ? { ...prev, latencyMs: Date.now() - started } : prev));
      } else {
        const json = await res.json();
        setOutput(json.choices?.[0]?.message?.content || '');
        if (json.omniroute) {
          setMeta({
            providerName: json.omniroute.providerName,
            resolvedModel: json.omniroute.resolvedModel,
            keyLabel: json.omniroute.keyLabel,
            latencyMs: json.omniroute.latencyMs,
            cacheHit: json.omniroute.cacheHit,
            costUsd: json.omniroute.costUsd,
            attempts: json.omniroute.attempts || [],
          });
        }
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Completion failed', 'err');
    } finally {
      setRunning(false);
    }
  }

  async function handleToggleAuth(next: boolean) {
    try {
      await api.saveRouting({ enforceGatewayAuth: next });
      setEnforceAuth(next);
      onNotify(next ? 'Gateway Bearer authentication enforced on /v1/*' : 'Gateway open locally (auth optional)');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to update auth setting', 'err');
    }
  }

  async function handleCreateGwKey(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await api.createGatewayKey(newKeyLabel || 'External App');
      setMintedToken(res.rawToken);
      setGwKeys((prev) => [res.record, ...prev]);
      setNewKeyLabel('');
      onNotify('Gateway Bearer key generated — copy it now');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to generate key', 'err');
    }
  }

  async function handleRevokeGwKey(id: string) {
    try {
      await api.revokeGatewayKey(id);
      setGwKeys((prev) => prev.filter((k) => k.id !== id));
      onNotify('Gateway key revoked');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Revoke failed', 'err');
    }
  }

  const curlSnippet = `curl ${origin}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${mintedToken || 'orl_your_gateway_key'}" \\
  -H "x-omniroute-strategy: fastest" \\
  -d '{
    "model": "class:balanced",
    "stream": true,
    "messages": [{"role": "user", "content": "Hello AXON!"}]
  }'`;

  const tsSnippet = `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${origin}/v1",
  apiKey: "${mintedToken || 'orl_your_gateway_key'}",
});

const response = await client.chat.completions.create({
  model: "class:code",
  messages: [{ role: "user", content: "Write a Rust ring buffer." }],
});`;

  const activeRustFileObj = rustWorkspace?.files.find((f) => f.relativePath === selectedRustFile);

  return (
    <div className="space-y-6">
      {/* Sub-navigation segmented control */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center p-1 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-md">
          {([
            { id: 'playground', label: 'Live /v1 Playground', icon: Terminal },
            { id: 'sdk', label: 'OpenAI SDK & Auth Keys', icon: Shield },
            { id: 'rust', label: 'Rust Engine (omniroute-rs)', icon: Code2 },
          ] as const).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => setSubTab(t.id)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  subTab === t.id ? 'bg-[var(--ui-29292f)] text-[var(--ui-fafafa)]' : 'text-[var(--ui-a1a1aa)] hover:text-[var(--ui-e4e4e7)]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        <span className="text-xs font-mono text-[var(--ui-a1a1aa)] truncate">
          Unified Endpoint: <span className="text-[var(--ui-a78bfa)]">{origin}/v1/chat/completions</span>
        </span>
      </div>

      {/* TAB 1: LIVE PLAYGROUND */}
      {subTab === 'playground' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-5 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5 space-y-4 text-xs">
            <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Dispatch Request</h3>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Model or Logical Class</label>
                <select
                  value={modelTarget}
                  onChange={(e) => setModelTarget(e.target.value)}
                  className="w-full px-2.5 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                >
                  <optgroup label="Logical Capability Classes">
                    <option value="class:fast-small">class:fast-small</option>
                    <option value="class:balanced">class:balanced</option>
                    <option value="class:reasoning-large">class:reasoning-large</option>
                    <option value="class:code">class:code</option>
                    <option value="class:tool-use">class:tool-use</option>
                  </optgroup>
                  <optgroup label="Specific Models">
                    {models.map((m) => (
                      <option key={m.id} value={m.modelName}>
                        {m.modelName}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Routing Strategy</label>
                <select
                  value={strategy}
                  onChange={(e) => setStrategy(e.target.value as RoutingStrategy)}
                  className="w-full px-2.5 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                >
                  <option value="fastest">fastest</option>
                  <option value="cheapest">cheapest</option>
                  <option value="most-capable">most-capable</option>
                  <option value="round-robin">round-robin</option>
                  <option value="weighted">weighted</option>
                  <option value="manual-priority">manual-priority</option>
                </select>
              </div>
            </div>

            <div className="flex items-center gap-5 pt-1">
              <label className="inline-flex items-center gap-2 text-[var(--ui-d4d4d8)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={stream}
                  onChange={(e) => setStream(e.target.checked)}
                  className="accent-[var(--ui-a78bfa)]"
                />
                SSE Stream
              </label>
              <label className="inline-flex items-center gap-2 text-[var(--ui-d4d4d8)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={useCache}
                  onChange={(e) => setUseCache(e.target.checked)}
                  className="accent-[var(--ui-a78bfa)]"
                />
                Allow Response Cache
              </label>
            </div>

            <div>
              <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Fault Injection (Test Automatic Failover)</label>
              <div className="flex flex-wrap gap-2">
                {providers.map((p) => {
                  const active = simulateFailProviders.includes(p.id);
                  return (
                    <button
                      type="button"
                      key={p.id}
                      onClick={() =>
                        setSimulateFailProviders((prev) =>
                          active ? prev.filter((id) => id !== p.id) : [...prev, p.id],
                        )
                      }
                      className={`px-2.5 py-1 rounded border text-[11px] transition-colors ${
                        active
                          ? 'bg-[var(--ui-ef4444)]/15 border-[var(--ui-ef4444)] text-[var(--ui-fca5a5)]'
                          : 'bg-[var(--ui-101012)] border-[var(--ui-303036)] text-[var(--ui-a1a1aa)]'
                      }`}
                    >
                      {active ? `429 Fault: ${p.name}` : p.name}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="block text-[var(--ui-a1a1aa)] mb-1.5">User Prompt</label>
              <textarea
                rows={5}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                className="w-full p-3 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
              />
            </div>

            <button
              onClick={handleRunCompletion}
              disabled={running}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white disabled:opacity-50 rounded-md transition-colors"
            >
              <Play className="w-3.5 h-3.5" />
              {running ? 'Routing Request...' : 'Send to /v1/chat/completions'}
            </button>
          </div>

          <div className="lg:col-span-7 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5 flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--ui-303036)]">
              <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Normalized Response Stream</h3>
              {meta && (
                <div className="text-xs font-mono tabular-nums text-[var(--ui-a1a1aa)]">
                  <span className="text-[var(--ui-10b981)]">{meta.providerName}</span> · {meta.resolvedModel} ·{' '}
                  {meta.cacheHit ? 'Cache Hit (2ms)' : `${meta.latencyMs ?? 0}ms`}
                  {typeof meta.costUsd === 'number' ? ` · $${meta.costUsd.toFixed(5)}` : ''}
                </div>
              )}
            </div>

            <div className="flex-1 py-4 text-sm text-[var(--ui-e4e4e7)] whitespace-pre-wrap leading-relaxed min-h-[240px]">
              {output || (
                <span className="text-xs text-[var(--ui-85858f)]">
                  Response tokens and failover metadata will appear here once dispatched.
                </span>
              )}
            </div>

            {meta && meta.attempts.length > 0 && (
              <div className="pt-3 border-t border-[var(--ui-303036)]">
                <p className="text-xs font-medium text-[var(--ui-a1a1aa)] mb-2">
                  Routing Hops ({meta.attempts.length})
                </p>
                <div className="space-y-1.5 text-xs">
                  {meta.attempts.map((a, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between gap-2 px-3 py-1.5 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded"
                    >
                      <span className="font-mono text-[var(--ui-d4d4d8)]">
                        #{idx + 1} {a.providerName} ({a.keyLabel}) → {a.modelName}
                      </span>
                      <span
                        className={`font-mono tabular-nums ${
                          a.status === 'success'
                            ? 'text-[var(--ui-10b981)]'
                            : a.status === 'failed'
                              ? 'text-[var(--ui-ef4444)]'
                              : 'text-[var(--ui-f59e0b)]'
                        }`}
                      >
                        {a.status} · {a.latencyMs}ms
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: OPENAI SDK & OPTIONAL GATEWAY KEYS */}
      {subTab === 'sdk' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5 space-y-5">
            <div>
              <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Drop-In OpenAI Client Compatibility</h3>
              <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">
                Point any existing OpenAI SDK at <code className="text-[var(--ui-a78bfa)]">{origin}/v1</code> with zero code changes.
              </p>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--ui-d4d4d8)] font-medium">cURL (Streaming)</span>
                <button
                  onClick={() => copyText(curlSnippet, 'curl')}
                  className="inline-flex items-center gap-1 text-[var(--ui-a78bfa)] hover:text-[var(--ui-c4b5fd)]"
                >
                  {copiedId === 'curl' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  Copy
                </button>
              </div>
              <pre className="p-3.5 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md font-mono text-xs text-[var(--ui-d4d4d8)] overflow-x-auto">
                {curlSnippet}
              </pre>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--ui-d4d4d8)] font-medium">TypeScript / Node OpenAI SDK</span>
                <button
                  onClick={() => copyText(tsSnippet, 'ts')}
                  className="inline-flex items-center gap-1 text-[var(--ui-a78bfa)] hover:text-[var(--ui-c4b5fd)]"
                >
                  {copiedId === 'ts' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  Copy
                </button>
              </div>
              <pre className="p-3.5 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md font-mono text-xs text-[var(--ui-d4d4d8)] overflow-x-auto">
                {tsSnippet}
              </pre>
            </div>
          </section>

          <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5 space-y-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Optional Gateway API Keys</h3>
                <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">
                  Keep open locally for testing, or enforce salted Bearer tokens on external <code className="text-[var(--ui-d4d4d8)]">/v1/*</code> calls.
                </p>
              </div>
              <button
                onClick={() => handleToggleAuth(!enforceAuth)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md border whitespace-nowrap ${
                  enforceAuth
                    ? 'bg-[var(--ui-10b981)]/15 border-[var(--ui-10b981)]/40 text-[var(--ui-10b981)]'
                    : 'bg-[var(--ui-101012)] border-[var(--ui-303036)] text-[var(--ui-a1a1aa)]'
                }`}
              >
                {enforceAuth ? 'Bearer Enforced' : 'Open Locally'}
              </button>
            </div>

            <form onSubmit={handleCreateGwKey} className="flex items-center gap-2">
              <input
                value={newKeyLabel}
                onChange={(e) => setNewKeyLabel(e.target.value)}
                placeholder="Client key label (e.g. CI Pipeline)"
                className="flex-1 px-3 py-2 text-xs bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md whitespace-nowrap"
              >
                <KeyRound className="w-3.5 h-3.5" />
                Issue Key
              </button>
            </form>

            {mintedToken && (
              <div className="p-3.5 bg-[var(--ui-10b981)]/10 border border-[var(--ui-10b981)]/30 rounded-md text-xs space-y-2">
                <p className="font-medium text-[var(--ui-10b981)]">New Gateway Token (Shown Once)</p>
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono text-[var(--ui-fafafa)] break-all">{mintedToken}</code>
                  <button
                    onClick={() => copyText(mintedToken, 'minted')}
                    className="px-2.5 py-1 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded text-[var(--ui-a78bfa)] shrink-0"
                  >
                    Copy
                  </button>
                </div>
              </div>
            )}

            <div className="divide-y divide-[var(--ui-303036)] border border-[var(--ui-303036)] rounded-md text-xs">
              {gwKeys.length === 0 ? (
                <p className="p-4 text-[var(--ui-a1a1aa)]">No external gateway keys issued yet.</p>
              ) : (
                gwKeys.map((k) => (
                  <div key={k.id} className="p-3 flex items-center justify-between gap-3">
                    <div>
                      <p className="font-medium text-[var(--ui-f1f5f9)]">{k.label}</p>
                      <p className="font-mono text-[11px] text-[var(--ui-85858f)]">
                        {k.prefix}•••••••• · Created {new Date(k.createdAt).toLocaleDateString()}
                      </p>
                    </div>
                    <button
                      onClick={() => handleRevokeGwKey(k.id)}
                      className="p-1.5 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-ef4444)]"
                      aria-label={`Revoke ${k.label}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: COMPANION RUST ENGINE WORKSPACE */}
      {subTab === 'rust' && (
        <div className="space-y-4">
          <div className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">
                Native Rust Gateway Workspace ({rustWorkspace?.crateName || 'omniroute-rs'})
              </h3>
              <p className="text-xs text-[var(--ui-a1a1aa)] mt-1">
                Schema-identical Rust engine{' '}
                {rustWorkspace?.stack?.length ? `(${rustWorkspace.stack.join(' · ')}) ` : ''}
                sharing the exact SQLite schema and AES-256-GCM ciphertext envelope for single-binary native self-hosting.
              </p>
            </div>
            <a
              href="/api/rust-workspace/download"
              download="install-omniroute-rs.sh"
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Download Rust Workspace Script
            </a>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-3 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-[var(--ui-303036)] text-xs font-semibold text-[var(--ui-fafafa)]">
                Workspace Modules ({rustWorkspace?.files.length ?? 0})
              </div>
              <div className="divide-y divide-[var(--ui-303036)]">
                {rustWorkspace?.files.map((f) => (
                  <button
                    key={f.relativePath}
                    onClick={() => setSelectedRustFile(f.relativePath)}
                    className={`w-full text-left px-4 py-2.5 text-xs font-mono flex items-center justify-between transition-colors ${
                      selectedRustFile === f.relativePath
                        ? 'bg-[var(--ui-27272d)] text-[var(--ui-a78bfa)]'
                        : 'text-[var(--ui-d4d4d8)] hover:bg-[var(--ui-27272d)]/50'
                    }`}
                  >
                    <span className="truncate">{f.relativePath}</span>
                    <span className="text-[11px] text-[var(--ui-85858f)] tabular-nums shrink-0 ml-2">
                      {(f.sizeBytes / 1024).toFixed(1)}KB
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="lg:col-span-9 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-[var(--ui-303036)] flex items-center justify-between">
                <span className="text-xs font-mono text-[var(--ui-e4e4e7)]">{activeRustFileObj?.relativePath}</span>
                {activeRustFileObj && (
                  <button
                    onClick={() => copyText(activeRustFileObj.content, 'rustfile')}
                    className="inline-flex items-center gap-1 text-xs text-[var(--ui-a78bfa)] hover:text-[var(--ui-c4b5fd)]"
                  >
                    {copiedId === 'rustfile' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    Copy Source
                  </button>
                )}
              </div>
              <pre className="p-4 text-xs font-mono text-[var(--ui-d4d4d8)] bg-[var(--ui-101012)] overflow-auto max-h-[540px] leading-relaxed">
                {activeRustFileObj?.content || 'Loading Rust workspace...'}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
