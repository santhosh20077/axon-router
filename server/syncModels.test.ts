import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OmniRouteDB } from './db.ts';
import { discoverProviderModels } from './adapters.ts';
import { OmniRouteEngine } from './router.ts';

function startMockUpstream(models: string[], failingModels: Set<string> = new Set()) {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model' })) }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (failingModels.has(body.model)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `model not found: ${body.model}`, type: 'not_found_error' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_test',
            object: 'chat.completion',
            model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: `ok:${body.model}` }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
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
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('discoverProviderModels fetches /models and filters non-chat utility models', async () => {
  const upstream = await startMockUpstream([
    'z-ai/glm-5.3-flash',
    'anthropic/claude-sonnet-5.5',
    'nvidia/nv-embedqa-mistral-7b-v2',
    'whisper-large-v3',
  ]);

  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-test-${Date.now()}-1.db`);
    const store = new OmniRouteDB(dbFile);
    const provider = store.createProvider({
      name: 'Test Upstream',
      type: 'custom',
      baseUrl: upstream.url,
    });

    const discovered = await discoverProviderModels({ provider, apiKey: 'test-key' });
    const ids = discovered.map((m) => m.modelName);
    assert.ok(ids.includes('z-ai/glm-5.3-flash'));
    assert.ok(ids.includes('anthropic/claude-sonnet-5.5'));
    assert.ok(!ids.includes('nvidia/nv-embedqa-mistral-7b-v2'));
    assert.ok(!ids.includes('whisper-large-v3'));

    const claude = discovered.find((m) => m.modelName === 'anthropic/claude-sonnet-5.5')!;
    assert.ok(claude.classes.includes('code'));
    assert.ok(claude.classes.includes('balanced'));

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});

test('syncProviderModels replaces invalid placeholder models and routes class:code cleanly', async () => {
  const upstream = await startMockUpstream(['openai/gpt-6.2-sol', 'z-ai/glm-5.3-flash'], new Set(['sandbase-default']));

  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-test-${Date.now()}-2.db`);
    const store = new OmniRouteDB(dbFile);
    store.updateProvider('prov_sandbase', { baseUrl: upstream.url, enabled: true });
    store.createApiKey({ providerId: 'prov_sandbase', label: 'test', rawKey: 'sk-test' });

    const engine = new OmniRouteEngine(store);
    const summary = await engine.syncProviderModels('prov_sandbase');

    assert.ok(summary.added >= 2);
    assert.ok(summary.disabled >= 1);

    const sandbaseModels = store.listModels('prov_sandbase');
    const placeholder = sandbaseModels.find((m) => m.modelName === 'sandbase-default');
    assert.equal(placeholder?.enabled, false);

    const completion = await engine.routeCompletion({
      model: 'class:code',
      messages: [{ role: 'user', content: 'hello' }],
      cache: false,
    });
    assert.ok(completion.choices[0]?.message.content?.startsWith('ok:'));

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});
