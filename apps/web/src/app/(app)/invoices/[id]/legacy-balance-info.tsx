'use client';

import { BellOff, BellRing, History } from 'lucide-react';
import { toast } from 'sonner';

import type { InvoiceDto } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/auth/api';
import { useSetInvoiceReminders } from '@/lib/billing/legacy-balances';
import { formatDate } from '@/lib/format';

/**
 * Saldo pendiente de una factura del sistema anterior: de qué factura sale,
 * que no es una factura nuestra y si tiene los recordatorios activados.
 */
export function LegacyBalanceInfo({
  invoice,
  canManage,
}: {
  invoice: InvoiceDto;
  canManage: boolean;
}) {
  const reminders = useSetInvoiceReminders();
  const ask = useConfirm();
  const legacy = invoice.legacy;
  const open = invoice.status === 'issued' || invoice.status === 'overdue';

  async function toggle(enabled: boolean): Promise<void> {
    if (enabled) {
      const ok = await ask({
        title: '¿Activar los cobros y recordatorios de este saldo?',
        description:
          'Entrará en las remesas SEPA si el inquilino tiene la cuenta domiciliada, y el escalado de impagos lo tratará como una deuda más: recordatorios por correo y, según tus ajustes, corte del acceso y expediente. Los pasos se cuentan desde hoy, no desde el vencimiento original. Sin recargo por mora: no es una factura nuestra.',
        confirmLabel: 'Activar',
      });
      if (!ok) return;
    }
    try {
      await reminders.mutateAsync({ id: invoice.id, enabled });
      toast.success(
        enabled ? 'Cobros y recordatorios activados.' : 'Cobros y recordatorios pausados.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido cambiar.');
    }
  }

  return (
    <div className="max-w-2xl space-y-2 rounded-md border border-dashed bg-muted/30 p-3 text-sm">
      <p className="flex items-start gap-2">
        <History className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span>
          Saldo pendiente de la factura <strong>{legacy?.number ?? 'sin número'}</strong>
          {legacy?.issueDate ? ` del ${formatDate(legacy.issueDate)}` : ''} del sistema anterior
          {legacy?.source ? ` (${legacy.source})` : ''}. Se cobra aquí, pero no es una factura
          nuestra: no va a Veri*Factu ni a los libros, y no se rectifica ni lleva recargo.
        </span>
      </p>
      {open && (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          {invoice.dunningPaused ? (
            <>
              <BellOff className="size-4" />
              <span>Sin recordatorios ni cobros automáticos, y fuera de las remesas SEPA.</span>
              {canManage && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={reminders.isPending}
                  onClick={() => void toggle(true)}
                >
                  Activar cobros y recordatorios
                </Button>
              )}
            </>
          ) : (
            <>
              <BellRing className="size-4" />
              <span>Con recordatorios de impago; se domicilia en las remesas SEPA.</span>
              {canManage && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={reminders.isPending}
                  onClick={() => void toggle(false)}
                >
                  Pausarlos
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
