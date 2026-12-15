import { useEffect, useState } from 'react';
import {
  Activity,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { ApiKeyRecord, ModelCatalogEntry, ModelClassId, ProviderRecord } from '../types';
import { HealthStatusLabel } from './StatusIndicator';

interface ProvidersViewProps {
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}

const ALL_CLASSES: ModelClassId[] = ['fast-small', 'balanced', 'reasoning-large', 'code', 'tool-use'];

export function ProvidersView({ onNotify }: ProvidersViewProps) {
  const [providers, setProviders] = useState<ProviderRecord[]>([]);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probingAll, setProbingAll] = useState(false);
  const [syncingProviderId, setSyncingProviderId] = useState<string | null>(null);

  // Inline base URL editing per provider
  const [urlDrafts, setUrlDrafts] = useState<Record<string, string>>({});

  // Modals
  const [keyModalProviderId, setKeyModalProviderId] = useState<string | null>(null);
  const [keyForm, setKeyForm] = useState({ label: '', rawKey: '', weight: 1, rpmLimit: 60, tpmLimit: 100000 });

  const [providerModalOpen, setProviderModalOpen] = useState(false);
  const [providerForm, setProviderForm] = useState({
    name: '',
    baseUrl: 'https://api.example.com/v1',
    defaultModelName: '',
    priority: 5,
  });

  const [modelModalProviderId, setModelModalProviderId] = useState<string | null>(null);
  const [modelForm, setModelForm] = useState({
    modelName: '',
    displayName: '',
    inputCostPer1M: 0.2,
    outputCostPer1M: 0.6,
    contextWindow: 128000,
    speedScore: 85,
    capabilityScore: 82,
    supportsTools: true,
    classes: ['balanced'] as ModelClassId[],
  });

  async function loadAll() {
    setLoading(true);
    try {
      const data = await api.getProvidersBundle();
      setProviders(data.providers);
      setModels(data.models);
      setKeys(data.keys);
      const drafts: Record<string, string> = {};
      for (const p of data.providers) drafts[p.id] = p.baseUrl;
      setUrlDrafts(drafts);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load providers', 'err');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadAll();
  }, []);

  async function handleSaveProviderUrl(p: ProviderRecord) {
    const nextUrl = (urlDrafts[p.id] || '').trim();
    if (!nextUrl || nextUrl === p.baseUrl) return;
    try {
      await api.updateProvider(p.id, { baseUrl: nextUrl });
      onNotify(`Updated base URL for ${p.name}`);
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to update base URL', 'err');
    }
  }

  async function handleToggleProvider(p: ProviderRecord) {
    try {
      await api.updateProvider(p.id, { enabled: !p.enabled });
      onNotify(`${p.name} ${p.enabled ? 'disabled' : 'enabled'}`);
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to toggle provider', 'err');
    }
  }

  async function handleDeleteProvider(p: ProviderRecord) {
    try {
      await api.deleteProvider(p.id);
      onNotify(`Removed custom provider ${p.name}`);
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to delete provider', 'err');
    }
  }

  async function handleSyncProviderModels(provider: ProviderRecord) {
    setSyncingProviderId(provider.id);
    try {
      const { summary } = await api.syncProviderModels(provider.id);
      onNotify(
        `Synced ${summary.totalDiscovered} models for ${provider.name} (${summary.added} added, ${summary.disabled} disabled)`,
      );
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Model sync failed', 'err');
    } finally {
      setSyncingProviderId(null);
    }
  }

  async function handleCreateKey(e: React.FormEvent) {
    e.preventDefault();
    if (!keyModalProviderId) return;
    try {
      const createdRes = await api.createKey({
        providerId: keyModalProviderId,
        label: keyForm.label,
        rawKey: keyForm.rawKey,
        weight: Number(keyForm.weight),
        rpmLimit: Number(keyForm.rpmLimit),
        tpmLimit: Number(keyForm.tpmLimit),
      });
      if (createdRes.syncSummary) {
        onNotify(
          `Key stored & synced ${createdRes.syncSummary.totalDiscovered} live models (${createdRes.syncSummary.added} added)`,
        );
      } else {
        onNotify('Encrypted API key stored in SQLite vault');
      }
      setKeyModalProviderId(null);
      setKeyForm({ label: '', rawKey: '', weight: 1, rpmLimit: 60, tpmLimit: 100000 });
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to store key', 'err');
    }
  }

  async function handleProbeKey(keyId: string) {
    setProbingId(keyId);
    try {
      const { result } = await api.probeKey(keyId);
      onNotify(`Probe: ${result.message} (${result.latencyMs}ms)`, result.status === 'available' ? 'ok' : 'err');
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Probe failed', 'err');
    } finally {
      setProbingId(null);
    }
  }

  async function handleProbeAll() {
    setProbingAll(true);
    try {
      const { results } = await api.probeAll();
      const healthy = results.filter((r) => r.status === 'available').length;
      onNotify(`Health check complete: ${healthy} of ${results.length} active keys available`);
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Fleet probe failed', 'err');
    } finally {
      setProbingAll(false);
    }
  }

  async function handleResetCircuit(keyId: string) {
    try {
      await api.resetCircuit(keyId);
      onNotify('Circuit breaker reset to Closed / Available');
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Reset failed', 'err');
    }
  }

  async function handleToggleKey(key: ApiKeyRecord) {
    try {
      await api.updateKey(key.id, { enabled: !key.enabled });
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to toggle key', 'err');
    }
  }

  async function handleDeleteKey(keyId: string) {
    try {
      await api.deleteKey(keyId);
      onNotify('API key permanently removed from vault');
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Delete failed', 'err');
    }
  }

  async function handleCreateProvider(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api.createProvider({
        name: providerForm.name,
        type: 'custom',
        baseUrl: providerForm.baseUrl,
        defaultModelName: providerForm.defaultModelName,
        priority: Number(providerForm.priority),
      });
      onNotify(`Registered custom OpenAI-compatible provider "${providerForm.name}"`);
      setProviderModalOpen(false);
      setProviderForm({ name: '', baseUrl: 'https://api.example.com/v1', defaultModelName: '', priority: 5 });
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to create provider', 'err');
    }
  }

  async function handleCreateModel(e: React.FormEvent) {
    e.preventDefault();
    if (!modelModalProviderId) return;
    try {
      await api.createModel({
        providerId: modelModalProviderId,
        ...modelForm,
      });
      onNotify(`Added model ${modelForm.modelName} to catalog`);
      setModelModalProviderId(null);
      setModelForm({
        modelName: '',
        displayName: '',
        inputCostPer1M: 0.2,
        outputCostPer1M: 0.6,
        contextWindow: 128000,
        speedScore: 85,
        capabilityScore: 82,
        supportsTools: true,
        classes: ['balanced'],
      });
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to add model', 'err');
    }
  }

  if (loading && providers.length === 0) {
    return (
      <div className="space-y-4">
        {[1, 2, 3].map((i) => (
          <div key={i} className="h-44 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[var(--ui-fafafa)]">Multi-Provider Connection Layer & Key Vault</h2>
          <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">
            Attach N keys per provider encrypted with AES-256-GCM at rest. Raw keys are never logged or sent back to the browser.
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            onClick={handleProbeAll}
            disabled={probingAll}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[var(--ui-e4e4e7)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-414149)] disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <Activity className="w-3.5 h-3.5 text-[var(--ui-a78bfa)]" />
            {probingAll ? 'Probing Fleet...' : 'Probe All Keys'}
          </button>
          <button
            onClick={() => setProviderModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Custom Provider
          </button>
        </div>
      </div>

      {/* Provider Sections */}
      <div className="space-y-5">
        {providers.map((provider) => {
          const providerKeys = keys.filter((k) => k.providerId === provider.id);
          const providerModels = models.filter((m) => m.providerId === provider.id);
          const urlChanged = (urlDrafts[provider.id] ?? provider.baseUrl) !== provider.baseUrl;

          return (
            <section
              key={provider.id}
              className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden"
            >
              {/* Provider Header */}
              <div className="px-5 py-4 border-b border-[var(--ui-303036)] flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2.5">
                    <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">{provider.name}</h3>
                    <span className="text-xs text-[var(--ui-85858f)]">·</span>
                    <span className="text-xs font-mono text-[var(--ui-a1a1aa)]">
                      {provider.type === 'google-gemini' ? 'Native Gemini SDK Adapter' : 'OpenAI-Compatible REST'}
                    </span>
                    <span className="text-xs text-[var(--ui-85858f)]">·</span>
                    <span className="text-xs text-[var(--ui-a1a1aa)] tabular-nums">
                      {providerKeys.length} {providerKeys.length === 1 ? 'key' : 'keys'} · {providerModels.length} models
                    </span>
                  </div>

                  {provider.type !== 'google-gemini' && (
                    <div className="mt-2.5 flex items-center gap-2 max-w-xl">
                      <input
                        value={urlDrafts[provider.id] ?? provider.baseUrl}
                        onChange={(e) => setUrlDrafts((prev) => ({ ...prev, [provider.id]: e.target.value }))}
                        aria-label={`${provider.name} base URL`}
                        className="flex-1 px-2.5 py-1 text-xs font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded text-[var(--ui-d4d4d8)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
                      />
                      {urlChanged && (
                        <button
                          onClick={() => handleSaveProviderUrl(provider)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] rounded hover:bg-[#7C3AED] hover:text-white whitespace-nowrap"
                        >
                          <Save className="w-3 h-3" />
                          Save URL
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={() => handleSyncProviderModels(provider)}
                    disabled={syncingProviderId === provider.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[var(--ui-d4d4d8)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-414149)] disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 text-[var(--ui-a78bfa)] ${syncingProviderId === provider.id ? 'animate-spin' : ''}`} />
                    {syncingProviderId === provider.id ? 'Syncing...' : 'Sync Models'}
                  </button>
                  <button
                    onClick={() => setModelModalProviderId(provider.id)}
                    className="px-3 py-1.5 text-xs font-medium text-[var(--ui-d4d4d8)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-414149)] transition-colors whitespace-nowrap"
                  >
                    Add Model
                  </button>
                  <button
                    onClick={() => setKeyModalProviderId(provider.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[var(--ui-a78bfa)] bg-[var(--ui-a78bfa)]/10 border border-[var(--ui-a78bfa)]/30 rounded-md hover:bg-[var(--ui-a78bfa)]/20 transition-colors whitespace-nowrap"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    Add Key
                  </button>
                  <button
                    onClick={() => handleToggleProvider(provider)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                      provider.enabled
                        ? 'text-[var(--ui-10b981)] border-[var(--ui-10b981)]/30 bg-[var(--ui-10b981)]/10'
                        : 'text-[var(--ui-a1a1aa)] border-[var(--ui-303036)] bg-[var(--ui-101012)]'
                    }`}
                  >
                    {provider.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                  {!provider.isBuiltIn && (
                    <button
                      onClick={() => handleDeleteProvider(provider)}
                      aria-label={`Delete ${provider.name}`}
                      className="p-1.5 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-ef4444)] rounded-md hover:bg-[var(--ui-29292f)]"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              {/* Keys Table */}
              {providerKeys.length === 0 ? (
                <div className="px-5 py-6 flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--ui-a1a1aa)]">
                  <span>
                    No API keys added for {provider.name} yet. Add one or more keys to enable load balancing and failover on this provider.
                  </span>
                  <button
                    onClick={() => setKeyModalProviderId(provider.id)}
                    className="text-[var(--ui-a78bfa)] hover:text-[var(--ui-c4b5fd)] font-medium whitespace-nowrap"
                  >
                    Add First Key
                  </button>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[var(--ui-303036)] text-[11px] font-medium text-[var(--ui-85858f)]">
                        <th className="py-2 px-5">Label & Masked Secret</th>
                        <th className="py-2 px-4">Live Status</th>
                        <th className="py-2 px-4 text-right">Weight</th>
                        <th className="py-2 px-4 text-right">RPM / TPM Limits</th>
                        <th className="py-2 px-4 text-right">Latency</th>
                        <th className="py-2 px-5 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--ui-303036)] text-xs">
                      {providerKeys.map((k) => (
                        <tr key={k.id} className="hover:bg-[var(--ui-27272d)]/50 transition-colors">
                          <td className="py-2.5 px-5">
                            <div className="font-medium text-[var(--ui-f1f5f9)]">{k.label}</div>
                            <div className="font-mono text-[11px] text-[var(--ui-85858f)] mt-0.5">
                              {k.maskedKey}
                              {k.lastError && (
                                <span className="text-[var(--ui-fca5a5)] ml-2">· {k.lastError.slice(0, 70)}</span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-4">
                            <HealthStatusLabel status={k.status} />
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ui-d4d4d8)]">w{k.weight}</td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ui-d4d4d8)]">
                            {k.windowUsage?.rpmUsed ?? 0}/{k.rpmLimit} rpm · {(k.tpmLimit / 1000).toFixed(0)}k tpm
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ui-d4d4d8)]">
                            {Math.round(k.avgLatencyMs)}ms
                          </td>
                          <td className="py-2.5 px-5 text-right">
                            <div className="inline-flex items-center gap-2">
                              <button
                                onClick={() => handleProbeKey(k.id)}
                                disabled={probingId === k.id}
                                className="px-2.5 py-1 text-xs font-medium text-[var(--ui-d4d4d8)] bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded hover:border-[var(--ui-a78bfa)] disabled:opacity-50 whitespace-nowrap"
                              >
                                {probingId === k.id ? 'Probing...' : 'Probe'}
                              </button>
                              {k.status !== 'available' && (
                                <button
                                  onClick={() => handleResetCircuit(k.id)}
                                  title="Reset circuit breaker"
                                  className="inline-flex items-center gap-1 px-2 py-1 text-xs text-[var(--ui-f59e0b)] bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded hover:border-[var(--ui-f59e0b)] whitespace-nowrap"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  Reset
                                </button>
                              )}
                              <button
                                onClick={() => handleToggleKey(k)}
                                className="px-2 py-1 text-xs text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
                              >
                                {k.enabled ? 'Pause' : 'Resume'}
                              </button>
                              {!k.useEnvSecret && (
                                <button
                                  onClick={() => handleDeleteKey(k.id)}
                                  aria-label={`Delete key ${k.label}`}
                                  className="p-1 text-[var(--ui-85858f)] hover:text-[var(--ui-ef4444)]"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Compact Model Catalog Strip */}
              <div className="px-5 py-3 border-t border-[var(--ui-303036)] bg-[var(--ui-19191d)] flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
                <span className="text-[var(--ui-85858f)] font-medium">Registered Models:</span>
                {providerModels.length === 0 ? (
                  <span className="text-[var(--ui-85858f)]">None configured</span>
                ) : (
                  providerModels.map((m) => (
                    <span key={m.id} className="inline-flex items-center gap-1.5 text-[var(--ui-d4d4d8)]">
                      <span className="font-mono text-[var(--ui-e4e4e7)]">{m.modelName}</span>
                      <span className="text-[var(--ui-85858f)] tabular-nums">
                        (${m.inputCostPer1M}/${m.outputCostPer1M})
                      </span>
                    </span>
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>

      {/* Add Key Modal */}
      {keyModalProviderId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleCreateKey}
            className="w-full max-w-md bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden"
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--ui-303036)]">
              <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Add Encrypted API Key</h3>
              <button
                type="button"
                onClick={() => setKeyModalProviderId(null)}
                aria-label="Close modal"
                className="text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Key Label</label>
                <input
                  required
                  value={keyForm.label}
                  onChange={(e) => setKeyForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder="e.g. Production Pool Key #2"
                  className="w-full px-3 py-2 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
                />
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">API Key Secret (AES-256-GCM Encrypted on Server)</label>
                <input
                  required
                  type="password"
                  value={keyForm.rawKey}
                  onChange={(e) => setKeyForm((f) => ({ ...f, rawKey: e.target.value }))}
                  placeholder="Paste provider API key..."
                  className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
                />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Weight</label>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    value={keyForm.weight}
                    onChange={(e) => setKeyForm((f) => ({ ...f, weight: Number(e.target.value) }))}
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">RPM Limit</label>
                  <input
                    type="number"
                    min={1}
                    value={keyForm.rpmLimit}
                    onChange={(e) => setKeyForm((f) => ({ ...f, rpmLimit: Number(e.target.value) }))}
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">TPM Limit</label>
                  <input
                    type="number"
                    min={1000}
                    step={1000}
                    value={keyForm.tpmLimit}
                    onChange={(e) => setKeyForm((f) => ({ ...f, tpmLimit: Number(e.target.value) }))}
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-[var(--ui-303036)] flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setKeyModalProviderId(null)}
                className="px-3.5 py-2 text-xs text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md"
              >
                Encrypt & Save Key
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Add Custom Provider Modal */}
      {providerModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleCreateProvider}
            className="w-full max-w-md bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden"
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--ui-303036)]">
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-[var(--ui-a78bfa)]" />
                <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Register Custom OpenAI-Compatible Provider</h3>
              </div>
              <button
                type="button"
                onClick={() => setProviderModalOpen(false)}
                aria-label="Close modal"
                className="text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Provider Display Name</label>
                <input
                  required
                  value={providerForm.name}
                  onChange={(e) => setProviderForm((f) => ({ ...f, name: e.target.value }))}
                  placeholder="e.g. Together AI, OpenRouter, or vLLM Cluster"
                  className="w-full px-3 py-2 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
                />
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">OpenAI-Compatible Base URL</label>
                <input
                  required
                  value={providerForm.baseUrl}
                  onChange={(e) => setProviderForm((f) => ({ ...f, baseUrl: e.target.value }))}
                  placeholder="https://api.vendor.com/v1"
                  className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
                />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Initial Model ID (Optional)</label>
                  <input
                    value={providerForm.defaultModelName}
                    onChange={(e) => setProviderForm((f) => ({ ...f, defaultModelName: e.target.value }))}
                    placeholder="e.g. Qwen/Qwen2.5-72B-Instruct"
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Priority</label>
                  <input
                    type="number"
                    min={1}
                    value={providerForm.priority}
                    onChange={(e) => setProviderForm((f) => ({ ...f, priority: Number(e.target.value) }))}
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-[var(--ui-303036)] flex justify-end gap-2">
              <button type="button" onClick={() => setProviderModalOpen(false)} className="px-3.5 py-2 text-xs text-[var(--ui-a1a1aa)]">
                Cancel
              </button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md">
                Register Provider
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Add Model Modal */}
      {modelModalProviderId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleCreateModel}
            className="w-full max-w-md bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden"
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--ui-303036)]">
              <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Add Model to Provider Catalog</h3>
              <button
                type="button"
                onClick={() => setModelModalProviderId(null)}
                aria-label="Close modal"
                className="text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Upstream Model ID</label>
                <input
                  required
                  value={modelForm.modelName}
                  onChange={(e) => setModelForm((f) => ({ ...f, modelName: e.target.value }))}
                  placeholder="e.g. llama-3.3-70b-versatile"
                  className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                />
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Display Name</label>
                <input
                  required
                  value={modelForm.displayName}
                  onChange={(e) => setModelForm((f) => ({ ...f, displayName: e.target.value }))}
                  placeholder="e.g. Llama 3.3 70B"
                  className="w-full px-3 py-2 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Input $/1M Tokens</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={modelForm.inputCostPer1M}
                    onChange={(e) => setModelForm((f) => ({ ...f, inputCostPer1M: Number(e.target.value) }))}
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
                <div>
                  <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Output $/1M Tokens</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={modelForm.outputCostPer1M}
                    onChange={(e) => setModelForm((f) => ({ ...f, outputCostPer1M: Number(e.target.value) }))}
                    className="w-full px-3 py-2 font-mono bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[var(--ui-a1a1aa)] mb-2">Logical Model Classes</label>
                <div className="flex flex-wrap gap-2">
                  {ALL_CLASSES.map((cls) => {
                    const active = modelForm.classes.includes(cls);
                    return (
                      <button
                        type="button"
                        key={cls}
                        onClick={() => {
                          if (active && modelForm.classes.length <= 1) return;
                          setModelForm((f) => ({
                            ...f,
                            classes: active ? f.classes.filter((c) => c !== cls) : [...f.classes, cls],
                          }));
                        }}
                        className={`px-2.5 py-1 rounded border font-mono text-xs ${
                          active
                            ? 'bg-[var(--ui-a78bfa)]/15 border-[var(--ui-a78bfa)] text-[var(--ui-a78bfa)]'
                            : 'bg-[var(--ui-101012)] border-[var(--ui-303036)] text-[var(--ui-a1a1aa)]'
                        }`}
                      >
                        {cls}
                      </button>
                    );
                  })}
                </div>
              </div>
              <label className="inline-flex items-center gap-2 text-[var(--ui-d4d4d8)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={modelForm.supportsTools}
                  onChange={(e) => setModelForm((f) => ({ ...f, supportsTools: e.target.checked }))}
                  className="accent-[var(--ui-a78bfa)]"
                />
                Supports native function / tool calling
              </label>
            </div>
            <div className="px-5 py-3.5 border-t border-[var(--ui-303036)] flex justify-end gap-2">
              <button type="button" onClick={() => setModelModalProviderId(null)} className="px-3.5 py-2 text-xs text-[var(--ui-a1a1aa)]">
                Cancel
              </button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md">
                Save Model
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
