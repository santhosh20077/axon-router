import crypto from 'node:crypto';
import { GoogleGenAI, Type, type FunctionDeclaration } from '@google/genai';
import type {
  ModelCatalogEntry,
  ModelClassId,
  NormalizedChatRequest,
  NormalizedMessage,
  NormalizedStreamChunk,
  NormalizedToolCall,
  NormalizedToolDefinition,
  NormalizedUsage,
  ProviderRecord,
} from './types.ts';

export class ProviderCallError extends Error {
  public readonly httpStatus: number;
  public readonly category: 'auth' | 'rate_limit' | 'timeout' | 'server' | 'bad_request' | 'network';
  public readonly retryable: boolean;

  constructor(
    message: string,
    httpStatus: number,
    category: 'auth' | 'rate_limit' | 'timeout' | 'server' | 'bad_request' | 'network',
    retryable: boolean,
  ) {
    super(message);
    this.name = 'ProviderCallError';
    this.httpStatus = httpStatus;
    this.category = category;
    this.retryable = retryable;
  }
}

export interface AdapterResult {
  content: string | null;
  toolCalls?: NormalizedToolCall[];
  finishReason: 'stop' | 'length' | 'tool_calls' | 'error';
  usage: NormalizedUsage;
}

function classifyHttpError(status: number, message: string): ProviderCallError {
  // OpenAI-compatible providers commonly wrap the useful message in JSON.
  const separator = message.indexOf(': {');
  if (separator >= 0) {
    try {
      const payload = JSON.parse(message.slice(separator + 2)) as { error?: string | { message?: string }; message?: string };
      const detail = typeof payload.error === 'string' ? payload.error : payload.error?.message || payload.message;
      if (typeof detail === 'string') message = message.slice(0, separator) + ': ' + detail.slice(0, 240);
    } catch { /* Keep the original bounded response when JSON is incomplete. */ }
  }
  if (status === 503 && /Cloudflare Playground needs Playwright/i.test(message)) {
    return new ProviderCallError(
      'The selected OmniRoute provider needs a browser runtime on its server. Select another model or configure Playwright and Chromium on that provider.',
      status, 'server', true,
    );
  }
  if (status === 401 || status === 403) {
    return new ProviderCallError(message, status, 'auth', true);
  }
  if (status === 429) {
    return new ProviderCallError(message, status, 'rate_limit', true);
  }
  if (status === 408 || status === 504) {
    return new ProviderCallError(message, status, 'timeout', true);
  }
  if (status >= 500) {
    return new ProviderCallError(message, status, 'server', true);
  }
  return new ProviderCallError(message, status, 'bad_request', false);
}

function mapJsonSchemaToGeminiType(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') {
    return { type: Type.OBJECT, properties: {} };
  }
  const rawType = String(schema.type || 'object').toLowerCase();
  let mappedType: Type = Type.STRING;
  switch (rawType) {
    case 'object':
      mappedType = Type.OBJECT;
      break;
    case 'array':
      mappedType = Type.ARRAY;
      break;
    case 'number':
      mappedType = Type.NUMBER;
      break;
    case 'integer':
      mappedType = Type.INTEGER;
      break;
    case 'boolean':
      mappedType = Type.BOOLEAN;
      break;
    default:
      mappedType = Type.STRING;
  }

  const out: Record<string, unknown> = { type: mappedType };
  if (typeof schema.description === 'string') {
    out.description = schema.description;
  }
  if (Array.isArray(schema.enum)) {
    out.enum = schema.enum;
  }
  if (mappedType === Type.OBJECT) {
    const props = (schema.properties as Record<string, Record<string, unknown>>) || {};
    const mappedProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      mappedProps[k] = mapJsonSchemaToGeminiType(v);
    }
    // Gemini Type.OBJECT cannot be empty; ensure at least one property if none provided
    if (Object.keys(mappedProps).length === 0) {
      mappedProps.input = { type: Type.STRING, description: 'Optional input value' };
    }
    out.properties = mappedProps;
    if (Array.isArray(schema.required) && schema.required.length > 0) {
      out.required = schema.required;
    }
  } else if (mappedType === Type.ARRAY && schema.items && typeof schema.items === 'object') {
    out.items = mapJsonSchemaToGeminiType(schema.items as Record<string, unknown>);
  }
  return out;
}

