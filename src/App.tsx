import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, Bot, GitBranch, KeyRound, Menu, Moon, Sun, Terminal, X } from 'lucide-react';
import { AgentView } from './components/AgentView';
import { RuntimeStatusBanner } from './components/RuntimeStatusBanner';
const GatewayView = lazy(() => import('./components/GatewayView').then((m) => ({ default: m.GatewayView })));
const OverviewView = lazy(() => import('./components/OverviewView').then((m) => ({ default: m.OverviewView })));
const ProvidersView = lazy(() => import('./components/ProvidersView').then((m) => ({ default: m.ProvidersView })));
const RoutingView = lazy(() => import('./components/RoutingView').then((m) => ({ default: m.RoutingView })));

type NavTab = 'overview' | 'providers' | 'routing' | 'agent' | 'gateway';
type Theme = 'light' | 'dark';

function ThemeToggle({ theme, onToggle, compact = false }: { theme: Theme; onToggle: () => void; compact?: boolean }) {
  const Icon = theme === 'light' ? Sun : Moon;
  const next = theme === 'light' ? 'dark' : 'light';
  return (
    <button type="button" className={`theme-toggle ${compact ? 'compact' : ''}`} onClick={onToggle}
      aria-label={`Switch to ${next} theme`} title={`Switch to ${next} theme`}>
      <Icon size={16} aria-hidden="true" />
      {!compact && <><span>{theme === 'light' ? 'Light' : 'Dark'} theme</span><span className="ml-auto text-xs opacity-70">Change</span></>}
    </button>
  );
}

const NAV_ITEMS: Array<{ id: NavTab; label: string; breadcrumb: string; icon: typeof Activity }> = [
  { id: 'overview', label: 'Overview & Analytics', breadcrumb: 'Overview & Analytics', icon: Activity },
  { id: 'providers', label: 'Providers & Keys', breadcrumb: 'Providers & Key Vault', icon: KeyRound },
  { id: 'routing', label: 'Routing & Fallbacks', breadcrumb: 'Routing Studio', icon: GitBranch },
  { id: 'agent', label: 'Agent Studio', breadcrumb: 'Multi-Step Agent Studio', icon: Bot },
  { id: 'gateway', label: 'Gateway & Rust Engine', breadcrumb: 'Gateway Playground & Rust Export', icon: Terminal },
];

const PAGE_INTROS: Record<Exclude<NavTab, 'agent'>, { title: string; description: string }> = {
  overview: { title: 'Overview', description: 'Monitor gateway traffic, latency, usage, and key health.' },
  providers: { title: 'Providers & keys', description: 'Manage provider connections and the keys available for routing.' },
  routing: { title: 'Routing studio', description: 'Configure model routing strategies and fallback behavior.' },
  gateway: { title: 'Gateway playground', description: 'Test gateway requests and explore the Rust engine export.' },
};

