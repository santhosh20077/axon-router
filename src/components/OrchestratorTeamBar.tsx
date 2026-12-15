import { Check, Crown, Pencil, Plus, Sparkles, Users, X } from 'lucide-react';
import type {
  ApiKeyRecord,
  ModelCatalogEntry,
  ModelClassId,
  ProviderRecord,
  SubAgentConfig,
} from '../types';
import { ModelPickerPopover } from './ModelPickerPopover';

interface OrchestratorTeamBarProps {
  providers: ProviderRecord[];
  models: ModelCatalogEntry[];
  keys: ApiKeyRecord[];
  selectedModel: string | null;
  plannerClass: ModelClassId;
  subagents: SubAgentConfig[];
  selectedSubagentIds: string[];
  placement?: 'down' | 'up';
  onSelectOrchestratorModel: (modelName: string | null) => void;
  onRefreshCatalog: () => Promise<void>;
  onToggleSubAgent: (id: string) => void;
  onAddSubAgent: () => void;
  onEditSubAgent: (sa: SubAgentConfig) => void;
  onDeleteSubAgent: (id: string) => void;
}

export function OrchestratorTeamBar({
  providers,
  models,
  keys,
  selectedModel,
  plannerClass,
  subagents,
  selectedSubagentIds,
  placement = 'up',
  onSelectOrchestratorModel,
  onRefreshCatalog,
  onToggleSubAgent,
  onAddSubAgent,
  onEditSubAgent,
  onDeleteSubAgent,
}: OrchestratorTeamBarProps) {
  const activeCount = selectedSubagentIds.length;

  return (
    <div className="team-bar rounded-xl px-3 py-2.5 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--ui-ddd6fe)]">
            <Crown className="w-3.5 h-3.5 text-[var(--ui-a78bfa)]" />
            Orchestrator Model
          </span>
          <ModelPickerPopover
            providers={providers}
            models={models}
            keys={keys}
            selectedModel={selectedModel}
            plannerClass={plannerClass}
            onSelect={onSelectOrchestratorModel}
            onRefresh={onRefreshCatalog}
            placement={placement}
            align="left"
            autoLabel="Auto · Reliable lead"
            autoHint="Balances capability, observed reliability and latency"
            accent="violet"
            ariaLabel="Select orchestrator lead model"
          />
        </div>

        <div className="flex items-center gap-2 text-[10.5px] text-[var(--ui-a1a1aa)]">
          <span className="inline-flex items-center gap-1">
            <Users className="w-3 h-3 text-[var(--ui-a78bfa)]" />
            {activeCount > 0 ? `${activeCount} hand-picked` : 'Auto-Team (click to pick)'}
          </span>
          <button
            type="button"
            onClick={onAddSubAgent}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--ui-a78bfa)]/15 hover:bg-[var(--ui-a78bfa)]/25 border border-[var(--ui-a78bfa)]/40 text-[10.5px] font-medium text-[var(--ui-e9d5ff)] transition-colors"
          >
            <Plus className="w-3 h-3" />
            Add Sub-Agent
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {subagents.length === 0 ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--ui-85858f)] py-0.5">
            <Sparkles className="w-3 h-3 text-[var(--ui-a78bfa)]" />
            No custom sub-agents yet — Auto-Team is active, or click &ldquo;+ Add Sub-Agent&rdquo; to build your own.
          </span>
        ) : (
          subagents.map((sa) => {
            const selected = selectedSubagentIds.includes(sa.id);
            const modelTag = sa.modelName ? sa.modelName.split('/').pop() : `auto:${sa.modelClass}`;
            return (
              <div
                key={sa.id}
                className={`team-chip group inline-flex items-center rounded-full border text-[11px] transition-all ${
                  selected
                    ? 'is-selected'
                    : 'is-unselected'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onToggleSubAgent(sa.id)}
                  title={`${sa.role}${sa.instructions ? ` — ${sa.instructions}` : ''}`}
                  className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 text-left"
                >
                  <span
                    className={`w-3.5 h-3.5 rounded-full flex items-center justify-center border shrink-0 ${
                      selected
                        ? 'bg-[var(--ui-a78bfa)] border-[var(--ui-c4b5fd)] text-[var(--ui-141416)]'
                        : 'border-[var(--ui-414149)] bg-transparent'
                    }`}
                  >
                    {selected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                  </span>
                  <span className="font-medium truncate max-w-[130px]">{sa.name}</span>
                  <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-[var(--ui-060a13)]/80 text-[var(--ui-c4b5fd)] max-w-[130px] truncate">
                    {modelTag}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onEditSubAgent(sa)}
                  aria-label={`Edit sub-agent ${sa.name}`}
                  title="Edit model or instructions"
                  className="p-1 text-[var(--ui-85858f)] hover:text-[var(--ui-a78bfa)] transition-colors"
                >
                  <Pencil className="w-2.5 h-2.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteSubAgent(sa.id)}
                  aria-label={`Remove sub-agent ${sa.name}`}
                  title="Remove sub-agent"
                  className="pr-2 pl-0.5 py-1 text-[var(--ui-85858f)] hover:text-[var(--ui-fb7185)] transition-colors"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
