const base = process.env.AXON_SMOKE_URL || 'http://127.0.0.1:3188';
if (!['127.0.0.1', 'localhost'].includes(new URL(base).hostname)) throw new Error('Smoke setup requires a local isolated server');
async function post(path, body) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(path + ' returned ' + res.status);
  return res.json();
}
const provider = (await post('/api/providers', { name: 'Smoke fixture', type: 'custom', baseUrl: 'http://127.0.0.1:3191/v1' })).provider;
await post('/api/keys', { providerId: provider.id, label: 'fixture', rawKey: 'fixture-only', syncModels: false });
await post('/api/models', { providerId: provider.id, modelName: 'smoke-lead', classes: ['balanced', 'reasoning-large'] });
await post('/api/models', { providerId: provider.id, modelName: 'smoke-worker', classes: ['code', 'fast-small'] });
await post('/api/agent/sessions', { title: 'Smoke test', orchestratorMode: 'always', preferredModel: 'smoke-lead' });
console.log('Smoke fixture seeded at ' + base);
