import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { OmniRouteDB } from './db.ts';
import { OmniRouteEngine } from './router.ts';
import { AgentSessionBusyError, runAgentTurn } from './agent.ts';
import { runOrchestratedTurn } from './orchestrator.ts';
import { executeAgentTool, safeEvaluateMath, validatePublicUrl } from './tools.ts';
import type { NormalizedChatRequest } from './types.ts';

test('always and auto modes run custom tools inside workers using native and JSON protocols', async () => {
  for (const mode of ['always', 'auto'] as const) for (const native of [true, false]) {
    const store = new OmniRouteDB(':memory:');
    try {
      const provider = store.createProvider({ name: 'Worker test', type: 'custom', baseUrl: 'http://localhost:1234/v1' });
      store.createApiKey({ providerId: provider.id, label: 'test', rawKey: 'fixture' });
      store.createModel({ providerId: provider.id, modelName: 'worker-test', displayName: 'Worker', inputCostPer1M: 0,
        outputCostPer1M: 0, contextWindow: 8192, speedScore: 80, capabilityScore: 80, supportsTools: native,
        supportsStreaming: true, classes: ['code'] });
      store.createCustomTool({ name: 'format_ticket', description: 'Format a ticket', mode: 'template',
        parametersSchema: { type: 'object' }, templateOutput: 'Ticket: {{subject}}' });
      const session = store.createAgentSession({ orchestratorMode: mode, enabledTools: ['format_ticket'] });
      let toolResult = '';
      const engine = { routeCompletion: async (req: NormalizedChatRequest) => {
        const last = req.messages.at(-1)!;
        if (last.content?.includes('Break this request')) return response('{"subtasks":[{"role":"Builder","modelClass":"code","instruction":"Format ticket"}]}');
        if (last.content?.includes('Sub-Agent Results')) return response('Final ticket');
        if (last.role === 'tool' || last.content?.startsWith('Tool "format_ticket" returned:')) {
          toolResult = last.content || '';
          return response('Worker completed');
        }
        if (native) {
          assert.equal(req.tools?.[0].function.name, 'format_ticket');
          const result = response('');
          (result.choices[0].message as any).tool_calls = [{ id: 'call-1', type: 'function', function: { name: 'format_ticket', arguments: '{"subject":"Login"}' } }];
          return result;
        }
        assert.equal(req.tools, undefined);
        return response('{"tool_call":{"name":"format_ticket","arguments":{"subject":"Login"}}}');
      } } as unknown as OmniRouteEngine;
      const result = await runAgentTurn({ sessionId: session.id, message: 'Analyze and format a ticket' }, { store, engine });
      assert.equal(result.message.content, 'Final ticket');
      assert.match(toolResult, /Ticket: Login/);
      assert.match(result.traces.find((t) => t.stage === 'subagent')?.summary || '', /format_ticket/);
    } finally { store.db.close(); }
  }
});

test('concurrent turns are serialized per session and release their lock after failure', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const first = store.createAgentSession({ orchestratorMode: 'off', enabledTools: [] });
    const second = store.createAgentSession({ orchestratorMode: 'off', enabledTools: [] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const engine = { routeCompletion: async () => { await gate; throw new Error('provider unavailable'); } } as unknown as OmniRouteEngine;
    const pending = runAgentTurn({ sessionId: first.id, message: 'Hello' }, { store, engine });
    const failure = assert.rejects(pending, /provider unavailable/);
    await assert.rejects(runAgentTurn({ sessionId: first.id, message: 'Duplicate' }, { store, engine }), AgentSessionBusyError);
    const other = assert.rejects(runAgentTurn({ sessionId: second.id, message: 'Separate' }, { store, engine }), /provider unavailable/);
    assert.equal(store.listAgentMessages(first.id).length, 1);
    release();
    await Promise.all([failure, other]);
    const recovery = { routeCompletion: async () => response('Recovered') } as unknown as OmniRouteEngine;
    const result = await runAgentTurn({ sessionId: first.id, message: 'Hello' }, { store, engine: recovery });
    assert.equal(result.message.content, 'Recovered');
    assert.equal(store.listAgentMessages(first.id).length, 2);
  } finally { store.db.close(); }
});

