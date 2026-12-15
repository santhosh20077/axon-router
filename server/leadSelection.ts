import type { OmniRouteDB } from './db.ts';

/** Prefer measured reliability and latency when choosing an automatic lead. */
export function selectAutomaticLead(store: OmniRouteDB, excluded: ReadonlySet<string> = new Set()): { model: string; providerId: string } | null {
  const providers = new Set(store.listProviders().filter((p) => p.enabled).map((p) => p.id));
  const keyed = new Set(store.listApiKeys().filter((k) => k.enabled && k.status !== 'dead' && providers.has(k.providerId)).map((k) => k.providerId));
  const observations = new Map<string, { success: number; total: number; latency: number }>();
  for (const log of store.listRequestLogs(500)) {
    const key = `${log.providerId}:${log.resolvedModel.toLowerCase()}`;
    const stats = observations.get(key) ?? { success: 0, total: 0, latency: 0 };
    stats.total++;
    if (log.status === 'success') { stats.success++; stats.latency += log.latencyMs; }
    observations.set(key, stats);
  }
  const ranked = store.listModels().filter((m) => m.enabled && keyed.has(m.providerId) && !excluded.has(`${m.providerId}:${m.modelName.toLowerCase()}`) && m.capabilityScore >= 80 &&
    m.classes.some((c) => c === 'reasoning-large' || c === 'code')).flatMap((m) => {
    const stats = observations.get(`${m.providerId}:${m.modelName.toLowerCase()}`);
    if (!stats || stats.success < 5 || stats.success / stats.total < 0.85) return [];
    const reliability = (stats.success + 2) / (stats.total + 4);
    const latencyScore = 1 / (1 + stats.latency / stats.success / 10_000);
    const score = 0.40 * (m.capabilityScore / 100) + 0.45 * reliability + 0.15 * latencyScore;
    return [{ model: m.modelName, providerId: m.providerId, score }];
  });
  ranked.sort((a, b) => b.score - a.score || a.model.localeCompare(b.model));
  return ranked.length ? { model: ranked[0].model, providerId: ranked[0].providerId } : null;
}