function Brand() {
  return (
    <div className="flex items-center gap-3">
      <img src="/axon-mark.svg" alt="" className="h-10 w-10 shrink-0" />
      <div className="min-w-0">
        <div className="font-display text-[20px] font-bold tracking-tight text-[var(--ui-fafafa)]">AXON<span className="text-[var(--ui-a78bfa)]">.</span></div>
        <div className="text-[10px] font-medium tracking-[0.12em] text-[var(--ui-a1a1aa)] uppercase">Control console</div>
      </div>
    </div>
  );
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const [activeTab, setActiveTab] = useState<NavTab>('agent');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [toast, setToast] = useState<{ msg: string; tone: 'ok' | 'err' } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try { localStorage.setItem('axon-theme', theme); } catch { /* Storage may be unavailable. */ }
  }, [theme]);
  const toggleTheme = () => setTheme((current) => current === 'light' ? 'dark' : 'light');

  useEffect(() => { window.scrollTo({ top: 0, behavior: 'auto' }); }, [activeTab]);
  useEffect(() => () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current); }, []);

  function notify(msg: string, tone: 'ok' | 'err' = 'ok') {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ msg, tone });
    toastTimerRef.current = setTimeout(() => { setToast(null); toastTimerRef.current = null; }, 3800);
  }

  function navigate(tab: NavTab) {
    setActiveTab(tab);
    setMobileNavOpen(false);
  }

  const currentNav = NAV_ITEMS.find((item) => item.id === activeTab)!;
  const navigation = (
    <nav aria-label="Main navigation" className="space-y-1 px-3">
      <div className="px-3 pb-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--ui-a1a1aa)]">Workspace</div>
      {NAV_ITEMS.map(({ id, label, icon: Icon }) => (
        <button key={id} type="button" onClick={() => navigate(id)} aria-current={activeTab === id ? 'page' : undefined}
          className={`console-nav-item ${activeTab === id ? 'is-active' : ''}`}>
          <Icon size={18} strokeWidth={1.8} className="shrink-0" />
          <span>{label}</span>
          {activeTab === id && <span className="nav-active-indicator" aria-hidden="true" />}
        </button>
      ))}
    </nav>
  );

  return (
    <div className="console-shell">
      <aside className="console-sidebar hidden lg:flex">
        <div className="console-brand"><Brand /></div>
        <div className="flex-1 pt-7">{navigation}</div>
        <div className="sidebar-foot">
          <div className="flex items-center gap-2 text-[var(--ui-d4d4d8)]"><Terminal size={15} className="text-[var(--ui-a78bfa)]" /> AXON Router</div>
          <div className="mt-2 font-mono text-[10px] text-[var(--ui-a1a1aa)]">/v1/chat/completions</div>
          <div className="mt-3"><ThemeToggle theme={theme} onToggle={toggleTheme} /></div>
        </div>
      </aside>
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 flex bg-black/65 lg:hidden">
          <aside className="console-sidebar flex w-[260px] max-w-[85vw]">
            <div className="console-brand flex items-center justify-between">
              <Brand />
              <button type="button" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} className="text-[var(--ui-d4d4d8)]"><X size={18} /></button>
            </div>
            <div className="pt-6">{navigation}</div>
          </aside>
          <button type="button" aria-label="Close navigation overlay" className="flex-1" onClick={() => setMobileNavOpen(false)} />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className={`console-topbar ${activeTab === 'agent' ? 'is-studio' : ''}`}>
          <div className="flex min-w-0 items-center gap-3">
            <button type="button" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation" className="text-[var(--ui-d4d4d8)] lg:hidden"><Menu size={20} /></button>
            <span className="hidden text-xs text-[var(--ui-a1a1aa)] sm:inline">Workspace</span>
            <span className="hidden text-[var(--ui-85858f)] sm:inline">/</span>
            <h1 className="truncate font-display text-sm font-semibold text-[var(--ui-fafafa)]">{currentNav.breadcrumb}</h1>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="lg:hidden"><ThemeToggle theme={theme} onToggle={toggleTheme} compact /></span>
            {activeTab !== 'agent' && (
              <button type="button" onClick={() => navigate('agent')} className="topbar-action hidden sm:inline-flex"><Bot size={15} /> Agent Studio</button>
            )}
            {activeTab !== 'gateway' && (
              <button type="button" onClick={() => navigate('gateway')} className="topbar-primary"><ArrowUpRight size={15} /> <span className="hidden sm:inline">Test Gateway</span><span className="sm:hidden">Gateway</span></button>
            )}
          </div>
        </header>
        <RuntimeStatusBanner />
        <main className={activeTab === 'agent' ? 'console-main agent-main' : 'console-main'}>
          {activeTab !== 'agent' && (
            <div className="page-intro">
              <h2>{PAGE_INTROS[activeTab].title}</h2>
              <p>{PAGE_INTROS[activeTab].description}</p>
            </div>
          )}
          <Suspense fallback={<div role="status" className="p-4 text-sm text-[var(--ui-a1a1aa)]">Loading workspace…</div>}>
          {activeTab === 'overview' && <OverviewView onNavigate={(tab) => navigate(tab)} onNotify={notify} />}
          {activeTab === 'providers' && <ProvidersView onNotify={notify} />}
          {activeTab === 'routing' && <RoutingView onNotify={notify} />}
          {activeTab === 'agent' && <AgentView onNotify={notify} />}
          {activeTab === 'gateway' && <GatewayView onNotify={notify} />}
          </Suspense>
        </main>
      </div>
      {toast && (
        <div role="status" className={`fixed bottom-5 right-5 z-50 max-w-[min(440px,calc(100vw-40px))] rounded-xl border px-4 py-3 text-sm shadow-lg ${toast.tone === 'err' ? 'border-[var(--ui-fb7185)] bg-[var(--ui-25171b)] text-[var(--ui-fca5a5)]' : 'border-[var(--ui-a78bfa)]/35 bg-[var(--ui-242429)] text-[var(--ui-e4e4e7)]'}`}>
          {toast.msg}
        </div>
      )}
    </div>
  );
}
