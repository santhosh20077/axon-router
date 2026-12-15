import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, Download, Save, Upload } from 'lucide-react';
import { api } from '../api';
import type { ModelCatalogEntry, ModelClassId, ProviderRecord, RoutingConfig, RoutingStrategy } from '../types';

interface RoutingViewProps {
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}

const STRATEGIES: Array<{ id: RoutingStrategy; label: string; desc: string }> = [
  { id: 'fastest', label: 'Fastest Latency', desc: 'Prioritizes lowest rolling EWMA latency and highest speed tier.' },
  { id: 'cheapest', label: 'Cheapest Cost', desc: 'Selects the lowest combined $/1M token model matching the class.' },
  { id: 'most-capable', label: 'Most Capable', desc: 'Prefers top capability score and largest context window.' },
  { id: 'round-robin', label: 'Round-Robin Pool', desc: 'Distributes calls evenly across multiple keys per provider.' },
  { id: 'weighted', label: 'Weighted Balance', desc: 'Allocates traffic proportionally to each key weight.' },
  { id: 'manual-priority', label: 'Manual Fallback Order', desc: 'Follows your exact ordered fallback chain strictly.' },
];

const MODEL_CLASSES: Array<{ id: ModelClassId; label: string }> = [
  { id: 'fast-small', label: 'fast-small' },
  { id: 'balanced', label: 'balanced' },
  { id: 'reasoning-large', label: 'reasoning-large' },
  { id: 'code', label: 'code' },
  { id: 'tool-use', label: 'tool-use' },
];