function toGeminiFunctionDeclarations(tools: NormalizedToolDefinition[] | undefined): FunctionDeclaration[] {
  if (!tools || tools.length === 0) return [];
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description || `Execute ${t.function.name}`,
    parameters: mapJsonSchemaToGeminiType(t.function.parameters) as FunctionDeclaration['parameters'],
  }));
}

function buildGeminiPayload(messages: NormalizedMessage[]) {
  const systemParts: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === 'user') {
      contents.push({
        role: 'user',
        parts: [{ text: msg.content ?? '' }],
      });
    } else if (msg.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.content) parts.push({ text: msg.content });
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        for (const tc of msg.tool_calls) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.function.arguments || '{}');
          } catch {
            parsedArgs = { raw: tc.function.arguments };
          }
          parts.push({
            functionCall: {
              id: tc.id,
              name: tc.function.name,
              args: parsedArgs,
            },
          });
        }
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
    } else if (msg.role === 'tool') {
      let responseObj: Record<string, unknown> = { result: msg.content ?? '' };
      try {
        const parsed = JSON.parse(msg.content || '{}');
        responseObj = typeof parsed === 'object' && parsed !== null ? parsed : { result: parsed };
      } catch {
        responseObj = { result: msg.content ?? '' };
      }
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: msg.tool_call_id || `call_${crypto.randomBytes(4).toString('hex')}`,
              name: msg.name || 'tool_result',
              response: responseObj,
            },
          },
        ],
      });
    }
  }

  const merged: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  for (const turn of contents) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      prev.parts.push(...turn.parts);
    } else {
      merged.push({ role: turn.role, parts: [...turn.parts] });
    }
  }

  return {
    systemInstruction: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    contents: merged.length > 0 ? merged : [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
  };
}

function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function mapGeminiError(err: unknown): ProviderCallError {
  const msg = err instanceof Error ? err.message : String(err);
  const statusMatch = msg.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
  const status = statusMatch ? Number(statusMatch[1]) : 500;
  if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || status === 401 || status === 403) {
    return new ProviderCallError(msg, status === 500 ? 401 : status, 'auth', true);
  }
  if (msg.includes('RESOURCE_EXHAUSTED') || status === 429) {
    return new ProviderCallError(msg, 429, 'rate_limit', true);
  }
  if (msg.includes('NOT_FOUND') || status === 404) {
    return new ProviderCallError(msg, 404, 'bad_request', true);
  }
  if (msg.toLowerCase().includes('timeout') || msg.toLowerCase().includes('abort')) {
    return new ProviderCallError(msg, 504, 'timeout', true);
  }
  return classifyHttpError(status, msg);
}

