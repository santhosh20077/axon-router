import type { NormalizedToolDefinition } from './types.ts';

export function shouldAttachToolsForPrompt(message: string, customToolNames: string[]): boolean {
  if (customToolNames.length > 0) return true;
  const text = message.trim();
  if (!text) return false;
  return (
    /\b(stack\s?overflow|pypi|python package|dependency audit|vulnerabilit(?:y|ies)|security advisory|osv|github issue|source file|mdn|documentation|release notes|latest release|debug(?:ging)?|exception|traceback|stack trace|compile error|build error)\b/i.test(text) ||
    /\b(github|npm|wikipedia|crossref|scholarly|research papers|package version|repository search)\b/i.test(text) ||
    /https?:\/\/|\b(fetch|scrape|webpage|website|url)\b/i.test(text) ||
    /\b(calc|calculate|compute|spend|multiply|divide|percent)\b|\d+(?:\.\d+)?\s*(?:[+\-*/^%])\s*\d+/i.test(text) ||
    /\b(json|pretty[- ]?print|validate)\b/i.test(text) ||
    /\b(gateway|omniroute|router|health|probe|latency|error rate|active key|webhook|diagnostics)\b/i.test(text)
  );
}

export function buildPromptToolFallbackInstruction(tools: NormalizedToolDefinition[]): string {
  return [
    'When you need a tool, respond ONLY with JSON in this format:',
    '{"tool_call":{"name":"<tool_name>","arguments":{}}}',
    'Available tools:',
    JSON.stringify(tools.map((t) => t.function), null, 2),
  ].join('\n');
}

export function tryParseFallbackToolCall(content: string | null): { name: string; arguments: Record<string, unknown> } | null {
  if (!content) return null;
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : content.trim();
  if (!candidate.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(candidate) as { tool_call?: { name?: unknown; arguments?: unknown } };
    if (typeof parsed.tool_call?.name !== 'string') return null;
    const args = parsed.tool_call.arguments;
    if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) return null;
    return { name: parsed.tool_call.name, arguments: (args ?? {}) as Record<string, unknown> };
  } catch { return null; }
}