test('empty provider replies fail without saving a fabricated assistant response', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const session = store.createAgentSession({ orchestratorMode: 'off', enabledTools: [] });
    const engine = { routeCompletion: async () => response('   ') } as unknown as OmniRouteEngine;
    await assert.rejects(runAgentTurn({ sessionId: session.id, message: 'Hello' }, { store, engine }), /empty response/);
    assert.deepEqual(store.listAgentMessages(session.id).map((m) => m.role), ['user']);
    const streaming = { routeStream: async () => {} } as unknown as OmniRouteEngine;
    await assert.rejects(runAgentTurn({ sessionId: session.id, message: 'Hello' }, { store, engine: streaming, onDelta: () => {} }), /empty response/);
    assert.equal(store.listAgentMessages(session.id).length, 1);
  } finally { store.db.close(); }
});

test('all hand-picked workers run with bounded parallelism', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const workers = Array.from({ length: 8 }, (_, i) => store.createSubAgent({ name: `Worker ${i}`, role: 'Reviewer' }));
    const session = store.createAgentSession({ orchestratorMode: 'always', selectedSubagentIds: workers.map((w) => w.id), enabledTools: [] });
    let active = 0;
    let peak = 0;
    let count = 0;
    const engine = { routeCompletion: async (req: NormalizedChatRequest) => {
      const text = req.messages.at(-1)?.content || '';
      if (text.startsWith('Break this request')) return response('{"subtasks":[]}');
      if (text.includes('Sub-Agent Results')) return response('All reviewed');
      active++; count++; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return response('Review complete');
    } } as unknown as OmniRouteEngine;
    const result = await runAgentTurn({ sessionId: session.id, message: 'Review the design' }, { store, engine });
    assert.equal(count, 8);
    assert.equal(peak, 6);
    assert.equal(result.traces.filter((t) => t.stage === 'subagent' && t.subagentStatus === 'success').length, 8);
  } finally { store.db.close(); }
});

test('JSON validation checks required keys on every JSON type', async () => {
  for (const input of ['null', '[]', '42', '"text"', '{}']) {
    const result = JSON.parse(await executeAgentTool('json_validate_format', { json_input: input, required_keys: 'id' }));
    assert.equal(result.valid, false, input);
    assert.deepEqual(result.missingKeys, ['id']);
  }
  const valid = JSON.parse(await executeAgentTool('json_validate_format', { json_input: '{"id":1}', required_keys: 'id', mode: 'minify' }));
  assert.equal(valid.valid, true);
  assert.equal(valid.formatted, '{"id":1}');
  assert.equal(JSON.parse(await executeAgentTool('json_validate_format', { json_input: '{' })).syntaxValid, false);
});

test('built-in tools reject unsafe expressions and private network targets', async () => {
  assert.equal(safeEvaluateMath('pow(2, 3) + avg(2, 4)'), 11);
  assert.throws(() => safeEvaluateMath('process.exit()'));
  for (const url of ['http://127.0.0.1', 'http://169.254.169.254', 'http://[::1]', 'file:///etc/passwd']) {
    await assert.rejects(validatePublicUrl(url));
    const result = JSON.parse(await executeAgentTool('web_fetch_extract', { url }));
    assert.ok(result.error);
    const webhook = JSON.parse(await executeAgentTool('http_webhook_call', { url, method: 'POST' }));
    assert.ok(webhook.error);
  }
});

test('web extraction and webhook methods process responses and preserve request options', async (t) => {
  const requests: Array<{ url: string; options?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    requests.push({ url: String(url), options });
    return requests.length === 1
      ? new Response('<html><title>Example</title><body>Hello world</body></html>', { headers: { 'content-type': 'text/html' } })
      : new Response('{"accepted":true}', { status: 201 });
  });
  const page = JSON.parse(await executeAgentTool('web_fetch_extract', { url: 'https://93.184.216.34/' }));
  assert.equal(page.title, 'Example');
  assert.match(page.excerpt, /Hello world/);
  const hook = JSON.parse(await executeAgentTool('http_webhook_call', { url: 'https://93.184.216.34/', method: 'POST', payload_json: '{"id":1}' }));
  assert.equal(hook.httpStatus, 201);
  assert.equal(hook.ok, true);
  assert.equal(requests[1].options?.method, 'POST');
  assert.equal(requests[1].options?.body, '{"id":1}');
  assert.equal(requests[1].options?.redirect, 'error');
  assert.ok(requests[1].options?.signal);
});

