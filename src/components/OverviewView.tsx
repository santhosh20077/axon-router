import { useEffect, useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  Search,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import type { AnalyticsSummary, RequestLogRecord } from '../types';
import { HealthStatusLabel } from './StatusIndicator';

interface OverviewViewProps {
  onNavigate: (tab: 'providers' | 'routing' | 'agent' | 'gateway') => void;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}

export function OverviewView({ onNavigate, onNotify }: OverviewViewProps) {
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [logs, setLogs] = useState<RequestLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'success' | 'error' | 'cache'>('all');
  const [selectedLog, setSelectedLog] = useState<RequestLogRecord | null>(null);

  async function loadData() {
    setLoading(true);
    setLoadError(null);
    try {
      const [a, l] = await Promise.all([api.getAnalytics(), api.getLogs(120)]);
      setAnalytics(a);
      setLogs(l.logs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load analytics';
      setLoadError(msg);
      onNotify(msg, 'err');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    if (!selectedLog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedLog(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedLog]);

  const filteredLogs = useMemo(() => {
    return logs.filter((log) => {
      if (statusFilter === 'success' && log.status !== 'success') return false;
      if (statusFilter === 'error' && log.status !== 'error') return false;
      if (statusFilter === 'cache' && !log.cacheHit) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          log.providerName.toLowerCase().includes(q) ||
          log.resolvedModel.toLowerCase().includes(q) ||
          log.requestedModel.toLowerCase().includes(q) ||
          log.keyLabel.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [logs, search, statusFilter]);

  async function handleClearLogs() {
    try {
      await api.clearLogs();
      setSelectedLog(null);
      onNotify('Request logs cleared');
      loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to clear logs', 'err');
    }
  }

  async function handleClearCache() {
    try {
      const res = await api.clearCache();
      onNotify(`Cleared ${res.cleared} cached responses`);
      loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to clear cache', 'err');
    }
  }

  if (loading && !analytics) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-24 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg animate-pulse" />
          ))}
        </div>
        <div className="h-72 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg animate-pulse" />
      </div>
    );
  }

  if (!analytics && loadError) {
    return (
      <div className="bg-[var(--ui-1d1d22)] border border-[var(--ui-ef4444)]/30 rounded-lg p-6 flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-semibold text-[var(--ui-fca5a5)]">Failed to load gateway analytics</p>
          <p className="text-xs text-[var(--ui-a1a1aa)] mt-1">{loadError}</p>
        </div>
        <button
          type="button"
          onClick={loadData}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md whitespace-nowrap"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Retry
        </button>
      </div>
    );
  }

  const ov = analytics?.overview;

  return (
    <div className="space-y-8">
      {/* KPI Strip — single elevation, hairline border, tabular figures */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
          <p className="text-xs text-[var(--ui-a1a1aa)]">Routed Requests</p>
          <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[var(--ui-fafafa)]">
            {ov?.totalRequests.toLocaleString() ?? 0}
          </p>
          <p className="mt-1.5 text-xs text-[var(--ui-a1a1aa)] tabular-nums">
            {ov?.successRate ?? 100}% success · {ov?.cacheHitRate ?? 0}% cache hit
          </p>
        </div>

        <div className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
          <p className="text-xs text-[var(--ui-a1a1aa)]">Latency P50 / P95</p>
          <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[var(--ui-fafafa)]">
            {ov?.p50LatencyMs ?? 0}ms <span className="text-base text-[var(--ui-85858f)]">/ {ov?.p95LatencyMs ?? 0}ms</span>
          </p>
          <p className="mt-1.5 text-xs text-[var(--ui-a1a1aa)]">Excluding instant cache hits</p>
        </div>

        <div className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
          <p className="text-xs text-[var(--ui-a1a1aa)]">Tokens & Estimated Spend</p>
          <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[var(--ui-fafafa)]">
            ${(ov?.totalCostUsd ?? 0).toFixed(4)}
          </p>
          <p className="mt-1.5 text-xs text-[var(--ui-a1a1aa)] font-mono tabular-nums">
            {(ov?.totalTokens ?? 0).toLocaleString()} total tokens
          </p>
        </div>

        <div className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
          <p className="text-xs text-[var(--ui-a1a1aa)]">Active Key Fleet</p>
          <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-[var(--ui-fafafa)]">
            {ov?.activeKeys ?? 0} <span className="text-base text-[var(--ui-85858f)]">/ {ov?.totalKeys ?? 0}</span>
          </p>
          <p className="mt-1.5 text-xs text-[var(--ui-a1a1aa)] tabular-nums">
            {ov?.cacheStats?.entries ?? 0} cached prompts · {ov?.cacheStats?.totalHits ?? 0} hits
          </p>
        </div>
      </section>

      {/* Charts Section */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 min-w-0 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5">
          <div className="flex items-center justify-between gap-4 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-[var(--ui-fafafa)]">Request Latency Timeline</h2>
              <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">End-to-end completion duration across latest gateway calls</p>
            </div>
            <button
              onClick={loadData}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[var(--ui-d4d4d8)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-414149)] transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh
            </button>
          </div>

          {analytics && analytics.latencySeries.length > 0 ? (
            <div className="h-56 w-full min-w-0">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={224}>
                <AreaChart data={analytics.latencySeries} margin={{ top: 6, right: 12, left: -12, bottom: 0 }}>
                  <defs>
                    <linearGradient id="latencyFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--ui-a78bfa)" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="var(--ui-a78bfa)" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--ui-303036)" vertical={false} />
                  <XAxis dataKey="time" stroke="var(--ui-85858f)" fontSize={11} tickLine={false} axisLine={false} />
                  <YAxis stroke="var(--ui-85858f)" fontSize={11} tickLine={false} axisLine={false} unit="ms" />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--ui-202024)',
                      borderColor: 'var(--ui-303036)',
                      borderRadius: '6px',
                      fontSize: '12px',
                      color: 'var(--ui-fafafa)',
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="latencyMs"
                    name="Latency"
                    stroke="var(--ui-a78bfa)"
                    strokeWidth={2}
                    fill="url(#latencyFill)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="h-56 flex flex-col items-center justify-center text-center border border-dashed border-[var(--ui-303036)] rounded-md px-6">
              <p className="text-sm font-medium text-[var(--ui-e4e4e7)]">No gateway traffic recorded yet</p>
              <p className="text-xs text-[var(--ui-a1a1aa)] mt-1 max-w-sm">
                Send a test request through the Gateway Playground or start an Agent session to populate latency and token telemetry.
              </p>
              <button
                onClick={() => onNavigate('gateway')}
                className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[var(--ui-101012)] bg-[var(--ui-a78bfa)] hover:bg-[#7C3AED] hover:text-white rounded-md transition-colors whitespace-nowrap"
              >
                Open Gateway Playground
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        <div className="min-w-0 bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg p-5 flex flex-col">
          <h2 className="text-sm font-semibold text-[var(--ui-fafafa)]">Provider Traffic Share</h2>
          <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5 mb-4">Completed requests and errors by upstream vendor</p>

          {analytics && analytics.providerBreakdown.length > 0 ? (
            <div className="h-56 w-full min-w-0">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={224}>
                <BarChart data={analytics.providerBreakdown} margin={{ top: 6, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--ui-303036)" vertical={false} />
                  <XAxis dataKey="providerName" stroke="var(--ui-85858f)" fontSize={11} tickLine={false} axisLine={false} />
                  <YAxis stroke="var(--ui-85858f)" fontSize={11} tickLine={false} axisLine={false} allowDecimals={false} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--ui-202024)',
                      borderColor: 'var(--ui-303036)',
                      borderRadius: '6px',
                      fontSize: '12px',
                      color: 'var(--ui-fafafa)',
                    }}
                  />
                  <Bar dataKey="requests" name="Requests" fill="var(--ui-a78bfa)" radius={[3, 3, 0, 0]} />
                  <Bar dataKey="errors" name="Errors" fill="var(--ui-ef4444)" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center border border-dashed border-[var(--ui-303036)] rounded-md p-4">
              <p className="text-xs text-[var(--ui-a1a1aa)]">Provider distribution appears once requests flow through the router.</p>
            </div>
          )}

          {analytics && analytics.errorBreakdown.length > 0 && (
            <div className="mt-4 pt-3 border-t border-[var(--ui-303036)] space-y-1.5">
              <p className="text-xs font-medium text-[var(--ui-a1a1aa)]">Error Breakdown</p>
              {analytics.errorBreakdown.map((e) => (
                <div key={e.category} className="flex items-center justify-between text-xs">
                  <span className="font-mono text-[var(--ui-fca5a5)]">{e.category}</span>
                  <span className="font-mono tabular-nums text-[var(--ui-d4d4d8)]">{e.count}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Per-Key Health & Rate-Limit Table */}
      <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 border-b border-[var(--ui-303036)]">
          <div>
            <h2 className="text-sm font-semibold text-[var(--ui-fafafa)]">Per-Key Health & Rate Headroom</h2>
            <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">Live rolling 60-second RPM/TPM tracking and reliability across all configured API keys</p>
          </div>
          <button
            onClick={() => onNavigate('providers')}
            className="text-xs font-medium text-[var(--ui-a78bfa)] hover:text-[var(--ui-c4b5fd)] transition-colors whitespace-nowrap"
          >
            Manage Vault Keys
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[var(--ui-303036)] text-xs font-medium text-[var(--ui-a1a1aa)]">
                <th className="py-2.5 px-5">Key Label</th>
                <th className="py-2.5 px-4">Provider</th>
                <th className="py-2.5 px-4">Health</th>
                <th className="py-2.5 px-4 text-right">RPM Window</th>
                <th className="py-2.5 px-4 text-right">Success Rate</th>
                <th className="py-2.5 px-4 text-right">Avg Latency</th>
                <th className="py-2.5 px-5 text-right">Est. Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--ui-303036)] text-sm">
              {!analytics || analytics.keyPerformance.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-xs text-[var(--ui-a1a1aa)]">
                    No API keys configured yet. Add a provider key in Providers & Keys to monitor live headroom.
                  </td>
                </tr>
              ) : (
                analytics.keyPerformance.map((k) => (
                  <tr key={k.id} className="hover:bg-[var(--ui-27272d)]/60 transition-colors">
                    <td className="py-2.5 px-5">
                      <div className="font-medium text-[var(--ui-f1f5f9)]">{k.label}</div>
                      <div className="text-xs font-mono text-[var(--ui-85858f)]">{k.maskedKey}</div>
                    </td>
                    <td className="py-2.5 px-4 text-xs text-[var(--ui-d4d4d8)]">{k.providerName}</td>
                    <td className="py-2.5 px-4">
                      <HealthStatusLabel status={k.status} />
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-[var(--ui-d4d4d8)]">
                      {k.windowUsage?.rpmUsed ?? 0} / {k.rpmLimit}{' '}
                      <span className="text-[var(--ui-85858f)]">({k.windowUsage?.utilizationPct ?? 0}%)</span>
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-[var(--ui-e4e4e7)]">
                      {k.successRate.toFixed(1)}%
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-[var(--ui-d4d4d8)]">
                      {Math.round(k.avgLatencyMs)}ms
                    </td>
                    <td className="py-2.5 px-5 text-right font-mono tabular-nums text-xs text-[var(--ui-d4d4d8)]">
                      ${k.totalCostUsd.toFixed(4)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Request & Failover Log Table */}
      <section className="bg-[var(--ui-1d1d22)] border border-[var(--ui-303036)] rounded-lg overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 border-b border-[var(--ui-303036)]">
          <div>
            <h2 className="text-sm font-semibold text-[var(--ui-fafafa)]">Gateway Request Logs</h2>
            <p className="text-xs text-[var(--ui-a1a1aa)] mt-0.5">Select any row to inspect failover hops, retry timings, and token usage</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--ui-85858f)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter model or provider..."
                className="pl-8 pr-3 py-1.5 text-xs bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-e5ecf6)] placeholder:text-[var(--ui-85858f)] focus:outline-none focus:border-[var(--ui-a78bfa)] w-48"
              />
            </div>

            <div className="flex items-center p-0.5 bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md">
              {(['all', 'success', 'error', 'cache'] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setStatusFilter(f)}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors capitalize whitespace-nowrap ${
                    statusFilter === f ? 'bg-[var(--ui-29292f)] text-[var(--ui-fafafa)]' : 'text-[var(--ui-a1a1aa)] hover:text-[var(--ui-e4e4e7)]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>

            <button
              onClick={handleClearCache}
              className="px-2.5 py-1.5 text-xs font-medium text-[var(--ui-d4d4d8)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-414149)] transition-colors whitespace-nowrap"
            >
              Purge Cache
            </button>
            <button
              onClick={handleClearLogs}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[var(--ui-fca5a5)] bg-[var(--ui-27272d)] border border-[var(--ui-303036)] rounded-md hover:border-[var(--ui-ef4444)]/60 transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear Logs
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          {filteredLogs.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--ui-a1a1aa)]">
              No matching request logs found.
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--ui-303036)] text-xs font-medium text-[var(--ui-a1a1aa)]">
                  <th className="py-2.5 px-5">Time</th>
                  <th className="py-2.5 px-4">Requested → Resolved</th>
                  <th className="py-2.5 px-4">Provider · Key</th>
                  <th className="py-2.5 px-4">Outcome</th>
                  <th className="py-2.5 px-4 text-right">Hops</th>
                  <th className="py-2.5 px-4 text-right">Tokens</th>
                  <th className="py-2.5 px-5 text-right">Latency</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ui-303036)] text-xs">
                {filteredLogs.map((log) => (
                  <tr
                    key={log.id}
                    onClick={() => setSelectedLog(log)}
                    className="cursor-pointer hover:bg-[var(--ui-27272d)]/75 transition-colors"
                  >
                    <td className="py-2.5 px-5 font-mono tabular-nums text-[var(--ui-a1a1aa)] whitespace-nowrap">
                      {new Date(log.timestamp).toLocaleTimeString()}
                    </td>
                    <td className="py-2.5 px-4">
                      <span className="font-mono text-[var(--ui-a1a1aa)]">{log.requestedModel}</span>
                      <span className="mx-1.5 text-[var(--ui-52525b)]">→</span>
                      <span className="font-mono text-[var(--ui-f1f5f9)]">{log.resolvedModel}</span>
                    </td>
                    <td className="py-2.5 px-4 text-[var(--ui-d4d4d8)]">
                      {log.providerName} <span className="text-[var(--ui-52525b)]">·</span>{' '}
                      <span className="text-[var(--ui-a1a1aa)]">{log.keyLabel}</span>
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      {log.status === 'success' ? (
                        <span className="inline-flex items-center gap-1.5 text-[var(--ui-10b981)]">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {log.cacheHit ? 'Cache Hit' : log.streamed ? 'Stream 200' : 'HTTP 200'}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-[var(--ui-ef4444)]">
                          <XCircle className="w-3.5 h-3.5" />
                          HTTP {log.httpStatus}
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ui-d4d4d8)]">{log.attemptCount}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ui-d4d4d8)]">
                      {log.totalTokens.toLocaleString()}
                    </td>
                    <td className="py-2.5 px-5 text-right font-mono tabular-nums text-[var(--ui-f1f5f9)]">{log.latencyMs}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* Slide-over Trace Drawer */}
      {selectedLog && (
        <div
          onClick={() => setSelectedLog(null)}
          className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[1px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg bg-[var(--ui-202024)] border-l border-[var(--ui-303036)] h-full flex flex-col"
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--ui-303036)]">
              <div>
                <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">Request Routing Trace</h3>
                <p className="text-xs font-mono text-[var(--ui-a1a1aa)] mt-0.5">{selectedLog.id}</p>
              </div>
              <button
                onClick={() => setSelectedLog(null)}
                aria-label="Close trace drawer"
                className="p-1.5 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)] rounded-md hover:bg-[var(--ui-29292f)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-6 text-xs">
              <div className="grid grid-cols-2 gap-4 pb-5 border-b border-[var(--ui-303036)]">
                <div>
                  <p className="text-[var(--ui-85858f)]">Requested Model</p>
                  <p className="font-mono text-[var(--ui-f1f5f9)] mt-1">{selectedLog.requestedModel}</p>
                </div>
                <div>
                  <p className="text-[var(--ui-85858f)]">Resolved Target</p>
                  <p className="font-mono text-[var(--ui-f1f5f9)] mt-1">{selectedLog.resolvedModel}</p>
                </div>
                <div>
                  <p className="text-[var(--ui-85858f)]">Strategy · Cache</p>
                  <p className="text-[var(--ui-d4d4d8)] mt-1">
                    {selectedLog.strategy} · {selectedLog.cacheHit ? 'Cache Hit' : 'Live Upstream'}
                  </p>
                </div>
                <div>
                  <p className="text-[var(--ui-85858f)]">Tokens · Cost</p>
                  <p className="font-mono tabular-nums text-[var(--ui-d4d4d8)] mt-1">
                    {selectedLog.promptTokens} in / {selectedLog.completionTokens} out · ${selectedLog.costUsd.toFixed(5)}
                  </p>
                </div>
              </div>

              {selectedLog.errorMessage && (
                <div className="p-3 bg-[var(--ui-ef4444)]/10 border border-[var(--ui-ef4444)]/30 rounded-md text-[var(--ui-fca5a5)]">
                  <p className="font-medium">Failure Detail ({selectedLog.errorCategory || selectedLog.httpStatus})</p>
                  <p className="mt-1 font-mono break-words">{selectedLog.errorMessage}</p>
                </div>
              )}

              <div>
                <h4 className="font-semibold text-[var(--ui-e4e4e7)] mb-3">Failover & Attempt Chain ({selectedLog.attempts.length})</h4>
                {selectedLog.attempts.length === 0 ? (
                  <p className="text-[var(--ui-a1a1aa)]">Served directly from SQLite response cache without upstream calls.</p>
                ) : (
                  <div className="divide-y divide-[var(--ui-303036)] border border-[var(--ui-303036)] rounded-md">
                    {selectedLog.attempts.map((a, idx) => (
                      <div key={idx} className="p-3 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--ui-f1f5f9)]">
                            #{idx + 1} {a.providerName} · {a.keyLabel}
                          </span>
                          <span
                            className={`font-mono ${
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
                        <p className="font-mono text-[var(--ui-a1a1aa)]">{a.modelName}</p>
                        {a.error && <p className="text-[var(--ui-fca5a5)] break-words">{a.error}</p>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
