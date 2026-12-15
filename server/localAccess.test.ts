import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { createLocalAccessGuard } from './localAccess.ts';

test('local control plane rejects untrusted hosts and cross-site writes', async () => {
  const app = express();
  app.use(createLocalAccessGuard('console.example.test'));
  app.all('*', (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  function request(method: string, headers: Record<string, string>) {
    return new Promise<number>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/api/test', method, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  }
  try {
    assert.equal(await request('GET', { host: `127.0.0.1:${port}` }), 200);
    assert.equal(await request('GET', { host: 'evil.example', 'x-forwarded-host': 'localhost' }), 403);
    assert.equal(await request('POST', { host: `localhost:${port}`, origin: 'https://evil.example' }), 403);
    assert.equal(await request('POST', { host: `localhost:${port}`, 'sec-fetch-site': 'cross-site' }), 403);
    assert.equal(await request('POST', { host: `localhost:${port}`, origin: `http://localhost:${port}` }), 200);
    assert.equal(await request('POST', { host: 'console.example.test', origin: 'https://console.example.test' }), 200);
    assert.equal(await request('POST', { host: `127.0.0.1:${port}` }), 200);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});
