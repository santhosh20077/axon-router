import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverProviderModels, inferModelProfile } from './adapters.ts';
import { OmniRouteDB } from './db.ts';
import { OmniRouteEngine } from './router.ts';
import { runAgentTurn, shouldAttachToolsForPrompt } from './agent.ts';

function startLatencyUpstream() {
  const recordedBodies: Array<Record<string, unknown>> = [];
  return new Promise<{ url: string; recordedBodies: Array<Record<string, unknown>>; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'alibaba/qwen3-vl-30b-a3b-instruct' },
              { id: 'openai/gpt-oss-120b' },
              { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
              { id: 'z-ai/glm-5.3-flash' },
              { id: 'google/gemini-3.5-flash-lite' },
              { id: 'openai/gpt-oss-20b' },
              { id: 'nvidia/riva-translate-4b-instruct-v2' },
              { id: 'nvidia/ising-calibration-1.5-31b' },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        recordedBodies.push(body);
        if (body.model === 'missing-upstream-model') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 404, detail: 'Function abc: Not found for account' }));
          return;
        }
        if (body.model === 'slow-model') {
          await new Promise((r) => setTimeout(r, 120));
        }
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(
            `data: ${JSON.stringify({ id: 'chunk1', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'STREAM ' }, finish_reason: null }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ id: 'chunk2', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_speed',
            object: 'chat.completion',
            model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: `reply:${body.model}` }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        recordedBodies,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('discoverProviderModels accurately distinguishes fast flash/20b models from VL and 120b models', async () => {
  const upstream = await startLatencyUpstream();
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-speed-${Date.now()}-1.db`);
    const store = new OmniRouteDB(dbFile);
    const provider = store.createProvider({ name: 'Speed Test', type: 'custom', baseUrl: upstream.url });

    const discovered = await discoverProviderModels({ provider, apiKey: 'test-key' });
    const byName = new Map(discovered.map((m) => [m.modelName, m]));

    assert.equal(byName.has('nvidia/riva-translate-4b-instruct-v2'), false, 'Translation models must be excluded');
    assert.equal(byName.has('nvidia/ising-calibration-1.5-31b'), false, 'Calibration models must be excluded');

    const vl30b = byName.get('alibaba/qwen3-vl-30b-a3b-instruct')!;
    const oss120b = byName.get('openai/gpt-oss-120b')!;
    const superVl120b = byName.get('nvidia/nemotron-3.5-super-vl-120b-a12b')!;
    const glmFlash = byName.get('z-ai/glm-5.3-flash')!;
    const flashLite = byName.get('google/gemini-3.5-flash-lite')!;
    const oss20b = byName.get('openai/gpt-oss-20b')!;

    assert.ok(!vl30b.classes.includes('fast-small'), 'VL model must not be classified as fast-small');
    assert.ok(!oss120b.classes.includes('fast-small'), '120B model must not match 20b fast-small');
    assert.ok(!superVl120b.classes.includes('fast-small'), '120B VL model must not match 12b/fast-small');
    assert.ok(glmFlash.classes.includes('fast-small'));
    assert.ok(flashLite.classes.includes('fast-small'));
    assert.ok(oss20b.classes.includes('fast-small'));

    assert.ok(flashLite.speedScore > glmFlash.speedScore || flashLite.speedScore >= 95);
    assert.ok(glmFlash.speedScore > vl30b.speedScore);
    assert.ok(oss20b.speedScore > oss120b.speedScore);

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});

