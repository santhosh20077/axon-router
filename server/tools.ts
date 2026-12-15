import dns from 'node:dns/promises';
import net from 'node:net';
import { db, type OmniRouteDB } from './db.ts';
import { routerEngine, type OmniRouteEngine } from './router.ts';
import type { CustomToolRecord, NormalizedToolDefinition } from './types.ts';
import { RESEARCH_TOOLS, runResearchTool } from './researchTools.ts';
import { DEVELOPER_TOOLS, runDeveloperTool } from './developerTools.ts';

export interface BuiltInToolMeta {
  name: string;
  title: string;
  description: string;
  definition: NormalizedToolDefinition;
}

export const BUILT_IN_TOOLS: BuiltInToolMeta[] = [
  ...DEVELOPER_TOOLS,
  ...RESEARCH_TOOLS,
  {
    name: 'math_evaluate',
    title: 'Math & Data Expression Evaluator',
    description: 'Safely evaluates mathematical expressions, powers, trig/log functions, and dataset aggregations (sum, avg, min, max).',
    definition: {
      type: 'function',
      function: {
        name: 'math_evaluate',
        description:
          'Evaluate arithmetic, algebra, scientific functions (sqrt, abs, sin, cos, tan, log, ln, exp, floor, ceil, round, pow, min, max, sum, avg) and constants (pi, e).',
        parameters: {
          type: 'object',
          properties: {
            expression: {
              type: 'string',
              description: 'Mathematical expression, e.g. "(1450 * 0.15) / 1000 + avg(12, 18, 24)"',
            },
          },
          required: ['expression'],
        },
      },
    },
  },
  {
    name: 'web_fetch_extract',
    title: 'Web Page Fetcher & Text Extractor',
    description: 'Fetches a public HTTP/HTTPS web page and extracts readable title and clean plain text.',
    definition: {
      type: 'function',
      function: {
        name: 'web_fetch_extract',
        description: 'Fetch a public http/https URL and extract its readable title and cleaned text content.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public https:// or http:// URL to fetch' },
            max_chars: { type: 'integer', description: 'Max extracted characters (default 2500)' },
          },
          required: ['url'],
        },
      },
    },
  },
  {
    name: 'router_health_inspector',
    title: 'Live Router Health & Analytics Inspector',
    description: 'Inspects live OmniRoute-Lite provider health, key rate-limit utilization, circuit breakers, and cost/latency telemetry.',
    definition: {
      type: 'function',
      function: {
        name: 'router_health_inspector',
        description:
          'Inspect live OmniRoute-Lite gateway health, per-key status, RPM/TPM utilization, circuit breakers, latency, and recent error metrics.',
        parameters: {
          type: 'object',
          properties: {
            scope: {
              type: 'string',
              description: 'One of "summary", "keys", "providers", or "all"',
              enum: ['summary', 'keys', 'providers', 'all'],
            },
          },
          required: ['scope'],
        },
      },
    },
  },
  {
    name: 'http_webhook_call',
    title: 'Custom HTTP Webhook Caller',
    description: 'Dispatches an outbound HTTP request (GET/POST/PUT/PATCH) to a public webhook endpoint and returns status and response.',
    definition: {
      type: 'function',
      function: {
        name: 'http_webhook_call',
        description: 'Call a public HTTP/HTTPS webhook endpoint with a method, optional JSON payload, and optional headers.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public https:// or http:// webhook URL' },
            method: { type: 'string', description: 'HTTP method (GET, POST, PUT, PATCH)', enum: ['GET', 'POST', 'PUT', 'PATCH'] },
            payload_json: { type: 'string', description: 'Optional JSON string body for POST/PUT/PATCH' },
          },
          required: ['url', 'method'],
        },
      },
    },
  },
  {
    name: 'json_validate_format',
    title: 'JSON Validator & Formatter',
    description: 'Validates JSON payloads, checks required keys, and formats or minifies output cleanly.',
    definition: {
      type: 'function',
      function: {
        name: 'json_validate_format',
        description: 'Validate JSON syntax, optionally verify required top-level keys, and return formatted or minified JSON.',
        parameters: {
          type: 'object',
          properties: {
            json_input: { type: 'string', description: 'Raw JSON string to validate and format' },
            mode: { type: 'string', description: 'Output mode: "pretty" or "minify"', enum: ['pretty', 'minify'] },
            required_keys: {
              type: 'string',
              description: 'Optional comma-separated list of top-level keys that must exist',
            },
          },
          required: ['json_input'],
        },
      },
    },
  },
];

