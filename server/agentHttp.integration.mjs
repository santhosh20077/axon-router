import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, unlink, rmdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('isolated HTTP agent integration', { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'axon-integration-'));
  const appPort = await freePort();
  let mockPort = await freePort();
  while (mockPort === appPort) mockPort = await freePort();
  const base = `http://127.0.0.1:${appPort}`;
  const children = [];
  let logs = '';
  function launch(args, env) {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.stdout.on('data', (data) => { logs += data; });
    child.stderr.on('data', (data) => { logs += data; });
    return child;
  }
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
    for (const file of await readdir(dir)) await unlink(path.join(dir, file));
    await rmdir(dir);
  });
  launch(['server/fixtures/smoke-provider.mjs'], { MOCK_PROVIDER_PORT: String(mockPort) });
  launch(['--import', 'tsx', 'server.ts'], { PORT: String(appPort), OMNIROUTE_DB_PATH: path.join(dir, 'test.db'), NODE_ENV: 'production' });
  for (let i = 0; i < 150; i++) {
    try {
      const [app, mock] = await Promise.all([fetch(base + '/api/health'), fetch(`http://127.0.0.1:${mockPort}/v1/models`)]);
      if (app.ok && mock.ok) break;
    } catch { /* Wait for both local processes. */ }
    if (i === 149) throw new Error('Local servers did not start: ' + logs);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  async function request(route, method = 'GET', body) {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(res.ok, `${method} ${route}: ${res.status} ${res.ok ? '' : await res.text()}`);
    return res.json();
  }
  const health = await request('/api/health');
  assert.equal(typeof health.runtimeRevision, 'string');
  const { provider } = await request('/api/providers', 'POST', { name: 'Integration fixture', type: 'custom', baseUrl: `http://127.0.0.1:${mockPort}/v1` });
  await request('/api/keys', 'POST', { providerId: provider.id, label: 'fixture', rawKey: 'fixture-only', syncModels: false });
  for (const [modelName, classes] of [['smoke-lead', ['reasoning-large', 'balanced']], ['smoke-worker', ['code', 'fast-small']]]) {
    await request('/api/models', 'POST', { providerId: provider.id, modelName, classes });
  }
  await request('/api/agent/tools', 'POST', { name: 'format_ticket', description: 'Format a ticket', mode: 'template',
    parametersSchema: { type: 'object', properties: { subject: { type: 'string' } } }, templateOutput: 'Ticket: {{subject}}' });
  const { session } = await request('/api/agent/sessions', 'POST', { title: 'Integration', orchestratorMode: 'always',
    preferredModel: 'smoke-lead', enabledTools: ['format_ticket'] });
  const stream = await fetch(base + '/api/agent/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: session.id, message: 'SMOKE_CUSTOM analyze and format ticket' }) });
  assert.equal(stream.status, 200);
  const events = await stream.text();
  assert.match(events, /event: done/);
  assert.match(events, /"subagentStatus":"running"/);
  assert.match(events, /Tools: format_ticket/);
  const { messages } = await request(`/api/agent/sessions/${session.id}/messages`);
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(messages[1].content, 'Combined smoke response');
  const invalid = await fetch(base + `/api/agent/sessions/${session.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orchestratorMode: 'invalid' }) });
  assert.equal(invalid.status, 400);

  const { session: slowSession } = await request('/api/agent/sessions', 'POST', { title: 'Cancellation',
    orchestratorMode: 'off', preferredModel: 'smoke-lead', enabledTools: [] });
  const controller = new AbortController();
  const slow = await fetch(base + '/api/agent/stream', { method: 'POST', signal: controller.signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: slowSession.id, message: 'SMOKE_SLOW' }) });
  assert.equal(slow.status, 200);
  const runBody = JSON.stringify({ sessionId: slowSession.id, message: 'Recovery' });
  const run = () => fetch(base + '/api/agent/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: runBody });
  const busy = await run();
  assert.equal(busy.status, 409);
  controller.abort();
  let recovered;
  for (let i = 0; i < 50; i++) {
    recovered = await run();
    if (recovered.status !== 409) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(recovered.status, 200);
  const { messages: recoveredMessages } = await request(`/api/agent/sessions/${slowSession.id}/messages`);
  assert.deepEqual(recoveredMessages.map((m) => m.role), ['user', 'user', 'assistant']);

  const { session: partialSession } = await request('/api/agent/sessions', 'POST', { title: 'Partial stream',
    orchestratorMode: 'off', preferredModel: 'smoke-lead', enabledTools: [] });
  const partial = await fetch(base + '/api/agent/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: partialSession.id, message: 'SMOKE_PARTIAL' }) });
  const partialEvents = await partial.text();
  assert.match(partialEvents, /event: delta/);
  assert.match(partialEvents, /event: error/);
  assert.doesNotMatch(partialEvents, /event: done/);
  const { messages: partialMessages } = await request(`/api/agent/sessions/${partialSession.id}/messages`);
  assert.deepEqual(partialMessages.map((m) => m.role), ['user']);

  const workers = [];
  for (let i = 0; i < 9; i++) {
    const { subagent } = await request('/api/agent/subagents', 'POST', { name: `Reviewer ${i + 1}`,
      role: 'Review', modelName: 'smoke-worker', modelClass: 'code', instructions: 'Review the request.' });
    workers.push(subagent.id);
  }
  const { session: teamSession } = await request('/api/agent/sessions', 'POST', { title: 'Nine-agent team',
    orchestratorMode: 'always', preferredModel: 'smoke-lead', selectedSubagentIds: workers, enabledTools: [] });
  const teamStream = await fetch(base + '/api/agent/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: teamSession.id, message: 'SMOKE_TEAM review the architecture' }) });
  const teamEvents = await teamStream.text();
  assert.match(teamEvents, /event: done/);
  const running = [...teamEvents.matchAll(/"subagentStatus":"running"/g)];
  assert.ok(running.length >= 9);
  const traceEvents = teamEvents.split('\n\n').filter((event) => event.startsWith('event: trace\n'))
    .map((event) => JSON.parse(event.split('\n').find((line) => line.startsWith('data: ')).slice(6)))
    .filter((trace) => trace.stage === 'subagent');
  const active = new Set();
  let peak = 0;
  for (const trace of traceEvents) {
    if (trace.subagentStatus === 'running') active.add(trace.stepNumber);
    if (trace.subagentStatus === 'success' || trace.subagentStatus === 'failed') active.delete(trace.stepNumber);
    peak = Math.max(peak, active.size);
  }
  assert.equal(traceEvents.filter((trace) => trace.subagentStatus === 'queued').length, 9);
  assert.ok(peak <= 6);
  assert.equal(active.size, 0);
  const { messages: teamMessages } = await request(`/api/agent/sessions/${teamSession.id}/messages`);
  const traces = teamMessages.at(-1).traces;
  const completedWorkers = traces.filter((trace) => trace.stage === 'subagent' && trace.subagentStatus === 'success');
  assert.equal(completedWorkers.length, 9);
  assert.equal(new Set(completedWorkers.map((trace) => trace.stepNumber)).size, 9);
});