export async function invokeProviderCompletion(params: {
  provider: ProviderRecord;
  apiKey: string;
  modelName: string;
  request: NormalizedChatRequest;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<AdapterResult> {
  const { provider, apiKey, modelName, request, timeoutMs, signal } = params;
  signal?.throwIfAborted();

  if (!apiKey || apiKey.trim().length === 0) {
    throw new ProviderCallError(`Missing API key for provider ${provider.name}`, 401, 'auth', true);
  }

  if (provider.type === 'google-gemini') {
    const ai = createGeminiClient(apiKey);
    const { systemInstruction, contents } = buildGeminiPayload(request.messages);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const config: Record<string, unknown> = {
      abortSignal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    };
    if (systemInstruction) {
      config.systemInstruction = systemInstruction;
    }
    const isGemini4 = modelName.startsWith('gemini-4-');
    if (!isGemini4) {
      if (typeof request.temperature === 'number') config.temperature = request.temperature;
      if (typeof request.top_p === 'number') config.topP = request.top_p;
    }
    if (typeof request.max_tokens === 'number' && request.max_tokens > 0) {
      config.maxOutputTokens = request.max_tokens;
    }
    if (request.tools && request.tools.length > 0 && request.tool_choice !== 'none') {
      config.tools = [{ functionDeclarations: toGeminiFunctionDeclarations(request.tools) }];
    }

    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: contents as never,
        config: config as never,
      });

      const functionCalls = response.functionCalls;
      let toolCalls: NormalizedToolCall[] | undefined;
      if (functionCalls && functionCalls.length > 0) {
        toolCalls = functionCalls.map((fc, idx) => ({
          id: fc.id || `call_${Date.now()}_${idx}`,
          type: 'function',
          function: {
            name: fc.name || 'unknown_tool',
            arguments: JSON.stringify(fc.args ?? {}),
          },
        }));
      }

      const usageMeta = response.usageMetadata;
      const promptTokens = usageMeta?.promptTokenCount ?? Math.ceil(JSON.stringify(request.messages).length / 4);
      const completionTokens =
        usageMeta?.candidatesTokenCount ?? Math.ceil((response.text?.length || 0) / 4);

      return {
        content: response.text ?? (toolCalls ? null : ''),
        toolCalls,
        finishReason: toolCalls && toolCalls.length > 0 ? 'tool_calls' : 'stop',
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: usageMeta?.totalTokenCount ?? promptTokens + completionTokens,
        },
      };
    } catch (err) {
      signal?.throwIfAborted();
      throw mapGeminiError(err);
    } finally {
      clearTimeout(timer);
    }
  }

  // OpenAI-compatible HTTP endpoint (Groq, NVIDIA NIM, SandBase, Custom)
  const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const body: Record<string, unknown> = {
      model: modelName,
      messages: request.messages,
      stream: false,
    };
    if (typeof request.temperature === 'number') body.temperature = request.temperature;
    if (typeof request.max_tokens === 'number') body.max_tokens = request.max_tokens;
    if (typeof request.top_p === 'number') body.top_p = request.top_p;
    if (request.tools && request.tools.length > 0 && request.tool_choice !== 'none') {
      body.tools = request.tools;
      if (request.tool_choice) body.tool_choice = request.tool_choice;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...provider.customHeaders,
      },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => res.statusText);
      throw classifyHttpError(res.status, `${provider.name} HTTP ${res.status}: ${errorText.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      choices?: Array<{
        message?: { content?: string | null; tool_calls?: NormalizedToolCall[] };
        finish_reason?: string;
      }>;
      usage?: Partial<NormalizedUsage>;
    };

    const first = json.choices?.[0];
    const toolCalls = first?.message?.tool_calls;
    const content = first?.message?.content ?? null;
    const promptTokens = json.usage?.prompt_tokens ?? Math.ceil(JSON.stringify(request.messages).length / 4);
    const completionTokens = json.usage?.completion_tokens ?? Math.ceil((content?.length || 0) / 4);

    return {
      content,
      toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      finishReason:
        toolCalls && toolCalls.length > 0
          ? 'tool_calls'
          : first?.finish_reason === 'length'
            ? 'length'
            : 'stop',
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: json.usage?.total_tokens ?? promptTokens + completionTokens,
      },
    };
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof ProviderCallError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ProviderCallError(`${provider.name} request timed out after ${timeoutMs}ms`, 504, 'timeout', true);
    }
    throw new ProviderCallError(
      `${provider.name} network failure: ${err instanceof Error ? err.message : String(err)}`,
      502,
      'network',
      true,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function* invokeProviderStream(params: {
  provider: ProviderRecord;
  apiKey: string;
  modelName: string;
  request: NormalizedChatRequest;
  timeoutMs: number;
  completionId: string;
  signal?: AbortSignal;
}): AsyncGenerator<NormalizedStreamChunk, NormalizedUsage, unknown> {
  const { provider, apiKey, modelName, request, timeoutMs, completionId, signal } = params;
  const created = Math.floor(Date.now() / 1000);

  if (!apiKey || apiKey.trim().length === 0) {
    throw new ProviderCallError(`Missing API key for provider ${provider.name}`, 401, 'auth', true);
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  let timer = setTimeout(() => controller.abort(), timeoutMs);
  const refreshIdleTimeout = () => {
    if (!controller.signal.aborted) {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
  };
  const checkStreamAbort = () => {
    signal?.throwIfAborted();
    if (controller.signal.aborted) {
      throw new ProviderCallError(`${provider.name} stream idle timed out after ${timeoutMs}ms`, 504, 'timeout', true);
    }
  };

  if (provider.type === 'google-gemini') {
    const ai = createGeminiClient(apiKey);
    const { systemInstruction, contents } = buildGeminiPayload(request.messages);
    const config: Record<string, unknown> = {
      abortSignal: controller.signal,
    };
    if (systemInstruction) config.systemInstruction = systemInstruction;
    const isGemini4 = modelName.startsWith('gemini-4-');
    if (!isGemini4) {
      if (typeof request.temperature === 'number') config.temperature = request.temperature;
      if (typeof request.top_p === 'number') config.topP = request.top_p;
    }
    if (typeof request.max_tokens === 'number' && request.max_tokens > 0) {
      config.maxOutputTokens = request.max_tokens;
    }
    if (request.tools && request.tools.length > 0 && request.tool_choice !== 'none') {
      config.tools = [{ functionDeclarations: toGeminiFunctionDeclarations(request.tools) }];
    }

    let promptTokens = Math.ceil(JSON.stringify(request.messages).length / 4);
    let completionTokens = 0;
    let totalTextLen = 0;
    let sawToolCalls = false;

    try {
      const stream = await ai.models.generateContentStream({
        model: modelName,
        contents: contents as never,
        config: config as never,
      });

      let sentRole = false;
      for await (const chunk of stream) {
        checkStreamAbort();
        const text = chunk.text;
        const functionCalls = chunk.functionCalls;
        if (text || functionCalls?.length) refreshIdleTimeout();
        if (chunk.usageMetadata) {
          promptTokens = chunk.usageMetadata.promptTokenCount ?? promptTokens;
          completionTokens = chunk.usageMetadata.candidatesTokenCount ?? completionTokens;
        }
        if (functionCalls && functionCalls.length > 0) {
          sawToolCalls = true;
          yield {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelName,
            choices: [
              {
                index: 0,
                delta: {
                  ...(sentRole ? {} : { role: 'assistant' as const }),
                  ...(text ? { content: text } : {}),
                  tool_calls: functionCalls.map((fc, idx) => ({
                    index: idx,
                    id: fc.id || `call_${Date.now()}_${idx}`,
                    type: 'function' as const,
                    function: {
                      name: fc.name || 'unknown_tool',
                      arguments: JSON.stringify(fc.args ?? {}),
                    },
                  })),
                },
                finish_reason: null,
              },
            ],
          };
          sentRole = true;
          if (text) totalTextLen += text.length;
        } else if (text) {
          totalTextLen += text.length;
          yield {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelName,
            choices: [
              {
                index: 0,
                delta: sentRole ? { content: text } : { role: 'assistant', content: text },
                finish_reason: null,
              },
            ],
          };
          sentRole = true;
        }
      }

      checkStreamAbort();
      const finalUsage: NormalizedUsage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens || Math.ceil(totalTextLen / 4),
        total_tokens: promptTokens + (completionTokens || Math.ceil(totalTextLen / 4)),
      };

      yield {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: modelName,
        choices: [{ index: 0, delta: {}, finish_reason: sawToolCalls ? 'tool_calls' : 'stop' }],
        usage: finalUsage,
      };

      return finalUsage;
    } catch (err) {
      checkStreamAbort();
      if (err instanceof ProviderCallError) throw err;
      throw mapGeminiError(err);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  // OpenAI-compatible SSE stream
  const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;

  const promptTokens = Math.ceil(JSON.stringify(request.messages).length / 4);
  let completionChars = 0;
  let reportedUsage: NormalizedUsage | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const parseSseLine = (rawLine: string): NormalizedStreamChunk | null => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return null;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return null;

    let parsed: (NormalizedStreamChunk & { error?: { message?: string; code?: string | number } }) | null = null;
    try {
      parsed = JSON.parse(payload) as NormalizedStreamChunk & {
        error?: { message?: string; code?: string | number };
      };
    } catch {
      return null;
    }

    if (parsed?.error) {
      throw new ProviderCallError(
        `${provider.name} stream error: ${parsed.error.message || JSON.stringify(parsed.error)}`,
        502,
        'server',
        true,
      );
    }

    const deltaText = parsed.choices?.[0]?.delta?.content;
    const toolCalls = parsed.choices?.[0]?.delta?.tool_calls;
    if (deltaText || toolCalls?.length) refreshIdleTimeout();
    if (deltaText) completionChars += deltaText.length;
    if (parsed.usage) reportedUsage = parsed.usage;

    return {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: modelName,
      choices: parsed.choices ?? [{ index: 0, delta: {}, finish_reason: null }],
      usage: parsed.usage,
    };
  };

  try {
    const body: Record<string, unknown> = {
      model: modelName,
      messages: request.messages,
      stream: true,
    };
    if (typeof request.temperature === 'number') body.temperature = request.temperature;
    if (typeof request.max_tokens === 'number') body.max_tokens = request.max_tokens;
    if (typeof request.top_p === 'number') body.top_p = request.top_p;
    if (request.tools && request.tools.length > 0 && request.tool_choice !== 'none') {
      body.tools = request.tools;
      if (request.tool_choice) body.tool_choice = request.tool_choice;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...provider.customHeaders,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      const errorText = await res.text().catch(() => res.statusText);
      throw classifyHttpError(res.status, `${provider.name} HTTP ${res.status}: ${errorText.slice(0, 300)}`);
    }

    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      checkStreamAbort();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const chunk = parseSseLine(rawLine);
        if (chunk) yield chunk;
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split('\n')) {
        const chunk = parseSseLine(rawLine);
        if (chunk) yield chunk;
      }
    }

    const estCompletion = Math.ceil(completionChars / 4);
    return (
      reportedUsage ?? {
        prompt_tokens: promptTokens,
        completion_tokens: estCompletion,
        total_tokens: promptTokens + estCompletion,
      }
    );
  } catch (err) {
    checkStreamAbort();
    if (err instanceof ProviderCallError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ProviderCallError(`${provider.name} stream timed out after ${timeoutMs}ms`, 504, 'timeout', true);
    }
    throw new ProviderCallError(
      `${provider.name} stream failed: ${err instanceof Error ? err.message : String(err)}`,
      502,
      'network',
      true,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
    if (reader) {
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

export async function probeProviderKey(params: {
  provider: ProviderRecord;
  apiKey: string;
}): Promise<{ ok: boolean; status: 'available' | 'degraded' | 'rate-limited' | 'dead'; latencyMs: number; message: string }> {
  const { provider, apiKey } = params;
  const started = Date.now();

  if (!apiKey || apiKey.trim().length === 0) {
    return {
      ok: false,
      status: 'dead',
      latencyMs: 0,
      message: 'API key is empty or environment variable is unset',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    if (provider.type === 'google-gemini') {
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
          'User-Agent': 'aistudio-build',
        },
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (res.ok) {
        return { ok: true, status: 'available', latencyMs, message: 'Healthy (Gemini API reachable)' };
      }
      if (res.status === 429) {
        return { ok: false, status: 'rate-limited', latencyMs, message: 'HTTP 429 Rate Limited' };
      }
      if (res.status === 401 || res.status === 403 || res.status === 400) {
        return { ok: false, status: 'dead', latencyMs, message: `HTTP ${res.status} Invalid or unauthorized key` };
      }
      return { ok: false, status: 'degraded', latencyMs, message: `HTTP ${res.status} Upstream error` };
    }

    const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/models`;
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...provider.customHeaders,
      },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    if (res.ok) {
      return { ok: true, status: 'available', latencyMs, message: `Healthy (${provider.name} reachable)` };
    }
    if (res.status === 429) {
      return { ok: false, status: 'rate-limited', latencyMs, message: 'HTTP 429 Rate Limited' };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: 'dead', latencyMs, message: `HTTP ${res.status} Invalid API key` };
    }
    return { ok: false, status: 'degraded', latencyMs, message: `HTTP ${res.status} Degraded response` };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 'degraded', latencyMs, message: `Probe unreachable: ${msg.slice(0, 140)}` };
  } finally {
    clearTimeout(timer);
  }
}

