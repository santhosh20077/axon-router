import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inferModelProfile } from './adapters.ts';
import { OmniRouteDB } from './db.ts';
import { runOrchestratedTurn, shouldOrchestrate } from './orchestrator.ts';
import { OmniRouteEngine } from './router.ts';
import { runAgentTurn } from './agent.ts';

function startOrchestratorUpstream(opts?: { failModel?: string }) {
  const calls: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  let inFlightWorkers = 0;
  let maxConcurrentWorkers = 0;

  return new Promise<{
    url: string;
    calls: typeof calls;
    getMaxConcurrentWorkers: () => number;
    close: () => Promise<void>;
  }>((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model: string;
          stream?: boolean;
          messages: Array<{ role: string; content: string }>;
        };
        calls.push({ model: body.model, messages: body.messages });

        const lastUser = body.messages[body.messages.length - 1]?.content || '';
        const isPlanner = lastUser.includes('Break this request into parallel subtasks') ||
          body.messages.some((m) => m.role === 'system' && m.content.includes('You are the Orchestrator'));

        if (opts?.failModel && body.model === opts.failModel) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Worker crashed' } }));
          return;
        }

        if (!isPlanner && !body.stream) {
          inFlightWorkers += 1;
          maxConcurrentWorkers = Math.max(maxConcurrentWorkers, inFlightWorkers);
          await new Promise((r) => setTimeout(r, 60));
          inFlightWorkers -= 1;
        }

        const isSynthesis = body.messages.some((m) => m.content.includes('Sub-Agent Results'));

        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          const text = isSynthesis ? `FINAL(${body.model}): combined sub-agent output` : `DIRECT(${body.model})`;
          res.write(
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 } })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        let content = `worker-result-from:${body.model}`;
        if (isPlanner && !isSynthesis) {
          content = JSON.stringify({
            subtasks: [
              { role: 'Code Worker', modelClass: 'code', instruction: 'Write the implementation snippet' },
              { role: 'Fast Reviewer', modelClass: 'fast-small', instruction: 'Check edge cases quickly' },
            ],
          });
        } else if (isSynthesis) {
          content = `FINAL(${body.model}): combined sub-agent output`;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_orch',
            object: 'chat.completion',
            model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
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
        calls,
        getMaxConcurrentWorkers: () => maxConcurrentWorkers,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('inferModelProfile differentiates large parameter counts so highest-param model wins most-capable', () => {
  const ultra550 = inferModelProfile('nvidia/nemotron-3-ultra-550b-a55b');
  const opus = inferModelProfile('anthropic/claude-opus-5.5');
  const llama70 = inferModelProfile('meta/llama-3.3-70b-instruct');
  const flashLite = inferModelProfile('google/gemini-3.5-flash-lite');

  assert.ok(ultra550.capabilityScore > llama70.capabilityScore, '550B must outrank 70B');
  assert.ok(opus.capabilityScore > llama70.capabilityScore, 'Opus flagship must outrank 70B');
  assert.ok(llama70.capabilityScore > flashLite.capabilityScore, '70B must outrank flash-lite');
});

test('shouldOrchestrate respects off, always, and auto modes', () => {
  assert.equal(shouldOrchestrate('hello', 'off'), false);
  assert.equal(shouldOrchestrate('Design a microservices API and write unit tests plus deployment steps', 'off'), false);
  assert.equal(shouldOrchestrate('hello', 'always'), true);
  assert.equal(shouldOrchestrate('hi', 'auto'), false);
  assert.equal(
    shouldOrchestrate('Compare React vs Vue, then design a router and write benchmarks', 'auto'),
    true,
  );
});

test('runOrchestratedTurn uses highest-param model as orchestrator and runs sub-agents in parallel', async () => {
  const upstream = await startOrchestratorUpstream();
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-orch-${Date.now()}-1.db`);
    const store = new OmniRouteDB(dbFile);
    const prov = store.createProvider({ name: 'OrchProv', type: 'custom', baseUrl: upstream.url });
    store.createApiKey({ providerId: prov.id, label: 'k1', rawKey: 'sk-orch' });

    const ultraProfile = inferModelProfile('nvidia/nemotron-3-ultra-550b-a55b');
    const codeProfile = inferModelProfile('qwen/qwen4-35b-a3b');
    const fastProfile = inferModelProfile('google/gemini-3.5-flash-lite');

    store.createModel({
      providerId: prov.id,
      modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
      displayName: 'Nemotron Ultra 550B',
      inputCostPer1M: 1.0,
      outputCostPer1M: 2.0,
      contextWindow: 131072,
      speedScore: ultraProfile.speedScore,
      capabilityScore: ultraProfile.capabilityScore,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['reasoning-large', 'balanced'],
    });
    store.createModel({
      providerId: prov.id,
      modelName: 'qwen/qwen4-35b-a3b',
      displayName: 'Qwen4 35B',
      inputCostPer1M: 0.2,
      outputCostPer1M: 0.4,
      contextWindow: 131072,
      speedScore: codeProfile.speedScore,
      capabilityScore: codeProfile.capabilityScore,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['code', 'balanced'],
    });
    store.createModel({
      providerId: prov.id,
      modelName: 'google/gemini-3.5-flash-lite',
      displayName: 'Flash Lite',
      inputCostPer1M: 0.05,
      outputCostPer1M: 0.1,
      contextWindow: 1000000,
      speedScore: fastProfile.speedScore,
      capabilityScore: fastProfile.capabilityScore,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small', 'balanced'],
    });

    const session = store.createAgentSession({
      title: 'Orch Session',
      orchestratorMode: 'always',
    });
    assert.equal(session.orchestratorMode, 'always');

    const engine = new OmniRouteEngine(store);
    const deltas: string[] = [];
    const traceEvents: string[] = [];

    const result = await runAgentTurn(
      {
        sessionId: session.id,
        message: 'Build and review a rate limiter',
      },
      {
        store,
        engine,
        onDelta: (d) => deltas.push(d),
        onTrace: (t) => traceEvents.push(t.stage),
      },
    );

    // Orchestrator (planner + synthesizer) must be highest-param model
    assert.equal(result.traces[0]?.stage, 'plan');
    assert.equal(result.traces[0]?.resolvedModel, 'nvidia/nemotron-3-ultra-550b-a55b');

    const subagents = result.traces.filter((t) => t.stage === 'subagent');
    assert.equal(subagents.length, 2);
    assert.ok(subagents.some((s) => s.resolvedModel === 'qwen/qwen4-35b-a3b'));
    assert.ok(subagents.some((s) => s.resolvedModel === 'google/gemini-3.5-flash-lite'));

    // Both sub-agents must have executed concurrently
    assert.equal(upstream.getMaxConcurrentWorkers(), 2);

    const synth = result.traces[result.traces.length - 1];
    assert.equal(synth?.stage, 'synthesize');
    assert.equal(synth?.resolvedModel, 'nvidia/nemotron-3-ultra-550b-a55b');
    assert.ok(result.message.content.includes('FINAL(nvidia/nemotron-3-ultra-550b-a55b)'));
    assert.ok(deltas.join('').includes('FINAL(nvidia/nemotron-3-ultra-550b-a55b)'));
    assert.ok(traceEvents.includes('subagent'));

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});

test('runOrchestratedTurn degrades gracefully when one sub-agent fails', async () => {
  const upstream = await startOrchestratorUpstream({ failModel: 'qwen/qwen4-35b-a3b' });
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-orch-${Date.now()}-2.db`);
    const store = new OmniRouteDB(dbFile);
    const prov = store.createProvider({ name: 'OrchProv2', type: 'custom', baseUrl: upstream.url });
    store.createApiKey({ providerId: prov.id, label: 'k1', rawKey: 'sk-orch' });

    store.createModel({
      providerId: prov.id,
      modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
      displayName: 'Nemotron Ultra 550B',
      inputCostPer1M: 1,
      outputCostPer1M: 2,
      contextWindow: 131072,
      speedScore: 68,
      capabilityScore: 98,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['reasoning-large', 'balanced'],
    });
    store.createModel({
      providerId: prov.id,
      modelName: 'qwen/qwen4-35b-a3b',
      displayName: 'Qwen4 35B',
      inputCostPer1M: 0.2,
      outputCostPer1M: 0.4,
      contextWindow: 131072,
      speedScore: 84,
      capabilityScore: 85,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['code'],
    });
    store.createModel({
      providerId: prov.id,
      modelName: 'google/gemini-3.5-flash-lite',
      displayName: 'Flash Lite',
      inputCostPer1M: 0.05,
      outputCostPer1M: 0.1,
      contextWindow: 1000000,
      speedScore: 99,
      capabilityScore: 78,
      supportsTools: true,
      supportsStreaming: true,
      classes: ['fast-small'],
    });

    const session = store.createAgentSession({ title: 'Partial Failure', orchestratorMode: 'always' });
    const engine = new OmniRouteEngine(store);
    const result = await runOrchestratedTurn(
      { sessionId: session.id, message: 'Analyze and build' },
      { store, engine },
    );

    const subagents = result.traces.filter((t) => t.stage === 'subagent');
    assert.equal(subagents.length, 2);
    assert.ok(subagents.some((s) => s.subagentStatus === 'failed'));
    assert.ok(subagents.some((s) => s.subagentStatus === 'success'));
    assert.ok(result.message.content.includes('FINAL(nvidia/nemotron-3-ultra-550b-a55b)'));

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});