// ---- SSRF Protection: Block private, loopback, link-local, and cloud metadata addresses ----
function isBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 127) return true; // loopback
    if (parts[0] === 10) return true; // 10.0.0.0/8
    if (parts[0] === 0) return true; // 0.0.0.0/8
    if (parts[0] === 169 && parts[1] === 254) return true; // link-local / cloud metadata
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // 172.16.0.0/12
    if (parts[0] === 192 && parts[1] === 168) return true; // 192.168.0.0/16
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // CGNAT
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe80')) return true; // link-local
    if (lower.startsWith('::ffff:')) {
      return isBlockedIp(lower.replace('::ffff:', ''));
    }
    return false;
  }
  return true;
}

export async function validatePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL syntax');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted');
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    throw new Error('Private, loopback, and metadata hostnames are blocked');
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error('Private or loopback IP addresses are blocked');
    }
    return parsed;
  }
  const records = await dns.lookup(host, { all: true });
  if (!records.length) {
    throw new Error(`Unable to resolve host ${host}`);
  }
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`Resolved address for ${host} is in a private or restricted network range`);
    }
  }
  return parsed;
}

// ---- Safe Recursive-Descent Math Expression Parser (No eval / Function) ----
type Token =
  | { type: 'num'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: string }
  | { type: 'paren'; value: '(' | ')' }
  | { type: 'comma' };

function tokenizeMath(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        numStr += expr[i++];
      }
      if (i < expr.length && (expr[i] === 'e' || expr[i] === 'E')) {
        numStr += expr[i++];
        if (i < expr.length && (expr[i] === '+' || expr[i] === '-')) {
          numStr += expr[i++];
        }
        while (i < expr.length && /[0-9]/.test(expr[i])) {
          numStr += expr[i++];
        }
      }
      const val = Number(numStr);
      if (Number.isNaN(val) || !Number.isFinite(val)) throw new Error(`Invalid number "${numStr}"`);
      tokens.push({ type: 'num', value: val });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let ident = '';
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i])) {
        ident += expr[i++];
      }
      tokens.push({ type: 'ident', value: ident.toLowerCase() });
      continue;
    }
    if ('+-*/^%'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i++;
      continue;
    }
    throw new Error(`Unsupported character "${ch}" in math expression`);
  }
  return tokens;
}