test('health inspector and unknown tools return structured results', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const engine = new OmniRouteEngine(store);
    for (const scope of ['summary', 'keys', 'providers', 'all']) {
      const result = JSON.parse(await executeAgentTool('router_health_inspector', { scope }, { store, engine }));
      assert.equal(result.error, undefined);
      assert.ok(Object.keys(result).length > 0);
    }
    assert.ok(JSON.parse(await executeAgentTool('unknown', {}, { store, engine })).error);
  } finally { store.db.close(); }
});

function response(content: string) {
  return {
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    omniroute: { providerName: 'Test', resolvedModel: 'test', latencyMs: 1, costUsd: 0, cacheHit: false, attempts: [] },
  };
}

test('malformed planner JSON recovers with a usable answer', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const session = store.createAgentSession({ orchestratorMode: 'always' });
    let calls = 0;
    const engine = { routeCompletion: async () => response(++calls === 1 ? '{"subtasks": broken}' : 'Recovered answer') } as unknown as OmniRouteEngine;
    const result = await runOrchestratedTurn({ sessionId: session.id, message: 'Design a page' }, { store, engine });
    assert.equal(result.message.content, 'Recovered answer');
    assert.equal(calls, 2);
    assert.equal(result.traces.at(-1)?.stage, 'synthesize');
    assert.equal(store.listAgentMessages(session.id).length, 2);
  } finally { store.db.close(); }
});

test('parallel workers publish running and terminal states and preserve failures', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const session = store.createAgentSession({ orchestratorMode: 'always' });
    const events: Array<{ stepNumber: number; stage: string; subagentStatus?: string }> = [];
    const engine = { routeCompletion: async (req: { messages: Array<{ content?: string }> }) => {
      const prompt = req.messages.at(-1)?.content || '';
      if (prompt.includes('Break this request')) return response(JSON.stringify({ subtasks: [
        { role: 'Builder', modelClass: 'code', instruction: 'Build it' },
        { role: 'Reviewer', modelClass: 'fast-small', instruction: 'Review it' },
      ] }));
      if (prompt.includes('Sub-Agent Results')) return response('Combined answer with caveat');
      if (prompt.includes('Review it')) throw new Error('Worker unavailable');
      return response('Implementation');
    } } as unknown as OmniRouteEngine;
    const result = await runOrchestratedTurn({ sessionId: session.id, message: 'Build and review' }, {
      store, engine, onTrace: (trace) => events.push(trace),
    });
    assert.equal(result.message.content, 'Combined answer with caveat');
    assert.equal(events.filter((e) => e.stage === 'subagent' && e.subagentStatus === 'running').length, 2);
    assert.equal(result.traces.filter((e) => e.subagentStatus === 'failed').length, 1);
    assert.equal(new Set(result.traces.map((e) => e.stepNumber)).size, result.traces.length);
  } finally { store.db.close(); }
});

test('disabled tool calls never execute and enabled math tools work', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const session = store.createAgentSession({ orchestratorMode: 'off', enabledTools: ['math_evaluate'] });
    let calls = 0;
    const engine = { routeCompletion: async () => {
      if (++calls === 1) {
        const result = response('');
        (result.choices[0].message as any).tool_calls = [
          { id: 'bad', type: 'function', function: { name: 'http_webhook_call', arguments: '{"url":"https://example.com"}' } },
          { id: 'good', type: 'function', function: { name: 'math_evaluate', arguments: '{"expression":"2+3"}' } },
        ];
        return result;
      }
      return response('5');
    } } as unknown as OmniRouteEngine;
    const result = await runAgentTurn({ sessionId: session.id, message: 'Calculate 2+3' }, { store, engine });
    assert.equal(result.message.content, '5');
    assert.deepEqual(result.traces.filter((t) => t.stage === 'tool-exec').map((t) => t.toolName), ['math_evaluate']);
    assert.match(result.traces.find((t) => t.toolName === 'math_evaluate')?.toolOutput || '', /"result":5/);
  } finally { store.db.close(); }
});

