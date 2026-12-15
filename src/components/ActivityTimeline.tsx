import { useState } from 'react';
import { Check, Copy, GitFork } from 'lucide-react';
import type { AgentStepTrace } from '../types';

const STAGES: Record<AgentStepTrace['stage'], string> = {
  plan: 'Planning',
  'tool-decision': 'Tool selection',
  'tool-exec': 'Tool execution',
  subagent: 'Sub-agent',
  synthesize: 'Response',
};

export function ActivityTimeline({ traces, live = false }: { traces: AgentStepTrace[]; live?: boolean }) {
  const [copied, setCopied] = useState(false);
  if (!traces.length) return null;
  const running = traces.filter((t) => t.subagentStatus === 'running').length;
  const queued = traces.filter((t) => t.subagentStatus === 'queued').length;
  const failed = traces.filter((t) => t.subagentStatus === 'failed').length;
  async function copyActivity() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(traces, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { setCopied(false); }
  }
  return (
    <details className="run-activity" open={live || undefined}>
      <summary><GitFork size={14} /> Run activity <span>{running || queued ? `${running} running${queued ? ` · ${queued} queued` : ''}` : failed ? `${failed} failed` : `${traces.length} ${traces.length === 1 ? 'step' : 'steps'}`}</span></summary>
      <div className="activity-timeline">
        {[...traces].sort((a, b) => a.stepNumber - b.stepNumber).map((trace) => (
          <div key={trace.stepNumber} className={`activity-timeline-item ${trace.subagentStatus === 'failed' ? 'is-failed' : ''}`}>
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-[var(--ui-fafafa)]">
              {trace.toolName || trace.subagentRole || STAGES[trace.stage]}
              <span className="font-normal text-[var(--ui-a1a1aa)]">{trace.subagentStatus === 'queued' ? 'Queued' : trace.subagentStatus === 'running' ? 'Running' : trace.subagentStatus === 'failed' ? 'Failed' : 'Complete'}{trace.subagentStatus !== 'running' && trace.subagentStatus !== 'queued' && ` · ${trace.latencyMs}ms`}</span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ui-d4d4d8)]">{trace.summary}</p>
            {(trace.toolInput || trace.toolOutput) && (
              <details className="mt-1 text-xs text-[var(--ui-a1a1aa)]">
                <summary className="cursor-pointer">Tool details</summary>
                {trace.toolInput && <pre className="mt-1 max-h-40 overflow-auto">{JSON.stringify(trace.toolInput, null, 2)}</pre>}
                {trace.toolOutput && <pre className="mt-1 max-h-40 overflow-auto">{trace.toolOutput}</pre>}
              </details>
            )}
          </div>
        ))}
      </div>
      {!live && <button type="button" onClick={copyActivity} className="activity-copy">
        {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy activity'}
      </button>}
    </details>
  );
}
