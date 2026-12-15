import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { AXON_RUNTIME_REVISION } from '../../shared/runtimeVersion';

export function RuntimeStatusBanner() {
  const [status, setStatus] = useState<'ready' | 'stale' | 'offline'>('ready');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    let checking = false;
    let controller: AbortController | undefined;
    async function check() {
      if (checking) return;
      checking = true;
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 5000);
      try {
        const response = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('Server unavailable');
        const health = await response.json();
        if (active) setStatus(health.runtimeRevision === AXON_RUNTIME_REVISION ? 'ready' : 'stale');
      } catch {
        if (active) setStatus('offline');
      } finally {
        window.clearTimeout(timeout);
        checking = false;
      }
    }
    void check();
    window.addEventListener('focus', check);
    const interval = window.setInterval(check, 60000);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', check);
    };
  }, [attempt]);

  if (status === 'ready') return null;
  return (
    <div className="runtime-banner" role="status">
      <AlertTriangle size={18} className="shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <strong>{status === 'stale' ? 'AXON server update needed' : 'AXON server unavailable'}</strong>
        <span className="runtime-banner-detail">
          {status === 'stale' ? ' Stop the old server with Ctrl+C and run npm run dev.' : ' Check that the AXON server is running.'}
        </span>
      </div>
      <button type="button" onClick={() => setAttempt((value) => value + 1)}>Check again</button>
    </div>
  );
}
