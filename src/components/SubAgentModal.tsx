import { useEffect, useState } from 'react';
import { Bot, X } from 'lucide-react';
import type { ApiKeyRecord, ModelCatalogEntry, ModelClassId, ProviderRecord, SubAgentConfig } from '../types';
import { ModelPickerPopover } from './ModelPickerPopover';

interface SubAgentModalProps {
  open: boolean;
  editing: SubAgentConfig | null;
  providers: ProviderRecord[];
  models: ModelCatalogEntry[];
  keys: ApiKeyRecord[];
  onRefreshCatalog: () => Promise<void>;
  onClose: () => void;
  onSave: (payload: {
    id?: string;
    name: string;
    role: string;
    modelName: string | null;
    modelClass: ModelClassId;
    instructions: string;
  }) => Promise<void>;
}

const MODEL_CLASSES: Array<{ id: ModelClassId; label: string }> = [
  { id: 'balanced', label: 'balanced (general fast worker)' },
  { id: 'fast-small', label: 'fast-small (ultra-low latency)' },
  { id: 'code', label: 'code (engineering & syntax)' },
  { id: 'reasoning-large', label: 'reasoning-large (deep analysis)' },
  { id: 'tool-use', label: 'tool-use (structured checks)' },
];

export function SubAgentModal({
  open,
  editing,
  providers,
  models,
  keys,
  onRefreshCatalog,
  onClose,
  onSave,
}: SubAgentModalProps) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [modelName, setModelName] = useState<string | null>(null);
  const [modelClass, setModelClass] = useState<ModelClassId>('code');
  const [instructions, setInstructions] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? '');
    setRole(editing?.role ?? '');
    setModelName(editing?.modelName ?? null);
    setModelClass(editing?.modelClass ?? 'code');
    setInstructions(editing?.instructions ?? '');
  }, [open, editing]);

  if (!open) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await onSave({
        id: editing?.id,
        name: name.trim(),
        role: role.trim() || 'Specialist',
        modelName,
        modelClass,
        instructions: instructions.trim(),
      });
      onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 z-50">
      <div className="bg-[var(--ui-14212a)] border border-[var(--ui-38383f)] rounded-2xl max-w-lg w-full p-5 space-y-4 shadow-2xl shadow-black/70">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-[var(--ui-a78bfa)]/15 border border-[var(--ui-a78bfa)]/35 flex items-center justify-center text-[var(--ui-c4b5fd)]">
              <Bot className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-[var(--ui-fafafa)]">
                {editing ? `Edit Sub-Agent · ${editing.name}` : 'Create Custom Sub-Agent'}
              </h3>
              <p className="text-[11px] text-[var(--ui-a1a1aa)]">
                Assign a specialty and hand-pick the exact model this sub-agent runs on.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sub-agent dialog"
            className="p-1 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[var(--ui-a1a1aa)] mb-1">Sub-Agent Name</label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Security Auditor"
                className="w-full px-3 py-2 bg-[var(--ui-121214)] border border-[var(--ui-29292f)] rounded-lg text-[var(--ui-fafafa)] placeholder:text-[var(--ui-52525b)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
              />
            </div>
            <div>
              <label className="block text-[var(--ui-a1a1aa)] mb-1">Specialty / Role</label>
              <input
                required
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="e.g. AppSec & Auth Boundaries"
                className="w-full px-3 py-2 bg-[var(--ui-121214)] border border-[var(--ui-29292f)] rounded-lg text-[var(--ui-fafafa)] placeholder:text-[var(--ui-52525b)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <div>
              <label className="block text-[var(--ui-a1a1aa)] mb-1">Assigned Model (Any Synced Model)</label>
              <ModelPickerPopover
                providers={providers}
                models={models}
                keys={keys}
                selectedModel={modelName}
                plannerClass={modelClass}
                onSelect={setModelName}
                onRefresh={onRefreshCatalog}
                placement="down"
                align="left"
                autoLabel={`Auto (${modelClass})`}
                autoHint="Pick any specific model or leave Auto to route by class"
                accent="violet"
                ariaLabel="Choose sub-agent model"
              />
            </div>
            <div>
              <label className="block text-[var(--ui-a1a1aa)] mb-1">Fallback Class (when Auto)</label>
              <select
                aria-label="Fallback model class"
                value={modelClass}
                onChange={(e) => setModelClass(e.target.value as ModelClassId)}
                className="w-full px-2.5 py-2 font-mono text-[11px] bg-[var(--ui-121214)] border border-[var(--ui-29292f)] rounded-lg text-[var(--ui-e4e4e7)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
              >
                {MODEL_CLASSES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-[var(--ui-a1a1aa)] mb-1">Custom Instructions</label>
            <textarea
              rows={3}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="What should this sub-agent focus on when the orchestrator delegates a task to it?"
              className="w-full px-3 py-2 bg-[var(--ui-121214)] border border-[var(--ui-29292f)] rounded-lg text-[var(--ui-e4e4e7)] placeholder:text-[var(--ui-52525b)] focus:outline-none focus:border-[var(--ui-a78bfa)] resize-none"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--ui-29292f)]">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-fafafa)] border border-[var(--ui-38383f)] rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !name.trim()}
              className="px-4 py-1.5 font-semibold bg-gradient-to-r from-[#8B5CF6] to-[var(--ui-a78bfa)] hover:brightness-110 disabled:opacity-45 text-[var(--ui-060911)] rounded-lg transition-all"
            >
              {saving ? 'Saving...' : editing ? 'Save Changes' : 'Add Sub-Agent'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
