'use client';

import { HELP_MISS_LABELS } from '@storageos/shared';
import { Check, Loader2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAdminHelpMisses, useHelpMissAction } from '@/lib/admin/help-topics-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const INITIAL = 8;

/** Lo que los tenants buscan y no encuentran: dice qué guía escribir después. */
export function HelpMissesCard() {
  const misses = useAdminHelpMisses();
  const action = useHelpMissAction();
  const canEdit = useIsSuperadmin();
  const [all, setAll] = useState(false);
  const [showResolved, setShowResolved] = useState(false);

  const rows = (misses.data ?? []).filter((m) => showResolved || !m.resolvedAt);
  const shown = all ? rows : rows.slice(0, INITIAL);

  async function run(id: string, kind: 'resolve' | 'remove') {
    try {
      await action.mutateAsync({ id, action: kind });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo hacer.');
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Lo que no encuentran</CardTitle>
        <CardDescription>
          Búsquedas de «Cómo funciona» sin resultado, pantallas sin guía donde se pulsa «?» y
          preguntas al asistente sin guía. Ordenado por las que más piden.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {misses.isError ? (
          <AdminError onRetry={() => void misses.refetch()} />
        ) : misses.isLoading ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nada pendiente.</p>
        ) : (
          <ul className="divide-y">
            {shown.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <span className="min-w-0 flex-1 break-words font-medium">{m.query}</span>
                <Badge variant="outline">{HELP_MISS_LABELS[m.kind]}</Badge>
                <Badge variant="secondary">{m.count} veces</Badge>
                {m.requestedCount > 0 && (
                  <Badge className="bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                    {m.requestedCount} {m.requestedCount === 1 ? 'petición' : 'peticiones'}
                  </Badge>
                )}
                <span className="text-xs text-muted-foreground">
                  {m.resolvedAt ? 'Atendida' : `Última: ${formatDateTime(m.lastSeenAt)}`}
                </span>
                {canEdit && (
                  <span className="flex gap-1">
                    {!m.resolvedAt && (
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Marcar como atendida"
                        title="Marcar como atendida"
                        onClick={() => void run(m.id, 'resolve')}
                      >
                        <Check className="size-4" aria-hidden />
                      </Button>
                    )}
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Borrar"
                      title="Borrar"
                      onClick={() => void run(m.id, 'remove')}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-3 text-sm">
          {rows.length > INITIAL && (
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => setAll(!all)}
            >
              {all ? 'Ver menos' : `Ver las ${rows.length}`}
            </button>
          )}
          <button
            type="button"
            className="text-muted-foreground hover:underline"
            onClick={() => setShowResolved(!showResolved)}
          >
            {showResolved ? 'Ocultar las atendidas' : 'Ver también las atendidas'}
          </button>
        </div>
      </CardContent>
    </Card>
  );
}