test('OmniRouteEngine fastest strategy uses per-model observed latency over same-provider ties', async () => {
  const upstream = await startLatencyUpstream();
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-speed-${Date.now()}-2.db`);
    const store = new OmniRouteDB(dbFile);
    const prov = store.createProvider({ name: 'SameProv', type: 'custom', baseUrl: upstream.url });
    store.createApiKey({ providerId: prov.id, label: 'k1', rawKey: 'sk-1' });
    store.createModel({
      providerId: prov.id,
      modelName: 'slow-model',
      displayName: 'Slow Model',
      inputCostPer1M: 0.1,
      outputCostPer1M: 0.1,
      contextWindow: 65536,
      speedScore: 98,
      capabilityScore: 80,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small', 'balanced'],
    });
    store.createModel({
      providerId: prov.id,
      modelName: 'fast-model',
      displayName: 'Fast Model',
      inputCostPer1M: 0.1,
      outputCostPer1M: 0.1,
      contextWindow: 65536,
      speedScore: 90,
      capabilityScore: 80,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small', 'balanced'],
    });

    const engine = new OmniRouteEngine(store);
    // Warm up slow-model so engine observes high latency
    await engine.routeCompletion({
      model: 'slow-model',
      messages: [{ role: 'user', content: 'hi' }],
      cache: false,
    });
    // Warm up fast-model so engine observes low latency
    await engine.routeCompletion({
      model: 'fast-model',
      messages: [{ role: 'user', content: 'hi' }],
      cache: false,
    });

    const res = await engine.routeCompletion({
      model: 'class:fast-small',
      preferred_provider: prov.id,
      strategy: 'fastest',
      messages: [{ role: 'user', content: 'test fastest' }],
      cache: false,
    });

    assert.equal(res.omniroute.resolvedModel, 'fast-model');

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});

test('AgentSession preferredModel persists and runAgentTurn routes directly to selected model', async () => {
  const upstream = await startLatencyUpstream();
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-speed-${Date.now()}-3.db`);
    const store = new OmniRouteDB(dbFile);
    const prov = store.createProvider({ name: 'DirectModelProv', type: 'custom', baseUrl: upstream.url });
    store.createApiKey({ providerId: prov.id, label: 'k1', rawKey: 'sk-1' });
    store.createModel({
      providerId: prov.id,
      modelName: 'z-ai/glm-5.3-flash',
      displayName: 'z-ai/glm-5.3-flash',
      inputCostPer1M: 0.1,
      outputCostPer1M: 0.1,
      contextWindow: 65536,
      speedScore: 95,
      capabilityScore: 85,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small', 'balanced', 'code'],
    });

    const session = store.createAgentSession({
      title: 'Pinned Model Session',
      preferredModel: 'z-ai/glm-5.3-flash',
    });
    assert.equal(session.preferredModel, 'z-ai/glm-5.3-flash');

    const fetched = store.getAgentSession(session.id);
    assert.equal(fetched?.preferredModel, 'z-ai/glm-5.3-flash');

    const engine = new OmniRouteEngine(store);
    const turn = await runAgentTurn(
      {
        sessionId: session.id,
        message: 'hello pinned',
      },
      { store, engine },
    );

    assert.equal(turn.message.content, 'reply:z-ai/glm-5.3-flash');
    assert.equal(turn.traces[0]?.resolvedModel, 'z-ai/glm-5.3-flash');

    const regenerated = await runAgentTurn(
      { sessionId: session.id, message: 'hello pinned' },
      { store, engine, regenerateMessageId: turn.message.id },
    );
    assert.equal(regenerated.message.id, turn.message.id);
    assert.equal(store.listAgentMessages(session.id).length, 2);
    await assert.rejects(
      runAgentTurn(
        { sessionId: session.id, message: 'hello pinned' },
        { store, engine, regenerateMessageId: 'missing' },
      ),
      /Only the latest response/,
    );


    store.addAgentMessage(session.id, 'user', 'retry unanswered prompt');
    await runAgentTurn({ sessionId: session.id, message: 'retry unanswered prompt' }, { store, engine });
    assert.equal(store.listAgentMessages(session.id).filter((m) => m.role === 'user' && m.content === 'retry unanswered prompt').length, 1);

    const cleared = store.updateAgentSession(session.id, { preferredModel: null });
    assert.equal(cleared?.preferredModel, null);

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});

