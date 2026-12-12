'use client';

import {
  AUTO_BLOCK_UNDO_DAYS,
  formatSpainDateTime,
  type SecurityBlockDto,
} from '@storageos/shared';
import { Loader2, X } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';

import { BlockDialog, type BlockTarget } from './block-dialog';
import { BlockHistory } from './block-history';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useRemoveSecurityBlock, useSecurityBlocks } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

/** Bloqueos en vigor y alta manual. */
export function BlocksCard() {
  const blocks = useSecurityBlocks();
  const remove = useRemoveSecurityBlock();
  const confirm = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [value, setValue] = useState('');
  const [target, setTarget] = useState<BlockTarget | null>(null);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return;
    setTarget({ kind: trimmed.includes('@') ? 'email' : 'ip', value: trimmed });
  }

  async function onRemove(block: SecurityBlockDto) {
    const auto = block.source === 'auto';
    const ok = await confirm({
      title: auto
        ? `¿Deshacer el bloqueo de ${block.value}?`
        : `¿Quitar el bloqueo de ${block.value}?`,
      description: auto
        ? `Podrá volver a intentar entrar, y no se volverá a bloquear sola en ${AUTO_BLOCK_UNDO_DAYS} días.`
        : 'Podrá volver a intentar entrar.',
      confirmLabel: auto ? 'Deshacer' : 'Quitar',
    });
    if (!ok) return;
    remove.mutate(block.id, {
      onSuccess: () => toast.success('Bloqueo quitado.'),
      onError: (err) =>
        toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido quitar.'),
    });
  }

  return (
    <Card id="bloqueos" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Bloqueos</CardTitle>
        <CardDescription>
          Cortan las entradas del equipo, del panel admin y del área de clientes, la recuperación de
          contraseña y el registro. Bloquear un email cierra además sus sesiones.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {isSuperadmin && (
          <form className="flex flex-wrap items-center gap-2" onSubmit={onSubmit}>
            <Input
              className="w-64"
              aria-label="IP o email"
              placeholder="IP o email"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <Button type="submit" variant="outline" disabled={!value.trim()}>
              Bloquear
            </Button>
          </form>
        )}
        {blocks.isError ? (
          <AdminError
            message="No se pudieron cargar los bloqueos."
            onRetry={() => void blocks.refetch()}
          />
        ) : !blocks.data ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : blocks.data.length === 0 ? (
          <p className="text-muted-foreground text-sm">No hay nada bloqueado.</p>
        ) : (
          <ul className="space-y-1 text-sm">
            {blocks.data.map((b) => (
              <li key={b.id} className="flex items-center justify-between gap-2 rounded border p-2">
                <div className="min-w-0">
                  <code className="break-all font-mono">{b.value}</code>
                  {b.source === 'auto' && (
                    <Badge variant="secondary" className="ml-2">
                      Automático
                    </Badge>
                  )}
                  <div className="text-muted-foreground text-xs">
                    {b.expiresAt
                      ? `Hasta el ${formatSpainDateTime(b.expiresAt)}`
                      : 'Sin fecha de fin'}
                    {b.createdByName ? ` · lo puso ${b.createdByName}` : ''}
                    {b.reason ? ` · ${b.reason}` : ''}
                  </div>
                </div>
                {isSuperadmin &&
                  (b.source === 'auto' ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      aria-label={`Deshacer el bloqueo de ${b.value}`}
                      disabled={remove.isPending}
                      onClick={() => void onRemove(b)}
                    >
                      Deshacer
                    </Button>
                  ) : (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-7 shrink-0"
                      aria-label={`Quitar el bloqueo de ${b.value}`}
                      disabled={remove.isPending}
                      onClick={() => void onRemove(b)}
                    >
                      <X className="size-4" />
                    </Button>
                  ))}
              </li>
            ))}
          </ul>
        )}
        <BlockHistory />
      </CardContent>
      {target && (
        <BlockDialog
          target={target}
          onClose={() => {
            setTarget(null);
            setValue('');
          }}
        />
      )}
    </Card>
  );
}
