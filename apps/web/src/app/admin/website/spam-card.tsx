'use client';

import { Loader2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useDeleteSpamMessage, useNotSpam, useSpamMessages } from '@/lib/admin/spam-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

/** Envíos de los formularios apartados como spam. Sin ninguno, no se enseña. */
export function SpamCard() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const spam = useSpamMessages();
  const restore = useNotSpam();
  const remove = useDeleteSpamMessage();
  const items = spam.data?.items ?? [];

  if (items.length === 0) return null;

  const fail = (err: unknown) =>
    toast.error(err instanceof ApiError ? err.body.message : 'No se pudo completar.');

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Apartados como spam</CardTitle>
        <CardDescription>
          No han avisado ni han entrado en Leads. Si alguno es de una persona, pulsa «No es spam» y
          seguirá el camino normal.
          {spam.data?.nextCursor ? ' Se enseñan los 30 últimos.' : ''}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {items.map((m) => (
            <li key={m.id} className="space-y-1 py-3">
              <p className="break-words text-sm font-medium">
                {m.name} <span className="font-normal text-muted-foreground">· {m.email}</span>
              </p>
              <p className="text-xs text-muted-foreground">
                {formatDateTime(m.createdAt)} · {m.spamReason}
              </p>
              <p className="line-clamp-3 break-words text-sm">{m.message}</p>
              {canEdit && (
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={restore.isPending}
                    onClick={() =>
                      void restore
                        .mutateAsync(m.id)
                        .then(() => toast.success('Recuperado: ya está en Leads.'))
                        .catch(fail)
                    }
                  >
                    {restore.isPending && restore.variables === m.id && (
                      <Loader2 className="mr-1 size-4 animate-spin" />
                    )}
                    No es spam
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={remove.isPending}
                    onClick={() =>
                      void confirm({
                        title: '¿Borrar este envío?',
                        description: 'No se puede deshacer.',
                        confirmLabel: 'Borrar',
                        destructive: true,
                      }).then((ok) => {
                        if (ok) void remove.mutateAsync(m.id).catch(fail);
                      })
                    }
                  >
                    <Trash2 className="mr-1 size-4" />
                    Borrar
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
