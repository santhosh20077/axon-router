import test from 'node:test';
import assert from 'node:assert/strict';
import { OmniRouteDB } from './db.ts';
import { selectAutomaticLead } from './leadSelection.ts';
import { ProviderCallError } from './adapters.ts';
import { runOrchestratedTurn } from './orchestrator.ts';
import type { OmniRouteEngine } from './router.ts';

function measuredStore() {
  const store = new OmniRouteDB(':memory:');
  const provider = store.createProvider({ name: 'Fixture', type: 'custom', baseUrl: 'http://localhost:1234/v1' });
  store.createApiKey({ providerId: provider.id, label: 'fixture', rawKey: 'fixture' });
  for (const [modelName, capabilityScore] of [['primary', 99], ['backup', 85]] as const) {
    store.createModel({ providerId: provider.id, modelName, displayName: modelName, capabilityScore, speedScore: 80,
      contextWindow: 8192, inputCostPer1M: 0, outputCostPer1M: 0, supportsTools: true, supportsStreaming: true, classes: ['reasoning-large'] });
    for (let i = 0; i < 6; i++) store.insertRequestLog({ id: `${modelName}-${i}`, timestamp: new Date().toISOString(),
      requestedModel: modelName, resolvedModel: modelName, providerId: provider.id, providerName: provider.name,
      keyId: 'fixture', keyLabel: 'fixture', strategy: 'fastest', status: 'success', httpStatus: 200,
      errorCategory: null, errorMessage: null, promptTokens: 1, completionTokens: 1, totalTokens: 2,
      costUsd: 0, latencyMs: 5000, streamed: true, cacheHit: false, attemptCount: 1, attempts: [] });
  }
  return store;
}

function reply(content: string, model: string) {
  return { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    omniroute: { providerName: 'Fixture', resolvedModel: model, latencyMs: 1, costUsd: 0, attempts: [] } };
}

test('automatic planning retries a measured backup while pinned leads remain pinned', async () => {
  const store = measuredStore();
  try {
    const calls: string[] = [];
    const engine = { routeCompletion: async (req: { model: string }) => {
      calls.push(req.model);
      if (req.model === 'primary') throw new ProviderCallError('Timed out', 504, 'timeout', true);
      return reply('{"directAnswer":"Recovered"}', req.model);
    } } as unknown as OmniRouteEngine;
    const automatic = store.createAgentSession({ orchestratorMode: 'always', enabledTools: [] });
    const result = await runOrchestratedTurn({ sessionId: automatic.id, message: 'Hello' }, { store, engine });
    assert.equal(result.message.content, 'Recovered');
    assert.deepEqual(calls, ['primary', 'backup']);
    calls.length = 0;
    const pinned = store.createAgentSession({ orchestratorMode: 'always', preferredModel: 'primary', enabledTools: [] });
    await assert.rejects(runOrchestratedTurn({ sessionId: pinned.id, message: 'Hello' }, { store, engine }), /Timed out/);
    assert.deepEqual(calls, ['primary']);
  } finally { store.db.close(); }
});

test('streamed synthesis retries before content and never duplicates partial text', async () => {
  const store = measuredStore();
  try {
    for (const partial of [false, true]) {
      const calls: string[] = [];
      const deltas: string[] = [];
      const engine = {
        routeCompletion: async (req: { model: string; messages: Array<{ content: string }> }) => {
          const text = req.messages.at(-1)?.content || '';
          return reply(text.startsWith('Break this request') ? '{"subtasks":[{"role":"Worker","modelClass":"code","instruction":"Review"}]}' : 'Worker output', req.model);
        },
        routeStream: async (req: { model: string }, onChunk: (c: unknown) => void) => {
          calls.push(req.model);
          if (req.model === 'primary') {
            if (partial) onChunk({ choices: [{ delta: { content: 'Partial' } }] });
            throw new ProviderCallError('Timed out', 504, 'timeout', true);
          }
          onChunk({ choices: [{ delta: { content: 'Recovered' } }] });
        },
      } as unknown as OmniRouteEngine;
      const session = store.createAgentSession({ orchestratorMode: 'always', enabledTools: [] });
      const turn = runOrchestratedTurn({ sessionId: session.id, message: 'Review' }, { store, engine, onDelta: (d) => deltas.push(d) });
      if (partial) {
        await assert.rejects(turn, /Timed out/);
        assert.deepEqual(calls, ['primary']);
        assert.deepEqual(deltas, ['Partial']);
      } else {
        assert.equal((await turn).message.content, 'Recovered');
        assert.deepEqual(calls, ['primary', 'backup']);
        assert.deepEqual(deltas, ['Recovered']);
      }
    }
  } finally { store.db.close(); }
});

test('automatic lead prefers reliable measured models and ignores sparse samples', () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const provider = store.createProvider({ name: 'Fixture', type: 'custom', baseUrl: 'http://localhost:1234/v1' });
    store.createApiKey({ providerId: provider.id, label: 'fixture', rawKey: 'fixture' });
    for (const [modelName, capabilityScore] of [['slow', 99], ['reliable', 85], ['unmeasured', 100]] as const) {
      store.createModel({ providerId: provider.id, modelName, displayName: modelName, capabilityScore, speedScore: 80,
        contextWindow: 8192, inputCostPer1M: 0, outputCostPer1M: 0, supportsTools: true, supportsStreaming: true, classes: ['reasoning-large'] });
    }
    assert.equal(selectAutomaticLead(store), null);
    for (const model of ['slow', 'reliable']) for (let i = 0; i < 10; i++) {
      const failed = model === 'slow' && i < 3;
      store.insertRequestLog({ id: `${model}-${i}`, timestamp: new Date().toISOString(), requestedModel: model,
        resolvedModel: model, providerId: provider.id, providerName: provider.name, keyId: 'fixture', keyLabel: 'fixture',
        strategy: 'fastest', status: failed ? 'error' : 'success', httpStatus: failed ? 504 : 200,
        errorCategory: failed ? 'timeout' : null, errorMessage: null, promptTokens: 1, completionTokens: 1,
        totalTokens: 2, costUsd: 0, latencyMs: model === 'slow' ? 45000 : 5000, streamed: true,
        cacheHit: false, attemptCount: 1, attempts: [] });
    }
    assert.equal(selectAutomaticLead(store)?.model, 'reliable');
  } finally { store.db.close(); }
});