export function safeEvaluateMath(expression: string): number {
  const tokens = tokenizeMath(expression);
  let pos = 0;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseAddSub(): number {
    let left = parseMulDiv();
    while (peek()?.type === 'op' && ((peek() as { value: string }).value === '+' || (peek() as { value: string }).value === '-')) {
      const op = (consume() as { value: string }).value;
      const right = parseMulDiv();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseMulDiv(): number {
    let left = parsePower();
    while (
      peek()?.type === 'op' &&
      ['*', '/', '%'].includes((peek() as { value: string }).value)
    ) {
      const op = (consume() as { value: string }).value;
      const right = parsePower();
      if ((op === '/' || op === '%') && right === 0) {
        throw new Error('Division by zero');
      }
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }

  function parsePower(): number {
    const base = parseUnary();
    if (peek()?.type === 'op' && (peek() as { value: string }).value === '^') {
      consume();
      const exp = parsePower();
      return Math.pow(base, exp);
    }
    return base;
  }

  function parseUnary(): number {
    if (peek()?.type === 'op' && (peek() as { value: string }).value === '-') {
      consume();
      return -parseUnary();
    }
    if (peek()?.type === 'op' && (peek() as { value: string }).value === '+') {
      consume();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of expression');
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === 'paren' && tok.value === '(') {
      consume();
      const val = parseAddSub();
      const close = consume();
      if (!close || close.type !== 'paren' || close.value !== ')') {
        throw new Error('Unclosed parenthesis');
      }
      return val;
    }
    if (tok.type === 'ident') {
      consume();
      const name = tok.value;
      if (name === 'pi') return Math.PI;
      if (name === 'e') return Math.E;

      const open = peek();
      if (!open || open.type !== 'paren' || open.value !== '(') {
        throw new Error(`Unknown identifier "${name}"`);
      }
      consume();
      const args: number[] = [];
      if (!(peek()?.type === 'paren' && (peek() as { value: string }).value === ')')) {
        args.push(parseAddSub());
        while (peek()?.type === 'comma') {
          consume();
          args.push(parseAddSub());
        }
      }
      const close = consume();
      if (!close || close.type !== 'paren' || close.value !== ')') {
        throw new Error(`Expected ")" after arguments to ${name}`);
      }

      const requireArgs = (minCount: number) => {
        if (args.length < minCount) {
          throw new Error(`Function "${name}" requires at least ${minCount} argument(s)`);
        }
      };

      switch (name) {
        case 'sqrt':
          requireArgs(1);
          return Math.sqrt(args[0]);
        case 'abs':
          requireArgs(1);
          return Math.abs(args[0]);
        case 'sin':
          requireArgs(1);
          return Math.sin(args[0]);
        case 'cos':
          requireArgs(1);
          return Math.cos(args[0]);
        case 'tan':
          requireArgs(1);
          return Math.tan(args[0]);
        case 'log':
          requireArgs(1);
          return Math.log10(args[0]);
        case 'ln':
          requireArgs(1);
          return Math.log(args[0]);
        case 'exp':
          requireArgs(1);
          return Math.exp(args[0]);
        case 'floor':
          requireArgs(1);
          return Math.floor(args[0]);
        case 'ceil':
          requireArgs(1);
          return Math.ceil(args[0]);
        case 'round':
          requireArgs(1);
          return Math.round(args[0]);
        case 'pow':
          requireArgs(1);
          return Math.pow(args[0], args[1] ?? 1);
        case 'min':
          requireArgs(1);
          return Math.min(...args);
        case 'max':
          requireArgs(1);
          return Math.max(...args);
        case 'sum':
          return args.reduce((a, b) => a + b, 0);
        case 'avg':
          return args.length ? args.reduce((a, b) => a + b, 0) / args.length : 0;
        default:
          throw new Error(`Unsupported math function "${name}"`);
      }
    }
    throw new Error('Invalid math expression syntax');
  }

  const result = parseAddSub();
  if (pos < tokens.length) {
    throw new Error('Unexpected trailing tokens in math expression');
  }
  if (!Number.isFinite(result)) {
    throw new Error('Math expression evaluated to a non-finite number');
  }
  return result;
}

function stripHtmlToText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  return { title, text: cleaned };
}

export function getActiveToolDefinitions(enabledNames: string[], store: OmniRouteDB = db): NormalizedToolDefinition[] {
  const defs: NormalizedToolDefinition[] = [];
  for (const builtIn of BUILT_IN_TOOLS) {
    if (enabledNames.includes(builtIn.name)) {
      defs.push(builtIn.definition);
    }
  }
  const customs = store.listCustomTools().filter((t) => t.enabled && enabledNames.includes(t.name));
  for (const ct of customs) {
    defs.push({
      type: 'function',
      function: {
        name: ct.name,
        description: ct.description,
        parameters: ct.parametersSchema,
      },
    });
  }
  return defs;
}

export async function executeAgentTool(
  toolName: string,
  args: Record<string, unknown>,
  context: { store?: OmniRouteDB; engine?: OmniRouteEngine; signal?: AbortSignal } = {},
): Promise<string> {
  const store = context.store ?? db;
  const engine = context.engine ?? routerEngine;
  context.signal?.throwIfAborted();
  try {
    const developerResult = await runDeveloperTool(toolName, args, context.signal);
    if (developerResult !== null) return developerResult;
    const researchResult = await runResearchTool(toolName, args, context.signal);
    if (researchResult !== null) return researchResult;
    if (toolName === 'math_evaluate') {
      const expr = String(args.expression || '').trim();
      if (!expr) return JSON.stringify({ error: 'expression parameter is required' });
      const value = safeEvaluateMath(expr);
      return JSON.stringify({ expression: expr, result: value });
    }

    if (toolName === 'web_fetch_extract') {
      const rawUrl = String(args.url || '').trim();
      const parsedMax = Number(args.max_chars);
      const maxChars = Number.isFinite(parsedMax) ? Math.min(6000, Math.max(200, Math.floor(parsedMax))) : 2500;
      const safeUrl = await validatePublicUrl(rawUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await fetch(safeUrl.toString(), {
          headers: { 'User-Agent': 'OmniRoute-Lite-Agent/1.0' },
          redirect: 'error',
          signal: context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal,
        });
        const contentType = res.headers.get('content-type') || '';
        const rawText = (await res.text()).slice(0, 200_000);
        if (contentType.includes('html')) {
          const extracted = stripHtmlToText(rawText);
          return JSON.stringify({
            url: safeUrl.toString(),
            httpStatus: res.status,
            title: extracted.title,
            excerpt: extracted.text.slice(0, maxChars),
          });
        }
        return JSON.stringify({
          url: safeUrl.toString(),
          httpStatus: res.status,
          excerpt: rawText.slice(0, maxChars),
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (toolName === 'router_health_inspector') {
      const scope = String(args.scope || 'all');
      const analytics = engine.getAnalyticsSummary();
      const config = store.getRoutingConfig();
      if (scope === 'summary') {
        return JSON.stringify({
          globalStrategy: config.globalStrategy,
          cacheEnabled: config.cacheEnabled,
          overview: analytics.overview,
        });
      }
      if (scope === 'keys') {
        return JSON.stringify({
          keys: analytics.keyPerformance.map((k) => ({
            provider: k.providerName,
            label: k.label,
            maskedKey: k.maskedKey,
            status: k.status,
            avgLatencyMs: k.avgLatencyMs,
            successRate: k.successRate,
            rpmUsed: k.windowUsage.rpmUsed,
            rpmLimit: k.rpmLimit,
            utilizationPct: k.windowUsage.utilizationPct,
          })),
        });
      }
      if (scope === 'providers') {
        return JSON.stringify({
          providers: analytics.providerBreakdown,
          fallbackChains: config.fallbackChains,
        });
      }
      return JSON.stringify({
        globalStrategy: config.globalStrategy,
        overview: analytics.overview,
        providers: analytics.providerBreakdown,
        keys: analytics.keyPerformance.map((k) => ({
          provider: k.providerName,
          label: k.label,
          status: k.status,
          avgLatencyMs: k.avgLatencyMs,
          utilizationPct: k.windowUsage.utilizationPct,
        })),
      });
    }

    if (toolName === 'http_webhook_call') {
      const rawUrl = String(args.url || '').trim();
      const method = String(args.method || 'GET').toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH'].includes(method)) {
        return JSON.stringify({ error: `Method ${method} is not allowed` });
      }
      const safeUrl = await validatePublicUrl(rawUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const init: RequestInit = {
          method,
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'OmniRoute-Lite-Webhook/1.0' },
          redirect: 'error',
          signal: context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal,
        };
        if (method !== 'GET' && typeof args.payload_json === 'string' && args.payload_json.trim()) {
          init.body = args.payload_json;
        }
        const res = await fetch(safeUrl.toString(), init);
        const bodyText = (await res.text()).slice(0, 3000);
        return JSON.stringify({
          url: safeUrl.toString(),
          method,
          httpStatus: res.status,
          ok: res.ok,
          responseExcerpt: bodyText,
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (toolName === 'json_validate_format') {
      const raw = String(args.json_input || '');
      const mode = String(args.mode || 'pretty');
      const requiredKeys = String(args.required_keys || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        const parsed = JSON.parse(raw);
        const missingKeys: string[] = [];
        if (requiredKeys.length > 0) {
          for (const rk of requiredKeys) {
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || !Object.hasOwn(parsed, rk)) {
              missingKeys.push(rk);
            }
          }
        }
        return JSON.stringify({
          valid: missingKeys.length === 0,
          syntaxValid: true,
          missingKeys,
          type: Array.isArray(parsed) ? 'array' : typeof parsed,
          formatted: mode === 'minify' ? JSON.stringify(parsed) : JSON.stringify(parsed, null, 2),
        });
      } catch (e) {
        return JSON.stringify({
          valid: false,
          syntaxValid: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // Check custom user-defined tools in SQLite
    const customTool: CustomToolRecord | undefined = store
      .listCustomTools()
      .find((t) => t.name === toolName && t.enabled);

    if (customTool) {
      if (customTool.mode === 'webhook' && customTool.webhookUrl) {
        const safeUrl = await validatePublicUrl(customTool.webhookUrl);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        try {
          const res = await fetch(safeUrl.toString(), {
            method: customTool.webhookMethod || 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...customTool.webhookHeaders,
            },
            body: customTool.webhookMethod === 'GET' ? undefined : JSON.stringify(args),
            redirect: 'error',
            signal: context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal,
          });
          const body = (await res.text()).slice(0, 3000);
          return JSON.stringify({ tool: customTool.name, httpStatus: res.status, response: body });
        } finally {
          clearTimeout(timer);
        }
      }
      let output = customTool.templateOutput || 'Custom tool executed with args: {{args}}';
      output = output.replace(/\{\{args\}\}/g, JSON.stringify(args));
      for (const [k, v] of Object.entries(args)) {
        const serialized = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
        output = output.replaceAll(`{{${k}}}`, serialized);
      }
      return JSON.stringify({ tool: customTool.name, output });
    }

    return JSON.stringify({ error: `Tool "${toolName}" is not registered or disabled` });
  } catch (err) {
    context.signal?.throwIfAborted();
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
  }
}
