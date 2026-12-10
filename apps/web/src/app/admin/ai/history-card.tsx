'use client';

import { Loader2 } from 'lucide-react';

import { AdminError } from '@/components/admin/admin-error';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAdminAiHistory } from '@/lib/admin/ai-hooks';
import { formatDateTime } from '@/lib/format';

/** Quién cambió qué en los ajustes del asistente, y cuándo. */
export function AiHistoryCard() {
  const history = useAdminAiHistory();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Últimos cambios</CardTitle>
        <CardDescription>
          Los 20 más recientes de esta página. La clave nunca se muestra.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {history.isError ? (
          <AdminError onRetry={() => void history.refetch()} />
        ) : !history.data ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : history.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">Todavía no se ha cambiado nada.</p>
        ) : (
          <ul className="divide-y text-sm">
            {history.data.map((h) => (
              <li key={h.id} className="py-2">
                <p className="text-xs text-muted-foreground">
                  {formatDateTime(h.occurredAt)} · {h.author ?? 'Super admin eliminado'}
                </p>
                <ul className="mt-0.5">
                  {h.changes.length === 0 ? (
                    <li className="text-muted-foreground">Guardado sin cambios.</li>
                  ) : (
                    h.changes.map((c) => (
                      <li key={c.label} className="break-words">
                        <span className="font-medium">{c.label}:</span> {c.detail}
                      </li>
                    ))
                  )}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
