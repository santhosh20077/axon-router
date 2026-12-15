import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, Square, GitFork, Settings2, Users, Wrench, X } from 'lucide-react';
import type {
  ApiKeyRecord, ModelCatalogEntry, ModelClassId, OrchestratorMode, ProviderRecord, RoutingStrategy,
} from '../types';
import { ModelPickerPopover } from './ModelPickerPopover';

interface AionComposerCardProps {
  input: string;
  onChangeInput: (val: string) => void;
  onSubmit: () => void;
  sending: boolean;
  onStop: () => void;
  providers: ProviderRecord[];
  models: ModelCatalogEntry[];
  keys: ApiKeyRecord[];
  selectedModel: string | null;
  plannerClass: ModelClassId;
  strategy: RoutingStrategy;
  orchestratorMode: OrchestratorMode;
  enabledToolsCount: number;
  subagentsCount: number;
  selectedSubagentsCount: number;
  activeReadyModelCount: number;
  onSelectModel: (modelName: string | null) => void;
  onChangeStrategy: (strategy: RoutingStrategy) => void;
  onChangeOrchestratorMode: (mode: OrchestratorMode) => void;
  onRefreshCatalog: () => Promise<void>;
  onOpenTools: () => void;
  onOpenSubAgents: () => void;
  onCloseTeam: () => void;
  onOpenInspector: () => void;
  teamBar?: ReactNode;
  placement?: 'down' | 'up';
  showWorkspaceFooter?: boolean;
}

const MODES: Array<{ id: OrchestratorMode; label: string }> = [
  { id: 'auto', label: 'Auto' }, { id: 'always', label: 'Orchestrator' }, { id: 'off', label: 'Direct' },
];

export function AionComposerCard({
  input, onChangeInput, onSubmit, sending, onStop, providers, models, keys, selectedModel, plannerClass,
  strategy, orchestratorMode, enabledToolsCount, subagentsCount, selectedSubagentsCount,
  onSelectModel, onChangeStrategy, onChangeOrchestratorMode, onRefreshCatalog, onOpenTools,
  onOpenSubAgents, onCloseTeam, teamBar, placement = 'up',
}: AionComposerCardProps) {
  const settingsRef = useRef<HTMLButtonElement>(null);
  const settingsPanelRef = useRef<HTMLDivElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPosition, setSettingsPosition] = useState<React.CSSProperties>({});
  useLayoutEffect(() => {
    if (!settingsOpen) return;
    function position() {
      const rect = settingsRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(300, window.innerWidth - 24);
      const height = settingsPanelRef.current?.offsetHeight || 210;
      setSettingsPosition({
        width,
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        top: Math.max(12, Math.min(rect.top - height - 8 >= 12 ? rect.top - height - 8 : rect.bottom + 8, window.innerHeight - height - 12)),
      });
    }
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [settingsOpen]);
  useEffect(() => {
    if (!settingsOpen) return;
    function outside(event: PointerEvent) {
      if (!settingsRef.current?.contains(event.target as Node) && !settingsPanelRef.current?.contains(event.target as Node)) setSettingsOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setSettingsOpen(false);
        settingsRef.current?.focus();
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [settingsOpen]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const isOrch = orchestratorMode === 'always';
  useLayoutEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, 180)}px`;
  }, [input]);
  return (
    <form className="mx-auto w-full max-w-[768px]" onSubmit={(e) => { e.preventDefault(); if (!sending && input.trim()) onSubmit(); }}>
      {teamBar && (
        <div className="composer-team-panel mb-2 max-h-[220px] overflow-y-auto">
          <div className="mb-1 flex justify-end">
            <button type="button" onClick={onCloseTeam} aria-label="Close team configuration" className="composer-control inline-flex items-center"><X size={14} /></button>
          </div>
          {teamBar}
        </div>
      )}
      <div className={`studio-composer flex w-full flex-col rounded-[26px] border px-4 pb-2.5 pt-3 ${isOrch ? 'is-orchestrator' : ''}`}>
        <textarea ref={inputRef} rows={1} aria-label="Message to agent" value={input}
          onChange={(e) => onChangeInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!sending && input.trim()) onSubmit();
            }
          }}
          placeholder={isOrch ? 'Give the orchestrator a goal...' : 'Message AXON...'}
          className="composer-input block w-full resize-none border-0 bg-transparent"
        />
        <div className="composer-toolbar flex w-full items-center justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <button ref={settingsRef} type="button" className="composer-control" aria-label="Agent settings"
              title="Agent settings" aria-expanded={settingsOpen} aria-controls="axon-agent-settings"
              onClick={() => setSettingsOpen((open) => !open)}><Settings2 size={16} /></button>
            {settingsOpen && createPortal(
              <div ref={settingsPanelRef} id="axon-agent-settings" role="region" aria-label="Agent settings"
                className="composer-settings-popup" style={settingsPosition}>
                <div className="text-xs font-semibold text-[var(--ui-fafafa)]">Agent settings</div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="composer-control" onClick={() => { setSettingsOpen(false); onOpenTools(); }}><Wrench size={14} /> {enabledToolsCount} tools</button>
                  <button type="button" className="composer-control" onClick={() => { setSettingsOpen(false); onOpenSubAgents(); }}><Users size={14} /> {selectedSubagentsCount} selected agents</button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Orchestrator mode">
                  <GitFork size={14} className="text-[var(--ui-a78bfa)]" />
                  {MODES.map((mode) => (
                    <button key={mode.id} type="button" aria-pressed={orchestratorMode === mode.id}
                      className={`composer-control ${orchestratorMode === mode.id ? 'is-selected' : ''}`}
                      onClick={() => onChangeOrchestratorMode(mode.id)}>{mode.label}</button>
                  ))}
                </div>
                <label className="flex items-center justify-between gap-3 text-xs text-[var(--ui-d4d4d8)]">
                  Routing strategy
                  <select aria-label="Chat routing strategy" value={strategy} onChange={(e) => onChangeStrategy(e.target.value as RoutingStrategy)} className="rounded-lg border border-[var(--ui-38383f)] bg-[var(--ui-202024)] px-2 py-1.5">
                    <option value="fastest">Fastest</option><option value="cheapest">Cheapest</option>
                    <option value="most-capable">Capable</option><option value="round-robin">Round-Robin</option>
                    <option value="weighted">Weighted</option><option value="manual-priority">Priority</option>
                  </select>
                </label>
              </div>, document.body
            )}
            <ModelPickerPopover providers={providers} models={models} keys={keys} selectedModel={selectedModel}
              plannerClass={plannerClass} onRefresh={onRefreshCatalog} onSelect={onSelectModel}
              placement={placement} align="left" autoLabel={isOrch ? 'Auto · Reliable lead' : `Auto · ${plannerClass}`}
              accent={isOrch ? 'violet' : 'sky'} />
          </div>
          {sending ? (
            <button type="button" onClick={onStop} aria-label="Stop response" title="Stop response" className="composer-send grid shrink-0 place-items-center rounded-full"><Square size={14} fill="currentColor" /></button>
          ) : (
            <button type="submit" disabled={!input.trim()} aria-label="Send message" className="composer-send grid shrink-0 place-items-center rounded-full"><ArrowUp size={18} strokeWidth={2.5} /></button>
          )}
        </div>
      </div>
    </form>
  );
}