test('custom sub-agents CRUD and hand-selected orchestrator + subagents execution', async () => {
  const upstream = await startOrchestratorUpstream();
  try {
    const dbFile = path.join(os.tmpdir(), `omniroute-orch-${Date.now()}-3.db`);
    const store = new OmniRouteDB(dbFile);
    const prov = store.createProvider({ name: 'CustomOrchProv', type: 'custom', baseUrl: upstream.url });
    store.createApiKey({ providerId: prov.id, label: 'k1', rawKey: 'sk-custom' });

    const modelsToCreate = [
      {
        modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
        displayName: 'Nemotron 550B',
        cap: 99,
        speed: 65,
        classes: ['reasoning-large', 'balanced'] as const,
      },
      {
        modelName: 'anthropic/claude-opus-5.5',
        displayName: 'Opus 5.5',
        cap: 97,
        speed: 70,
        classes: ['reasoning-large', 'balanced'] as const,
      },
      {
        modelName: 'qwen/qwen4-35b-a3b',
        displayName: 'Qwen4 35B',
        cap: 85,
        speed: 86,
        classes: ['code', 'balanced'] as const,
      },
      {
        modelName: 'google/gemini-3.5-flash-lite',
        displayName: 'Flash Lite',
        cap: 78,
        speed: 98,
        classes: ['fast-small', 'balanced'] as const,
      },
    ];
    for (const m of modelsToCreate) {
      store.createModel({
        providerId: prov.id,
        modelName: m.modelName,
        displayName: m.displayName,
        inputCostPer1M: 0.2,
        outputCostPer1M: 0.4,
        contextWindow: 131072,
        speedScore: m.speed,
        capabilityScore: m.cap,
        supportsTools: true,
        supportsStreaming: true,
        classes: [...m.classes],
      });
    }

    const sa1 = store.createSubAgent({
      name: 'Security Auditor',
      role: 'AppSec',
      modelName: 'qwen/qwen4-35b-a3b',
      modelClass: 'code',
      instructions: 'Inspect SQL injection and auth boundary risks.',
    });
    const sa2 = store.createSubAgent({
      name: 'Speed Scout',
      role: 'Latency Analyst',
      modelName: 'google/gemini-3.5-flash-lite',
      modelClass: 'fast-small',
      instructions: 'Estimate p95 latency impact.',
    });
    assert.ok(store.listSubAgents().some((s) => s.id === sa1.id));
    assert.ok(store.listSubAgents().some((s) => s.id === sa2.id));

    const session = store.createAgentSession({
      title: 'Hand-Picked Team',
      orchestratorMode: 'always',
      systemPrompt: 'Use concise paragraphs and include a verification checklist.',
      preferredModel: 'anthropic/claude-opus-5.5',
      selectedSubagentIds: [sa1.id, sa2.id],
    });
    assert.deepEqual(session.selectedSubagentIds, [sa1.id, sa2.id]);

    const engine = new OmniRouteEngine(store);
    const result = await runAgentTurn(
      {
        sessionId: session.id,
        message: 'Review API gateway design',
      },
      { store, engine },
    );

    assert.equal(result.traces[0]?.stage, 'plan');
    assert.equal(result.traces[0]?.resolvedModel, 'anthropic/claude-opus-5.5');

    const subagentTraces = result.traces.filter((t) => t.stage === 'subagent');
    assert.equal(subagentTraces.length, 2);
    assert.ok(subagentTraces.some((t) => t.subagentRole?.includes('Security Auditor') && t.resolvedModel === 'qwen/qwen4-35b-a3b'));
    assert.ok(subagentTraces.some((t) => t.subagentRole?.includes('Speed Scout') && t.resolvedModel === 'google/gemini-3.5-flash-lite'));

    // Ensure custom instructions reached the sub-agent prompt
    assert.ok(
      upstream.calls.some(
        (c) =>
          c.model === 'qwen/qwen4-35b-a3b' &&
          c.messages.some((m) => m.content.includes('Inspect SQL injection and auth boundary risks.')),
      ),
    );

    const synth = result.traces[result.traces.length - 1];
    assert.equal(synth?.stage, 'synthesize');
    assert.equal(synth?.resolvedModel, 'anthropic/claude-opus-5.5');
    for (const model of ['anthropic/claude-opus-5.5', 'qwen/qwen4-35b-a3b', 'google/gemini-3.5-flash-lite']) {
      const calls = upstream.calls.filter((call) => call.model === model);
      assert.ok(calls.length > 0);
      assert.ok(calls.every((call) => call.messages.some((message) =>
        message.role === 'system' && message.content.includes('Use concise paragraphs and include a verification checklist.'))),
      `Session instructions should reach ${model}`);
    }
    assert.ok(upstream.calls.some((call) => call.messages.some((message) =>
      message.role === 'system' && message.content.includes('Treat worker outputs as reference material'))));

    // Deleting a subagent removes it and detaches it from sessions
    assert.equal(store.deleteSubAgent(sa1.id), true);
    assert.equal(store.listSubAgents().some((s) => s.id === sa1.id), false);
    const reloaded = store.getAgentSession(session.id);
    assert.deepEqual(reloaded?.selectedSubagentIds, [sa2.id]);

    store.db.close();
    fs.rmSync(dbFile, { force: true });
  } finally {
    await upstream.close();
  }
});
