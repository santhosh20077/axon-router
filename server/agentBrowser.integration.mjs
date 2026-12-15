import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, unlink, rmdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

async function freePort() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test('production browser navigation and interrupted-response recovery', { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'axon-browser-test-'));
  const appPort = await freePort();
  let mockPort = await freePort();
  while (mockPort === appPort) mockPort = await freePort();
  const base = `http://127.0.0.1:${appPort}`;
  const children = [];
  let browser;
  let logs = '';
  function launch(args, env) {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.stdout.on('data', (data) => { logs += data; });
    child.stderr.on('data', (data) => { logs += data; });
  }
  t.after(async () => {
    await browser?.close();
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit'); child.kill(); await exited;
      }
    }
    for (const file of await readdir(dir)) await unlink(path.join(dir, file));
    await rmdir(dir);
  });
  launch(['server/fixtures/smoke-provider.mjs'], { MOCK_PROVIDER_PORT: String(mockPort) });
  launch(['--import', 'tsx', 'server.ts'], { PORT: String(appPort), OMNIROUTE_DB_PATH: path.join(dir, 'test.db'), NODE_ENV: 'production' });
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok && (await fetch(`http://127.0.0.1:${mockPort}/v1/models`)).ok) break;
    } catch { /* Wait for local startup. */ }
    if (i === 149) throw new Error('Local servers did not start: ' + logs);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  async function post(route, body) {
    const res = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok(res.ok, `${route} returned ${res.status}`);
    return res.json();
  }
  const { provider } = await post('/api/providers', { name: 'Browser fixture', type: 'custom', baseUrl: `http://127.0.0.1:${mockPort}/v1` });
  await post('/api/keys', { providerId: provider.id, label: 'fixture', rawKey: 'fixture-only', syncModels: false });
  await post('/api/models', { providerId: provider.id, modelName: 'smoke-lead', classes: ['balanced', 'reasoning-large'] });
  await post('/api/models', { providerId: provider.id, modelName: 'smoke-worker', classes: ['code', 'fast-small'] });
  const { session } = await post('/api/agent/sessions', { title: 'Browser recovery', orchestratorMode: 'off', preferredModel: 'smoke-lead', enabledTools: [] });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(base);
  await page.getByRole('button', { name: /Browser recovery/, pressed: true }).waitFor();
  const input = page.getByRole('textbox', { name: 'Message to agent' });
  await input.fill('SMOKE_PARTIAL check');
  await input.press('Enter');
  await page.getByText('Partial answer', { exact: true }).waitFor();
  await page.getByText('Incomplete response', { exact: false }).waitFor();
  assert.ok(await page.getByRole('button', { name: 'Copy', exact: true }).isVisible());
  await page.getByRole('button', { name: 'Choose a model to retry' }).click();
  await page.getByRole('button', { name: /smoke-worker code/ }).click();
  await page.getByText('Smoke response', { exact: true }).waitFor();
  const { messages } = await (await fetch(base + `/api/agent/sessions/${session.id}/messages`)).json();
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  await input.fill('SMOKE_HTML_PREVIEW');
  await input.press('Enter');
  const htmlFrame = page.frameLocator('iframe[title="Code preview"]').last();
  await htmlFrame.getByRole('button', { name: 'Click me' }).click();
  await htmlFrame.getByRole('button', { name: 'Clicked' }).waitFor();
  assert.equal(await page.locator('iframe[title="Code preview"]').last().getAttribute('sandbox'), 'allow-scripts');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download code' }).first().click();
  assert.equal((await downloadPromise).suggestedFilename(), 'snippet.html');
  await page.getByRole('button', { name: 'Mobile preview' }).last().click();
  assert.equal(await page.locator('iframe[title="Code preview"]').last().getAttribute('class'), 'is-mobile');
  await page.getByRole('button', { name: 'View code' }).last().click();
  await page.getByText('<button id="counter"', { exact: false }).last().waitFor();
  await input.fill('SMOKE_REACT_PREVIEW');
  await input.press('Enter');
  await page.frameLocator('iframe[title="Code preview"]').last().getByRole('heading', { name: 'React preview works' }).waitFor();
  await page.getByRole('button', { name: /Sub-Agents \(/ }).click();
  await page.getByRole('button', { name: 'Add Sub-Agent', exact: true }).click();
  await page.getByPlaceholder('e.g. Security Auditor').fill('Browser Reviewer');
  await page.getByPlaceholder('e.g. AppSec & Auth Boundaries').fill('Review');
  await page.getByRole('button', { name: 'Add Sub-Agent', exact: true }).last().click();
  await page.getByRole('button', { name: 'Edit Browser Reviewer' }).click();
  await page.getByPlaceholder('What should this sub-agent focus on when the orchestrator delegates a task to it?').fill('Check correctness');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await input.fill('Review the architecture');
  await input.press('Enter');
  await page.getByText('Combined smoke response', { exact: true }).waitFor();
  const refreshed = await (await fetch(base + `/api/agent/sessions/${session.id}/messages`)).json();
  assert.ok(refreshed.messages.at(-1).traces.some((trace) => trace.stage === 'subagent' && trace.subagentStatus === 'success'));
  const team = [];
  for (let i = 0; i < 9; i++) {
    const { subagent } = await post('/api/agent/subagents', { name: `Team reviewer ${i + 1}`, role: 'Review',
      modelName: 'smoke-worker', modelClass: 'code' });
    team.push(subagent.id);
  }
  const { session: teamSession } = await post('/api/agent/sessions', { title: 'Nine-agent UI', orchestratorMode: 'always',
    preferredModel: 'smoke-lead', selectedSubagentIds: team, enabledTools: [] });
  await page.reload();
  await page.getByRole('button', { name: /Nine-agent UI/, pressed: true }).waitFor();
  await input.fill('SMOKE_TEAM review the architecture');
  await input.press('Enter');
  await page.getByText('Queued', { exact: true }).first().waitFor();
  await page.getByText('Combined smoke response', { exact: true }).waitFor();
  const teamMessages = await (await fetch(base + `/api/agent/sessions/${teamSession.id}/messages`)).json();
  assert.equal(teamMessages.messages.at(-1).traces.filter((trace) => trace.stage === 'subagent').length, 9);
  await input.fill('SMOKE_SLOW stop this run');
  await input.press('Enter');
  await page.getByText('Planning with smoke-lead', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Stop response' }).click();
  await page.getByRole('button', { name: 'Stop response' }).waitFor({ state: 'hidden' });
  const stopped = await (await fetch(base + `/api/agent/sessions/${teamSession.id}/messages`)).json();
  assert.equal(stopped.messages.at(-1).role, 'user');
  for (const [button, heading] of [['Overview & Analytics', 'Overview'], ['Providers & Keys', 'Providers & keys'],
    ['Routing & Fallbacks', 'Routing studio'], ['Gateway & Rust Engine', 'Gateway playground'], ['Agent Studio', null]]) {
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: button }).click();
    if (heading) await page.getByRole('heading', { name: heading, exact: true }).first().waitFor();
    else await input.waitFor();
  }
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await page.getByRole('button', { name: 'Toggle Trace & Config panel' }).click();
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search built-in tools' }).fill('MDN');
  await page.getByText('MDN documentation search', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Enable coding tools' }).click();
  await page.getByText('Coding tools enabled', { exact: true }).waitFor();
  const configured = await (await fetch(base + `/api/agent/sessions/${teamSession.id}/messages`)).json();
  assert.ok(configured.session.enabledTools.includes('osv_dependency_check'));
  await page.getByRole('button', { name: 'Close inspector' }).click();
  await page.route('**/api/health', (route) => route.fulfill({ json: { ok: true, service: 'OmniRoute-Lite' } }));
  await page.reload();
  await page.getByText('AXON server update needed', { exact: true }).waitFor();
  await page.unroute('**/api/health');
  await page.getByRole('button', { name: 'Check again' }).click();
  await page.getByText('AXON server update needed', { exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});