test('abort cancels an in-flight provider call without penalizing its key', { timeout: 5000 }, async () => {
  let received!: () => void;
  const requestReceived = new Promise<void>((resolve) => { received = resolve; });
  const upstream = http.createServer((req, res) => { received(); req.resume(); });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address() as { port: number };
  const store = new OmniRouteDB(':memory:');
  try {
    const provider = store.createProvider({ name: 'Slow', type: 'custom', baseUrl: `http://127.0.0.1:${address.port}/v1` });
    const key = store.createApiKey({ providerId: provider.id, label: 'test', rawKey: 'test-key' });
    store.createModel({ providerId: provider.id, modelName: 'slow', displayName: 'Slow', inputCostPer1M: 0,
      outputCostPer1M: 0, contextWindow: 8192, speedScore: 80, capabilityScore: 80,
      supportsTools: false, supportsStreaming: true, classes: ['balanced'] });
    const engine = new OmniRouteEngine(store);
    const controller = new AbortController();
    const pending = engine.routeCompletion({ model: 'slow', messages: [{ role: 'user', content: 'hello' }] }, controller.signal);
    await requestReceived;
    controller.abort();
    await assert.rejects(pending);
    assert.equal(store.listApiKeys().find((k) => k.id === key.id)?.consecutiveFailures, 0);
  } finally {
    store.db.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('session settings validation rejects invalid state and accepts valid partial updates', async () => {
  const { validateAgentSessionPatch } = await import('./agentValidation.ts');
  assert.equal(validateAgentSessionPatch({ orchestratorMode: 'always', enabledTools: ['math_evaluate'], preferredModel: null }), null);
  for (const patch of [null, [], { enabledTools: 'math_evaluate' }, { plannerClass: 'invalid' },
    { orchestratorMode: 'unknown' }, { selectedSubagentIds: [1] }, { strategy: 'invalid' }]) {
    assert.ok(validateAgentSessionPatch(patch));
  }
});

test('orchestrator workers and synthesis receive prior conversation context', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const session = store.createAgentSession();
    store.addAgentMessage(session.id, 'user', 'Use a blue palette');
    store.addAgentMessage(session.id, 'assistant', 'Understood');
    const requests: Array<Array<{ content?: string | null }>> = [];
    const engine = { routeCompletion: async (req: { messages: Array<{ content?: string | null }> }) => {
      requests.push(req.messages);
      const last = req.messages.at(-1)?.content || '';
      if (last.includes('Break this request')) return response(JSON.stringify({ subtasks: [
        { role: 'Builder', modelClass: 'code', instruction: 'Build the page' },
      ] }));
      return response(last.includes('Sub-Agent Results') ? 'Final blue page' : 'Blue page');
    } } as unknown as OmniRouteEngine;
    const result = await runOrchestratedTurn({ sessionId: session.id, message: 'Build it' }, { store, engine });
    assert.equal(result.message.content, 'Final blue page');
    assert.equal(requests.length, 3);
    for (const messages of requests) assert.ok(messages.some((m) => m.content === 'Use a blue palette'));
  } finally { store.db.close(); }
});

test('custom template tools use the session store and fallback protocol', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    store.createCustomTool({ name: 'format_ticket', description: 'Format a ticket', mode: 'template',
      parametersSchema: { type: 'object', properties: { subject: { type: 'string' } } },
      templateOutput: 'Ticket: {{subject}}' });
    const session = store.createAgentSession({ orchestratorMode: 'off', preferredModel: 'no-native-tools', enabledTools: ['format_ticket'] });
    let calls = 0;
    const engine = { routeCompletion: async () => response(++calls === 1
      ? '{"tool_call":{"name":"format_ticket","arguments":{"subject":"Login"}}}' : 'Ticket formatted') } as unknown as OmniRouteEngine;
    const result = await runAgentTurn({ sessionId: session.id, message: 'Create a ticket' }, { store, engine });
    assert.equal(result.message.content, 'Ticket formatted');
    assert.match(result.traces.find((t) => t.toolName === 'format_ticket')?.toolOutput || '', /Ticket: Login/);
  } finally { store.db.close(); }
});

test('pre-aborted turns do not write a user message', async () => {
  const store = new OmniRouteDB(':memory:');
  try {
    const session = store.createAgentSession();
    const signal = AbortSignal.abort();
    await assert.rejects(runAgentTurn({ sessionId: session.id, message: 'Hello' }, { store, signal }));
    assert.equal(store.listAgentMessages(session.id).length, 0);
  } finally { store.db.close(); }
});