export function RoutingView({ onNotify }: RoutingViewProps) {
  const [config, setConfig] = useState<RoutingConfig | null>(null);
  const [providers, setProviders] = useState<ProviderRecord[]>([]);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Config-driven JSON/YAML studio
  const [configFormat, setConfigFormat] = useState<'yaml' | 'json'>('yaml');
  const [configText, setConfigText] = useState('');
  const [importing, setImporting] = useState(false);

  function formatConfigText(raw: string, fmt: 'yaml' | 'json') {
    if (fmt === 'json') {
      try {
        return JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        return raw;
      }
    }
    return raw;
  }

  async function loadAll(fmt: 'yaml' | 'json' = configFormat) {
    setLoadError(null);
    try {
      const [r, bundle, exported] = await Promise.all([
        api.getRouting(),
        api.getProvidersBundle(),
        api.exportConfig(fmt),
      ]);
      setConfig(r.config);
      setProviders(bundle.providers);
      setModels(bundle.models);
      setConfigText(formatConfigText(exported, fmt));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load routing config';
      setLoadError(msg);
      onNotify(msg, 'err');
    }
  }

  useEffect(() => {
    loadAll();
  }, []);

  async function handleFormatSwitch(fmt: 'yaml' | 'json') {
    setConfigFormat(fmt);
    try {
      const text = await api.exportConfig(fmt);
      setConfigText(formatConfigText(text, fmt));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to export config', 'err');
    }
  }

  async function handleSaveRouting() {
    if (!config) return;
    setSaving(true);
    try {
      const { config: saved } = await api.saveRouting(config);
      setConfig(saved);
      const exported = await api.exportConfig(configFormat);
      setConfigText(formatConfigText(exported, configFormat));
      onNotify('Routing policy, circuit breaker, and fallback chains saved');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save routing rules', 'err');
    } finally {
      setSaving(false);
    }
  }

  function moveFallbackProvider(cls: ModelClassId, index: number, direction: -1 | 1) {
    if (!config) return;
    const chain = [...(config.fallbackChains[cls] || [])];
    const target = index + direction;
    if (target < 0 || target >= chain.length) return;
    const [item] = chain.splice(index, 1);
    chain.splice(target, 0, item);
    setConfig({
      ...config,
      fallbackChains: {
        ...config.fallbackChains,
        [cls]: chain,
      },
    });
  }

  async function handleToggleModelClass(model: ModelCatalogEntry, cls: ModelClassId) {
    const has = model.classes.includes(cls);
    const nextClasses = has ? model.classes.filter((c) => c !== cls) : [...model.classes, cls];
    if (nextClasses.length === 0) {
      onNotify('Each model must belong to at least one capability class', 'err');
      return;
    }
    try {
      await api.updateModel(model.id, { classes: nextClasses });
      setModels((prev) => prev.map((m) => (m.id === model.id ? { ...m, classes: nextClasses } : m)));
      onNotify(`Updated capability classes for ${model.modelName}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to update model classes', 'err');
    }
  }

  async function handleImportConfig() {
    setImporting(true);
    try {
      const res = await api.importConfig(configFormat, configText);
      setConfig(res.config);
      onNotify(`Applied imported ${configFormat.toUpperCase()} configuration without redeploy`);
      loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Invalid configuration file', 'err');
    } finally {
      setImporting(false);
    }
  }

  function handleDownloadConfig() {
    const blob = new Blob([configText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `omniroute-config.${configFormat}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  if (!config) {
    if (loadError) {
      return (
        <div className="bg-[var(--ui-1d1d22)] border border-[var(--ui-ef4444)]/30 rounded-lg p-6 flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-semibold text-[var(--ui-fca5a5)]">Failed to load routing configuration</p>
            <p className="text-xs text-[var(--ui-a1a1aa)] mt-1">{loadError}</p>
          </div>
          <button
            type="button"
            onClick={() => loadAll()}
            className="px-3.5 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md"
          >
            Retry
          </button>
        </div>
      );
    }
    return <div className="h-64 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg animate-pulse" />;
  }

  const providerMap = new Map(providers.map((p) => [p.id, p]));

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[var(--ui-fafafa)]">Routing Policy, Fallback Chains & Model Classes</h2>
          <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">
            Configure global scheduling strategy, proactive rate-limit avoidance, circuit breakers, and response caching.
          </p>
        </div>
        <button
          onClick={handleSaveRouting}
          disabled={saving}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white disabled:opacity-50 rounded-md transition-colors whitespace-nowrap"
        >
          <Save className="w-3.5 h-3.5" />
          {saving ? 'Saving Policy...' : 'Save Routing Policy'}
        </button>
      </div>

      {/* Strategy Selector */}
      <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
        <h3 className="text-sm font-semibold text-[var(--ui-fafafa)] mb-1">Global Routing Strategy</h3>
        <p className="text-xs text-[var(--ui-a1a1aa)] mb-4">
          Applied to every request unless overridden via <code className="text-[var(--ui-d4d4d8)]">x-omniroute-strategy</code> header or request body.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {STRATEGIES.map((s) => {
            const active = config.globalStrategy === s.id;
            return (
              <button
                key={s.id}
                onClick={() => setConfig({ ...config, globalStrategy: s.id })}
                className={`text-left p-4 rounded-md border transition-colors ${
                  active
                    ? 'bg-[var(--ui-27272d)] border-[var(--ui-a78bfa)]'
                    : 'bg-[var(--ui-101012)] border-[var(--ui-303036)] hover:border-[var(--ui-414149)]'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className={`text-xs font-semibold ${active ? 'text-[var(--ui-a78bfa)]' : 'text-[var(--ui-f1f5f9)]'}`}>
                    {s.label}
                  </span>
                  <span className="text-[11px] font-mono text-[var(--ui-85858f)]">{s.id}</span>
                </div>
                <p className="text-xs text-[var(--ui-a1a1aa)] mt-1.5 leading-relaxed">{s.desc}</p>
              </button>
            );
          })}
        </div>

        {/* Resilience & Cache Parameters */}
        <div className="mt-6 pt-5 border-t border-[var(--ui-303036)] grid grid-cols-2 md:grid-cols-4 gap-4 text-xs">
          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Proactive Rate Guard (%)</label>
            <input
              type="number"
              min={50}
              max={100}
              value={config.rateLimitGuardPercent}
              onChange={(e) => setConfig({ ...config, rateLimitGuardPercent: Number(e.target.value) })}
              className="w-full px-3 py-2 font-mono tabular-nums bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
            />
          </div>
          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Max Failover Retries</label>
            <input
              type="number"
              min={0}
              max={10}
              value={config.maxRetries}
              onChange={(e) => setConfig({ ...config, maxRetries: Number(e.target.value) })}
              className="w-full px-3 py-2 font-mono tabular-nums bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
            />
          </div>
          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Circuit Failure Threshold</label>
            <input
              type="number"
              min={1}
              max={20}
              value={config.circuitFailureThreshold}
              onChange={(e) => setConfig({ ...config, circuitFailureThreshold: Number(e.target.value) })}
              className="w-full px-3 py-2 font-mono tabular-nums bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
            />
          </div>
          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Circuit Cooldown (sec)</label>
            <input
              type="number"
              min={5}
              max={600}
              value={config.circuitCooldownSec}
              onChange={(e) => setConfig({ ...config, circuitCooldownSec: Number(e.target.value) })}
              className="w-full px-3 py-2 font-mono tabular-nums bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
            />
          </div>
          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Base Backoff (ms)</label>
            <input
              type="number"
              min={50}
              max={5000}
              value={config.baseBackoffMs}
              onChange={(e) => setConfig({ ...config, baseBackoffMs: Number(e.target.value) })}
              className="w-full px-3 py-2 font-mono tabular-nums bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
            />
          </div>
          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Request Timeout (ms)</label>
            <input
              type="number"
              min={5000}
              max={120000}
              step={1000}
              value={config.requestTimeoutMs}
              onChange={(e) => setConfig({ ...config, requestTimeoutMs: Number(e.target.value) })}
              className="w-full px-3 py-2 font-mono tabular-nums bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
            />
          </div>
          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1.5">Response Cache TTL (sec)</label>
            <input
              type="number"
              min={10}
              max={86400}
              value={config.cacheTtlSec}
              onChange={(e) => setConfig({ ...config, cacheTtlSec: Number(e.target.value) })}
              className="w-full px-3 py-2 font-mono tabular-nums bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)]"
            />
          </div>
          <div className="flex items-end pb-1.5">
            <label className="inline-flex items-center gap-2.5 text-[var(--ui-e4e4e7)] cursor-pointer">
              <input
                type="checkbox"
                checked={config.cacheEnabled}
                onChange={(e) => setConfig({ ...config, cacheEnabled: e.target.checked })}
                className="accent-[var(--ui-a78bfa)] w-4 h-4"
              />
              Enable Prompt Response Cache
            </label>
          </div>
        </div>
      </section>

      {/* Ordered Fallback Chains */}
      <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
        <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Per-Class Fallback Chains</h3>
        <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5 mb-4">
          Define ordered vendor precedence when requesting logical classes like <code className="text-[var(--ui-d4d4d8)]">class:fast-small</code> or <code className="text-[var(--ui-d4d4d8)]">class:reasoning-large</code>.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {MODEL_CLASSES.map((cls) => {
            const chain = config.fallbackChains[cls.id] || [];
            return (
              <div key={cls.id} className="bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md p-4">
                <p className="text-xs font-mono font-semibold text-[var(--ui-a78bfa)] mb-3">class:{cls.label}</p>
                <div className="divide-y divide-[var(--ui-303036)]">
                  {chain.map((pid, idx) => {
                    const p = providerMap.get(pid);
                    return (
                      <div key={pid} className="py-2 flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-[var(--ui-85858f)] w-4">{idx + 1}.</span>
                          <span className="text-[var(--ui-e4e4e7)] truncate">{p?.name || pid}</span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            onClick={() => moveFallbackProvider(cls.id, idx, -1)}
                            disabled={idx === 0}
                            aria-label="Move provider up"
                            className="p-1 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)] disabled:opacity-30"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => moveFallbackProvider(cls.id, idx, 1)}
                            disabled={idx === chain.length - 1}
                            aria-label="Move provider down"
                            className="p-1 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)] disabled:opacity-30"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Capability Matching Matrix */}
      <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[var(--ui-303036)]">
          <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Model Capability Class Matrix</h3>
          <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">
            Toggle which logical task classes each concrete model satisfies so apps and agents never hardcode vendor model IDs.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[var(--ui-303036)] text-[var(--ui-a1a1aa)]">
                <th className="py-2.5 px-5">Model & Provider</th>
                <th className="py-2.5 px-3 text-right">$/1M (In / Out)</th>
                <th className="py-2.5 px-3 text-center">Tools</th>
                {MODEL_CLASSES.map((c) => (
                  <th key={c.id} className="py-2.5 px-3 text-center font-mono">
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--ui-303036)]">
              {models.map((m) => (
                <tr key={m.id} className="hover:bg-[var(--ui-27272d)]/50">
                  <td className="py-2.5 px-5">
                    <div className="font-mono text-[var(--ui-f1f5f9)]">{m.modelName}</div>
                    <div className="text-[11px] text-[var(--ui-85858f)]">{providerMap.get(m.providerId)?.name}</div>
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--ui-d4d4d8)]">
                    ${m.inputCostPer1M} / ${m.outputCostPer1M}
                  </td>
                  <td className="py-2.5 px-3 text-center text-[var(--ui-a1a1aa)]">{m.supportsTools ? 'Native' : 'Fallback'}</td>
                  {MODEL_CLASSES.map((c) => (
                    <td key={c.id} className="py-2.5 px-3 text-center">
                      <input
                        type="checkbox"
                        checked={m.classes.includes(c.id)}
                        onChange={() => handleToggleModelClass(m, c.id)}
                        aria-label={`Assign ${m.modelName} to ${c.label}`}
                        className="accent-[var(--ui-a78bfa)] w-3.5 h-3.5 cursor-pointer"
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Config-Driven JSON/YAML Import & Export */}
      <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-4">
          <div>
            <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Config-Driven Profile (YAML / JSON)</h3>
            <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">
              Export, version-control, or hot-apply routing configs without redeploying the gateway.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex items-center p-0.5 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md">
              {(['yaml', 'json'] as const).map((fmt) => (
                <button
                  key={fmt}
                  onClick={() => handleFormatSwitch(fmt)}
                  className={`px-2.5 py-1 text-xs font-mono uppercase rounded ${
                    configFormat === fmt ? 'bg-[var(--ui-29292f)] text-[var(--ui-fafafa)]' : 'text-[var(--ui-a1a1aa)]'
                  }`}
                >
                  {fmt}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(configText);
                  onNotify('Config copied to clipboard');
                } catch {
                  onNotify('Clipboard write failed — copy manually from editor', 'err');
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-[var(--ui-d4d4d8)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-414149)]"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy
            </button>
            <button
              onClick={handleDownloadConfig}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-[var(--ui-d4d4d8)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-414149)]"
            >
              <Download className="w-3.5 h-3.5" />
              Export
            </button>
            <button
              onClick={handleImportConfig}
              disabled={importing}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              {importing ? 'Applying...' : 'Apply Config'}
            </button>
          </div>
        </div>

        <textarea
          value={configText}
          onChange={(e) => setConfigText(e.target.value)}
          rows={12}
          spellCheck={false}
          className="w-full p-4 font-mono text-xs bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-d4d4d8)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
        />
      </section>
    </div>
  );
}