const NON_CHAT_MODEL_PATTERN =
  /(embed|nvclip|whisper|orpheus|prompt-guard|nemoguard|safety-guard|content-safety|synthetic-video-detector|gliner|rerank|tts|dall-e|moderation|imagen|veo|riva-translate|translate|ising-calibration)/i;

export function inferModelProfile(modelId: string): {
  classes: ModelClassId[];
  speedScore: number;
  capabilityScore: number;
  contextWindow: number;
  supportsTools: boolean;
} {
  const id = modelId.toLowerCase();
  const isHeavyOrVision =
    /(-vl\b|-vl-|vision|omni|reason|thinking|\br1\b|\b120b\b|\b235b\b|\b405b\b|\b550b\b|\b1t\b|safeguard|opus|ultra)/i.test(
      id,
    );
  const isReasoningVendor = /(nemotron|minimax|step-5|kimi)/i.test(id);
  const isUltraFast =
    !isHeavyOrVision &&
    !isReasoningVendor &&
    /(flash-lite|flashx|\bnano\b|\binstant\b|\bbolt\b|\b4b\b|\b8b\b|\b20b\b)/i.test(id);
  const isFast =
    !isHeavyOrVision &&
    (isUltraFast ||
      /(flash|\bhaiku\b|\blightning\b|\bmini\b|\bsmall\b|\b12b\b|\b27b\b|\b30b\b|\b32b\b|\b35b\b|argon|neon|turbo)/i.test(
        id,
      ));
  const isLarge =
    /(opus|ultra|\b550b\b|\b405b\b|\b235b\b|\b120b\b|\b70b\b|\bpro\b|\bmax\b|\br1\b|reasoning|\bv4\b|6\.2|6\.1|6-|sonnet|claude|gpt-5|gpt-6|kimi|glm-5|large)/i.test(
      id,
    );
  const isCode = /(code|coder|starcoder|claude|gpt-|deepseek|glm|qwen|llama|kimi|gemini|mistral|grok|minimax|nemotron)/i.test(id);
  const supportsTools = !/(-r1\b|reason2|vision-exp|safeguard)/i.test(id);

  const classes = new Set<ModelClassId>(['balanced']);
  if (isFast) classes.add('fast-small');
  if (isLarge) classes.add('reasoning-large');
  if (isCode) classes.add('code');
  if (supportsTools) classes.add('tool-use');

  const speedScore = isUltraFast
    ? 99
    : isFast && !isReasoningVendor
      ? 96
      : isFast && isReasoningVendor
        ? 88
        : isHeavyOrVision
          ? 68
          : isLarge
            ? 78
            : 84;

  // Differentiate capabilityScore by parameter scale & flagship tier so most-capable picks highest-param orchestrator
  let capabilityScore = isUltraFast ? 78 : isFast ? 82 : 84;
  const paramMatch = id.match(/\b(\d+(?:\.\d+)?)([tb])\b/);
  if (paramMatch) {
    const rawVal = parseFloat(paramMatch[1]);
    const billions = paramMatch[2] === 't' ? rawVal * 1000 : rawVal;
    if (billions >= 500) capabilityScore = 99;
    else if (billions >= 200) capabilityScore = 96;
    else if (billions >= 100) capabilityScore = 93;
    else if (billions >= 65) capabilityScore = 89;
    else if (billions >= 25) capabilityScore = 85;
    else capabilityScore = 79;
  } else if (/(opus|gpt-6\.2|ultra|\bv4-pro\b|\br1\b|large-4)/i.test(id)) {
    capabilityScore = 97;
  } else if (/(gpt-6\.1|gpt-6|sonnet-5\.5|fable-5\.2|\bpro\b|\bmax\b)/i.test(id)) {
    capabilityScore = 94;
  } else if (isLarge) {
    capabilityScore = 90;
  }

  return {
    classes: Array.from(classes),
    speedScore,
    capabilityScore,
    contextWindow: /(gemini|1m)/i.test(id) ? 1000000 : 131072,
    supportsTools,
  };
}

