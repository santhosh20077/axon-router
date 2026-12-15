import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { OmniRouteDB } from './db.ts';
import { OmniRouteEngine } from './router.ts';
import { invokeProviderStream } from './adapters.ts';

async function fixture() {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const model = JSON.parse(body).model;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: object) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    if (model === 'stalled') {
      send({ role: 'assistant' });
      const keepalive = setInterval(() => res.write(': keepalive\n\n'), 30);
      res.on('close', () => clearInterval(keepalive));
      return; // Remain open until the client times out.
    }
    if (model === 'steady') {
      for (let i = 0; i < 5; i++) {
        send({ content: 'x' });
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
    } else send({ content: 'Recovered' });
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const store = new OmniRouteDB(':memory:');
  const provider = store.createProvider({ name: 'Stream fixture', type: 'custom', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  return { server, store, provider, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.db.close();
  } };
}

test('active streams may exceed the idle timeout while continuing to send data', async () => {
  const f = await fixture();
  try {
    let content = '';
    for await (const chunk of invokeProviderStream({ provider: f.provider, apiKey: 'fixture', modelName: 'steady',
      request: { model: 'steady', messages: [{ role: 'user', content: 'Hello' }] }, timeoutMs: 250, completionId: 'test' })) {
      content += chunk.choices[0]?.delta.content || '';
    }
    assert.equal(content, 'xxxxx');
  } finally { await f.close(); }
});

test('a role-only stalled stream times out and fails over before exposing chunks', async () => {
  const f = await fixture();
  try {
    f.store.createApiKey({ providerId: f.provider.id, label: 'fixture', rawKey: 'fixture' });
    for (const [modelName, speedScore] of [['stalled', 99], ['healthy', 80]] as const) {
      f.store.createModel({ providerId: f.provider.id, modelName, displayName: modelName, speedScore,
        capabilityScore: 80, contextWindow: 8192, inputCostPer1M: 0, outputCostPer1M: 0,
        supportsTools: true, supportsStreaming: true, classes: ['code'] });
    }
    f.store.saveRoutingConfig({ ...f.store.getRoutingConfig(), requestTimeoutMs: 200, maxRetries: 1, baseBackoffMs: 1 });
    const engine = new OmniRouteEngine(f.store);
    let content = '';
    await engine.routeStream({ model: 'class:code', messages: [{ role: 'user', content: 'Hello' }], strategy: 'fastest' },
      (chunk) => { content += chunk.choices[0]?.delta.content || ''; });
    assert.equal(content, 'Recovered');
    assert.equal(f.store.listRequestLogs(1)[0].status, 'success');
  } finally { await f.close(); }
});
