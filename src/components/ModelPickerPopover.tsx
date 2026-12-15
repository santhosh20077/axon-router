import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, RefreshCw, Search, Sparkles, Zap } from 'lucide-react';
import type { ApiKeyRecord, ModelCatalogEntry, ModelClassId, ProviderRecord } from '../types';

interface ModelPickerPopoverProps {
  providers: ProviderRecord[];
  models: ModelCatalogEntry[];
  keys: ApiKeyRecord[];
  selectedModel: string | null;
  plannerClass: ModelClassId;
  onSelect: (modelName: string | null) => void;
  onRefresh: () => Promise<void>;
  placement?: 'down' | 'up';
  align?: 'left' | 'right';
  autoLabel?: string;
  autoHint?: string;
  buttonLabelPrefix?: string;
  accent?: 'sky' | 'violet';
  ariaLabel?: string;
}

export function ModelPickerPopover({
  providers,
  models,
  keys,
  selectedModel,
  plannerClass,
  onSelect,
  onRefresh,
  placement = 'down',
  align = 'left',
  autoLabel,
  autoHint,
  buttonLabelPrefix,
  accent = 'sky',
  ariaLabel = 'Select chat model',
}: ModelPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [popupStyle, setPopupStyle] = useState<React.CSSProperties>({});

  useLayoutEffect(() => {
    if (!open) return;
    function positionPopup() {
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(360, window.innerWidth - 24);
      const below = window.innerHeight - rect.bottom - 20;
      const above = rect.top - 20;
      const useAbove = placement === 'up' ? above >= 240 || above > below : below < 240 && above > below;
      setPopupStyle({
        width,
        left: Math.max(12, Math.min(window.innerWidth - width - 12, align === 'right' ? rect.right - width : rect.left)),
        ...(useAbove ? { bottom: window.innerHeight - rect.top + 8 } : { top: rect.bottom + 8 }),
        maxHeight: Math.max(100, useAbove ? above : below),
      });
    }
    positionPopup();
    window.addEventListener('resize', positionPopup);
    window.addEventListener('scroll', positionPopup, true);
    return () => {
      window.removeEventListener('resize', positionPopup);
      window.removeEventListener('scroll', positionPopup, true);
    };
  }, [open, placement, align]);

  useEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus();

    function handleClickOutside(e: MouseEvent) {
      if (!rootRef.current?.contains(e.target as Node) && !popupRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    window.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [open]);

  const activeProviderIds = useMemo(() => {
    const enabledProvs = new Set(providers.filter((p) => p.enabled).map((p) => p.id));
    return new Set(
      keys
        .filter((k) => k.enabled && k.status !== 'dead' && enabledProvs.has(k.providerId))
        .map((k) => k.providerId),
    );
  }, [providers, keys]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const ready: Array<{ provider: ProviderRecord; models: ModelCatalogEntry[] }> = [];
    const unavailable: Array<{ provider: ProviderRecord; models: ModelCatalogEntry[] }> = [];

    for (const prov of providers) {
      const provModels = models
        .filter((m) => m.enabled && m.providerId === prov.id)
        .filter((m) => !q || m.modelName.toLowerCase().includes(q) || prov.name.toLowerCase().includes(q))
        .sort((a, b) => b.speedScore - a.speedScore || a.modelName.localeCompare(b.modelName));

      if (provModels.length === 0) continue;
      if (activeProviderIds.has(prov.id)) {
        ready.push({ provider: prov, models: provModels });
      } else {
        unavailable.push({ provider: prov, models: provModels });
      }
    }

    const activeEntry = selectedModel
      ? models.find((m) => m.modelName === selectedModel)
      : undefined;
    const activeProvider = activeEntry ? providerMap.get(activeEntry.providerId) : undefined;
    return { ready, unavailable, activeEntry, activeProvider };
  }, [providers, models, activeProviderIds, query, selectedModel]);

  const readyCount = useMemo(
    () => grouped.ready.reduce((sum, g) => sum + g.models.length, 0),
    [grouped.ready],
  );

  async function handleToggleOpen() {
    const next = !open;
    setOpen(next);
    if (next) {
      setRefreshing(true);
      try {
        await onRefresh();
      } finally {
        setRefreshing(false);
      }
    }
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={handleToggleOpen}
        aria-label={ariaLabel}
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs transition-colors max-w-[260px] ${
          accent === 'violet'
            ? 'bg-[var(--ui-a78bfa)]/12 hover:bg-[var(--ui-a78bfa)]/20 border-[var(--ui-a78bfa)]/40'
            : 'bg-[var(--ui-27272d)] hover:bg-[var(--ui-29292f)] border-[var(--ui-38383f)]'
        }`}
      >
        {buttonLabelPrefix && (
          <span className={`text-[10px] font-semibold uppercase tracking-wider shrink-0 ${accent === 'violet' ? 'text-[var(--ui-c4b5fd)]' : 'text-[var(--ui-85858f)]'}`}>
            {buttonLabelPrefix}
          </span>
        )}
        {selectedModel ? (
          <>
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--ui-10b981)] shrink-0" />
            <span className="font-mono text-[11px] text-[var(--ui-fafafa)] truncate">{selectedModel}</span>
          </>
        ) : (
          <>
            <Zap className={`w-3 h-3 shrink-0 ${accent === 'violet' ? 'text-[var(--ui-c4b5fd)]' : 'text-[var(--ui-a78bfa)]'}`} />
            <span className="text-[11px] text-[var(--ui-e4e4e7)] font-medium truncate">
              {autoLabel || `Auto · ${plannerClass}`}
            </span>
          </>
        )}
        <ChevronDown className={`w-3 h-3 text-[var(--ui-85858f)] shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && createPortal(
        <div
          ref={popupRef}
          style={popupStyle}
          className="fixed z-50 flex flex-col overflow-hidden rounded-xl border border-[var(--ui-38383f)] bg-[var(--ui-19191d)] shadow-2xl"
        >
          <div className="p-2.5 border-b border-[var(--ui-303036)] flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[var(--ui-85858f)] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                ref={searchInputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Search ${readyCount} ready models...`}
                className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md text-[var(--ui-fafafa)] placeholder:text-[var(--ui-85858f)] focus:outline-none focus:border-[var(--ui-a78bfa)]"
              />
            </div>
            <button
              type="button"
              onClick={async () => {
                setRefreshing(true);
                try {
                  await onRefresh();
                } finally {
                  setRefreshing(false);
                }
              }}
              aria-label="Refresh available models"
              title="Refresh models from Providers & Keys"
              className="p-1.5 text-[var(--ui-a1a1aa)] hover:text-[var(--ui-a78bfa)] bg-[var(--ui-101012)] border border-[var(--ui-303036)] rounded-md"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="max-h-[340px] min-h-0 overflow-y-auto p-1.5 space-y-2">
            <button
              type="button"
              onClick={() => {
                onSelect(null);
                setOpen(false);
              }}
              className={`w-full px-3 py-2 rounded-lg text-left flex items-center justify-between gap-2 transition-colors ${
                !selectedModel ? 'bg-[var(--ui-27272d)] text-[var(--ui-fafafa)]' : 'text-[var(--ui-d4d4d8)] hover:bg-[var(--ui-1d1d22)]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles className="w-3.5 h-3.5 text-[var(--ui-a78bfa)] shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-medium">{autoLabel || `Auto Route (class:${plannerClass})`}</p>
                  <p className="text-[10px] text-[var(--ui-a1a1aa)]">
                    {autoHint || 'Picks fastest healthy model across active keys'}
                  </p>
                </div>
              </div>
              {!selectedModel && <Check className="w-3.5 h-3.5 text-[var(--ui-a78bfa)] shrink-0" />}
            </button>

            {grouped.ready.map(({ provider, models: provModels }) => (
              <div key={provider.id} className="space-y-0.5">
                <div className="px-2.5 py-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--ui-85858f)]">
                  <span>{provider.name}</span>
                  <span className="text-[var(--ui-10b981)]">Active · {provModels.length}</span>
                </div>
                {provModels.map((m) => {
                  const isSelected = selectedModel === m.modelName;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        onSelect(m.modelName);
                        setOpen(false);
                      }}
                      className={`w-full px-3 py-1.5 rounded-lg text-left flex items-center justify-between gap-2 transition-colors ${
                        isSelected ? 'bg-[var(--ui-27272d)] text-[var(--ui-fafafa)]' : 'text-[var(--ui-d4d4d8)] hover:bg-[var(--ui-1d1d22)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="font-mono text-xs truncate">{m.modelName}</p>
                        <p className="text-[10px] text-[var(--ui-85858f)] truncate">
                          {m.classes.slice(0, 3).join(' · ')}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--ui-101012)] text-[var(--ui-a78bfa)]">
                          C{m.capabilityScore}
                        </span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--ui-101012)] text-[var(--ui-a78bfa)]">
                          ⚡{m.speedScore}
                        </span>
                        {isSelected && <Check className="w-3.5 h-3.5 text-[var(--ui-a78bfa)]" />}
                      </div>
                    </button>
                  );
                })}
              </div>
            ))}

            {grouped.unavailable.length > 0 && (
              <div className="pt-1 border-t border-[var(--ui-303036)] space-y-0.5">
                {grouped.unavailable.map(({ provider, models: provModels }) => (
                  <div key={provider.id} className="space-y-0.5">
                    <div className="px-2.5 py-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--ui-85858f)]">
                      <span>{provider.name}</span>
                      <span className="text-[var(--ui-f59e0b)]">
                        {!provider.enabled ? 'Disabled' : 'No Active Key'} · {provModels.length}
                      </span>
                    </div>
                    {provModels.slice(0, 8).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          onSelect(m.modelName);
                          setOpen(false);
                        }}
                        className="w-full px-3 py-1.5 rounded-lg text-left flex items-center justify-between gap-2 text-[var(--ui-85858f)] hover:bg-[var(--ui-1d1d22)] hover:text-[var(--ui-a1a1aa)] transition-colors"
                      >
                        <span className="font-mono text-xs truncate">{m.modelName}</span>
                        <span className="text-[10px] shrink-0">Enable/Key</span>
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
