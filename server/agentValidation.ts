import type { ModelClassId, OrchestratorMode, RoutingStrategy } from './types.ts';

const classes: ModelClassId[] = ['fast-small', 'balanced', 'reasoning-large', 'code', 'tool-use'];
const modes: OrchestratorMode[] = ['off', 'auto', 'always'];
const strategies: RoutingStrategy[] = ['cheapest', 'fastest', 'most-capable', 'round-robin', 'weighted', 'manual-priority'];

/** Validate partial updates before they reach SQLite and the chat UI. */
export function validateAgentSessionPatch(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Session settings must be an object';
  const p = value as Record<string, unknown>;
  for (const key of ['title', 'systemPrompt']) {
    if (p[key] !== undefined && typeof p[key] !== 'string') return `${key} must be a string`;
  }
  if (p.preferredModel !== undefined && p.preferredModel !== null && typeof p.preferredModel !== 'string') return 'preferredModel must be a string or null';
  for (const key of ['plannerClass', 'executionClass']) {
    if (p[key] !== undefined && !classes.includes(p[key] as ModelClassId)) return `Invalid ${key}`;
  }
  if (p.orchestratorMode !== undefined && !modes.includes(p.orchestratorMode as OrchestratorMode)) return 'Invalid orchestratorMode';
  if (p.strategy !== undefined && !strategies.includes(p.strategy as RoutingStrategy)) return 'Invalid strategy';
  for (const key of ['selectedSubagentIds', 'enabledTools']) {
    if (p[key] !== undefined && (!Array.isArray(p[key]) || !(p[key] as unknown[]).every((v) => typeof v === 'string' && v.length > 0))) {
      return `${key} must be an array of nonempty strings`;
    }
  }
  return null;
}
