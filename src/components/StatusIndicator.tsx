import { AlertTriangle, CheckCircle2, Clock, ShieldAlert, XCircle } from 'lucide-react';
import type { KeyHealthStatus } from '../types';

export function HealthStatusLabel({ status }: { status: KeyHealthStatus }) {
  switch (status) {
    case 'available':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ui-10b981)] whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          Available
        </span>
      );
    case 'degraded':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ui-f59e0b)] whitespace-nowrap">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          Degraded
        </span>
      );
    case 'rate-limited':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ui-f59e0b)] whitespace-nowrap">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          Rate Limited
        </span>
      );
    case 'circuit-open':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ui-ef4444)] whitespace-nowrap">
          <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
          Circuit Open
        </span>
      );
    case 'dead':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ui-ef4444)] whitespace-nowrap">
          <XCircle className="w-3.5 h-3.5 shrink-0" />
          Dead
        </span>
      );
  }
}
