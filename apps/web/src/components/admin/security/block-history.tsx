'use client';

import { formatSpainDateTime, type SecurityBlockHistoryDto } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { useSecurityBlockHistory } from '@/lib/admin/security-hooks';

function ending(b: SecurityBlockHistoryDto): string {
  if (!b.endedHow) return 'Sigue en vigor';
  const when = formatSpainDateTime(b.endedAt);
  if (b.endedHow === 'expired') return `Caducó el ${when}`;
  const who = b.endedByName ? ` por ${b.endedByName}` : '';
  return b.endedHow === 'removed' ? `Quitado el ${when}${who}` : `Cambiado el ${when}${who}`;
}

/** Todos los bloqueos que ha habido: quién, por qué y cómo terminaron. */
export function BlockHistory() {
  const [open, setOpen] = useState(false);
  const history = useSecurityBlockHistory(open);

  return (
    <div className="space-y-2">
      <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Ocultar el historial' : 'Ver el historial'}
      </Button>
      {!open ? null : history.isError ? (
        <AdminError
          message="No se pudo cargar el historial."
          onRetry={() => void history.refetch()}
        />
      ) : !history.data ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : history.data.length === 0 ? (
        <p className="text-muted-foreground text-sm">Todavía no ha habido ningún bloqueo.</p>
      ) : (
        <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
          {history.data.map((b) => (
            <li key={b.id} className="rounded border p-2">
              <code className="break-all font-mono">{b.value}</code>
              <div className="text-muted-foreground text-xs">
                {formatSpainDateTime(b.createdAt)} ·{' '}
                {b.source === 'auto' ? 'automático' : `lo puso ${b.createdByName ?? 'alguien'}`}
                {b.reason ? ` · ${b.reason}` : ''}
              </div>
              <div className="text-muted-foreground text-xs">{ending(b)}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
