import type { OmniRouteDB } from './db.ts';
import { AGENT_TIMEOUT_MS } from './agentTiming.ts';
import type { OmniRouteEngine } from './router.ts';
import type { NormalizedChatResponse, NormalizedMessage, RoutingStrategy } from './types.ts';
import { executeAgentTool, getActiveToolDefinitions } from './tools.ts';
import { buildPromptToolFallbackInstruction, tryParseFallbackToolCall } from './toolProtocol.ts';

export async function runWorkerWithTools(input: {
  model: string; messages: NormalizedMessage[]; strategy: RoutingStrategy; enabledTools: string[];
}, deps: { store: OmniRouteDB; engine: OmniRouteEngine; signal?: AbortSignal; onTool?: (name: string) => void }): Promise<NormalizedChatResponse> {
  const { store, engine, signal } = deps;
  const definitions = getActiveToolDefinitions(input.enabledTools, store);
  const messages = input.messages.map((m) => ({ ...m }));
  const enabledProviders = new Set(store.listProviders().filter((p) => p.enabled).map((p) => p.id));
  const keyedProviders = new Set(store.listApiKeys().filter((k) => k.enabled && enabledProviders.has(k.providerId)).map((k) => k.providerId));
  const candidates = store.listModels().filter((m) => m.enabled && keyedProviders.has(m.providerId) &&
    (input.model.startsWith('class:') ? m.classes.includes(input.model.slice(6) as never) : m.modelName.toLowerCase() === input.model.toLowerCase()));
  const native = candidates.length > 0 && candidates.every((m) => m.supportsTools);
  if (definitions.length && !native) {
    messages[0].content = `${messages[0].content ?? ''}\n\n${buildPromptToolFallbackInstruction(definitions)}`;
  }
  const allowed = new Set(definitions.map((d) => d.function.name));
  for (let step = 0; step < 4; step++) {
    signal?.throwIfAborted();
    const result = await engine.routeCompletion({ model: input.model, timeoutMs: AGENT_TIMEOUT_MS, messages, strategy: input.strategy, cache: false,
      tools: definitions.length && native ? definitions : undefined,
      tool_choice: definitions.length && native ? 'auto' : undefined,
    }, signal);
    const reply = result.choices[0]?.message;
    const calls = reply?.tool_calls ?? [];
    const fallback = !native && definitions.length ? tryParseFallbackToolCall(reply?.content ?? null) : null;
    if (!calls.length && !fallback) return result;
    if (calls.length) {
      messages.push({ role: 'assistant', content: reply.content, tool_calls: calls });
      for (const call of calls) {
        signal?.throwIfAborted();
        let args: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(call.function.arguments || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        } catch { /* Invalid arguments are reported to the model. */ }
        const output = !allowed.has(call.function.name) ? JSON.stringify({ error: 'Tool is not enabled' })
          : !args ? JSON.stringify({ error: 'Tool arguments must be a JSON object' })
          : (deps.onTool?.(call.function.name), await executeAgentTool(call.function.name, args, { store, engine, signal }));
        messages.push({ role: 'tool', name: call.function.name, tool_call_id: call.id, content: output });
      }
    } else if (fallback) {
      const output = !allowed.has(fallback.name) ? JSON.stringify({ error: 'Tool is not enabled' })
        : (deps.onTool?.(fallback.name), await executeAgentTool(fallback.name, fallback.arguments, { store, engine, signal }));
      messages.push({ role: 'assistant', content: reply?.content ?? '' });
      messages.push({ role: 'user', content: `Tool "${fallback.name}" returned:\n${output}\nContinue or give the final answer.` });
    }
  }
  signal?.throwIfAborted();
  return engine.routeCompletion({ model: input.model, timeoutMs: AGENT_TIMEOUT_MS, messages: [...messages, { role: 'user', content: 'Provide the final answer using the available tool results.' }], strategy: input.strategy, cache: false }, signal);
}