test('shouldAttachToolsForPrompt skips tool schemas for simple chat and keeps them for tool tasks', async () => {
  assert.equal(shouldAttachToolsForPrompt('Say READY in one word', []), false);
  assert.equal(shouldAttachToolsForPrompt('Write a Python fibonacci function', []), false);
  assert.equal(shouldAttachToolsForPrompt('Inspect our live OmniRoute gateway health', []), true);
  assert.equal(shouldAttachToolsForPrompt('Calculate 12.5 * 4.2 + 15%', []), true);
  assert.equal(shouldAttachToolsForPrompt('Validate and pretty-print this JSON {"a":1}', []), true);
  assert.equal(shouldAttachToolsForPrompt('Fetch https://example.com summary', []), true);
  assert.equal(shouldAttachToolsForPrompt('Run my custom action', ['create_ticket']), true);

  const flashLite = inferModelProfile('google/gemini-3.5-flash-lite');
  const nemotron = inferModelProfile('nvidia/nemotron-3.5-lightning-30b-a3b');
  assert.ok(flashLite.speedScore > nemotron.speedScore);

  const upstream = await startLatencyUpstream();
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-speed-${Date.now()}-4.db`);
    const store = new OmniRouteDB(dbFile);
    const prov = store.createProvider({ name: 'FastChatProv', type: 'custom', baseUrl: upstream.url });
    store.createApiKey({ providerId: prov.id, label: 'k1', rawKey: 'sk-1' });
    store.createModel({
      providerId: prov.id,
      modelName: 'google/gemini-3.5-flash-lite',
      displayName: 'Flash Lite',
      inputCostPer1M: 0.1,
      outputCostPer1M: 0.1,
      contextWindow: 65536,
      speedScore: 99,
      capabilityScore: 80,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small', 'balanced', 'code'],
    });
    const session = store.createAgentSession({
      title: 'Fast Chat',
      preferredModel: 'google/gemini-3.5-flash-lite',
    });
    const engine = new OmniRouteEngine(store);
    await runAgentTurn({ sessionId: session.id, message: 'Say READY in one word' }, { store, engine });
    assert.equal(upstream.recordedBodies[0]?.tools, undefined, 'Simple chat should not send 5 tool schemas');

    const deltas: string[] = [];
    const streamed = await runAgentTurn(
      { sessionId: session.id, message: 'Say STREAM OK' },
      { store, engine, onDelta: (d) => deltas.push(d) },
    );
    assert.equal(deltas.join(''), 'STREAM OK');
    assert.equal(streamed.message.content, 'STREAM OK');
    assert.equal(streamed.traces[0]?.tokens, 7);

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});

test('OmniRouteEngine deprioritizes 404 model-not-found without degrading key health', async () => {
  const upstream = await startLatencyUpstream();
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-404-${Date.now()}.db`);
    const store = new OmniRouteDB(dbFile);
    const prov = store.createProvider({ name: 'MixedModels', type: 'custom', baseUrl: upstream.url });
    const key = store.createApiKey({ providerId: prov.id, label: 'k1', rawKey: 'sk-1' });
    store.createModel({
      providerId: prov.id,
      modelName: 'missing-upstream-model',
      displayName: 'Missing Model',
      inputCostPer1M: 0.1,
      outputCostPer1M: 0.1,
      contextWindow: 65536,
      speedScore: 99,
      capabilityScore: 80,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small'],
    });
    store.createModel({
      providerId: prov.id,
      modelName: 'working-fast-model',
      displayName: 'Working Fast Model',
      inputCostPer1M: 0.1,
      outputCostPer1M: 0.1,
      contextWindow: 65536,
      speedScore: 90,
      capabilityScore: 80,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small'],
    });

    const engine = new OmniRouteEngine(store);
    const first = await engine.routeCompletion({
      model: 'class:fast-small',
      preferred_provider: prov.id,
      strategy: 'fastest',
      messages: [{ role: 'user', content: 'hi' }],
      cache: false,
    });
    assert.equal(first.omniroute.resolvedModel, 'working-fast-model');
    const updatedKey = store.listApiKeys(prov.id).find((k) => k.id === key.id)!;
    assert.equal(updatedKey.status, 'available', '404 model-not-found must not degrade healthy API key');

    // Second call should skip missing-upstream-model immediately (0 failovers)
    const second = await engine.routeCompletion({
      model: 'class:fast-small',
      preferred_provider: prov.id,
      strategy: 'fastest',
      messages: [{ role: 'user', content: 'hi again' }],
      cache: false,
    });
    assert.equal(second.omniroute.resolvedModel, 'working-fast-model');
    assert.equal(second.omniroute.attempts.length, 1);

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});
