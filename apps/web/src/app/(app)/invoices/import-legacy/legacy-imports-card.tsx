'use client';

import { BellRing, Loader2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { useHasPermission } from '@/lib/auth/hooks';
import {
  useLegacyBalanceImports,
  useSetLegacyImportReminders,
  useUndoLegacyBalanceImport,
} from '@/lib/billing/legacy-balances';
import { formatDateTime, formatEur } from '@/lib/format';

/** Importaciones de saldos hechas: deshacer y activar sus recordatorios. */
export function LegacyImportsCard() {
  const canManage = useHasPermission('invoices:manage');
  const imports = useLegacyBalanceImports();
  const undo = useUndoLegacyBalanceImport();
  const reminders = useSetLegacyImportReminders();
  const ask = useConfirm();

  async function handleUndo(id: string): Promise<void> {
    const ok = await ask({
      title: '¿Deshacer esta importación?',
      description:
        'Se borran los saldos del lote que no tengan cobros, remesas ni planes de pago, y se restan de su contrato los saldos a favor que no se hayan gastado. Lo demás se queda.',
      confirmLabel: 'Deshacer',
      destructive: true,
    });
    if (!ok) return;
    try {
      const r = await undo.mutateAsync(id);
      toast.success(
        `${r.removed === 1 ? 'Borrado 1 saldo' : `Borrados ${r.removed} saldos`}${
          r.kept > 0
            ? `; ${r.kept === 1 ? 'se queda 1 porque ya tiene' : `se quedan ${r.kept} porque ya tienen`} cobros, remesa o avisos`
            : ''
        }${
          r.creditsReverted > 0
            ? `; ${r.creditsReverted === 1 ? '1 saldo a favor restado' : `${r.creditsReverted} saldos a favor restados`}`
            : ''
        }.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido deshacer.');
    }
  }

  async function handleReminders(id: string, count: number): Promise<void> {
    const ok = await ask({
      title: `¿Activar los cobros y recordatorios de ${count} saldos?`,
      description:
        'Entrarán en las remesas SEPA los de inquilinos con la cuenta domiciliada, y el escalado de impagos los tratará como una deuda más (recordatorios y, según tus ajustes, corte del acceso y expediente), contando desde hoy y sin recargo por mora.',
      confirmLabel: 'Activar',
    });
    if (!ok) return;
    try {
      const r = await reminders.mutateAsync({ importId: id, enabled: true });
      toast.success(`Cobros y recordatorios activados en ${r.updated} saldos.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se han podido activar.');
    }
  }

  if (imports.isLoading) {
    return (
      <div className="flex justify-center py-6">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  const rows = imports.data ?? [];
  if (rows.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Importaciones hechas</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0 space-y-0.5 text-sm">
                <p className="font-medium">
                  {formatDateTime(r.createdAt)} · {r.source}
                  {r.undoneAt && (
                    <Badge variant="outline" className="ml-2">
                      Deshecha
                    </Badge>
                  )}
                </p>
                <p className="text-muted-foreground">
                  {r.debtsCount} saldos ({formatEur(r.debtsTotal)})
                  {r.creditsCount > 0
                    ? ` · ${r.creditsCount} a favor (${formatEur(r.creditsTotal)})`
                    : ''}{' '}
                  · pendiente {formatEur(r.pendingTotal)}
                  {r.createdByName ? ` · ${r.createdByName}` : ''}
                </p>
                {r.remindersPaused > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {r.remindersPaused} en pausa: sin recordatorios ni cobros automáticos, y fuera
                    de las remesas SEPA
                  </p>
                )}
              </div>
              {canManage && !r.undoneAt && (
                <div className="flex flex-wrap gap-2">
                  {r.remindersPaused > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={reminders.isPending}
                      onClick={() => void handleReminders(r.id, r.remindersPaused)}
                    >
                      <BellRing className="mr-1 size-4" /> Activar cobros y recordatorios
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={undo.isPending}
                    onClick={() => void handleUndo(r.id)}
                  >
                    <Undo2 className="mr-1 size-4" /> Deshacer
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