export async function discoverProviderModels(params: {
  provider: ProviderRecord;
  apiKey: string;
}): Promise<Array<Omit<ModelCatalogEntry, 'id' | 'providerId' | 'enabled'>>> {
  const { provider, apiKey } = params;
  if (!apiKey || !apiKey.trim()) {
    throw new ProviderCallError('No active API key configured for this provider', 401, 'auth', false);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    let rawIds: string[] = [];
    if (provider.type === 'google-gemini') {
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
          'User-Agent': 'aistudio-build',
        },
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw classifyHttpError(res.status, `${provider.name} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const json = JSON.parse(text) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
      rawIds = (json.models || [])
        .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean);
    } else {
      const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/models`;
      const res = await fetch(endpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...provider.customHeaders,
        },
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw classifyHttpError(res.status, `${provider.name} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const json = JSON.parse(text) as { data?: Array<{ id?: string }> };
      rawIds = (json.data || []).map((m) => String(m.id || '').trim()).filter(Boolean);
    }

    const uniqueIds = Array.from(new Set(rawIds)).filter((id) => !NON_CHAT_MODEL_PATTERN.test(id));
    return uniqueIds.map((modelName) => {
      const profile = inferModelProfile(modelName);
      return {
        modelName,
        displayName: modelName,
        inputCostPer1M: 0.25,
        outputCostPer1M: 0.75,
        contextWindow: profile.contextWindow,
        speedScore: profile.speedScore,
        capabilityScore: profile.capabilityScore,
        supportsTools: profile.supportsTools,
        supportsStreaming: true,
        classes: profile.classes,
      };
    });
  } finally {
    clearTimeout(timer);
  }
}
