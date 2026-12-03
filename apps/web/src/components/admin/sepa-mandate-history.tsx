'use client';

import { Download, RotateCcw, XCircle } from 'lucide-react';
import { toast } from 'sonner';

import type { PlatformSepaMandateDto } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { adminApiFetchBlob } from '@/lib/admin/api';
import {
  useAdminPlatformSepaMandates,
  useAdminTenantSepaMandates,
  useCancelTenantSepaMandate,
  useReincludePlatformSepaTenant,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';

const STATUS: Record<PlatformSepaMandateDto['status'], string> = {
  active: 'Vigente',
  cancelled: 'Cancelado',
  expired: 'Caducado',
};

const CANCELLED_BY: Record<string, string> = {
  tenant: 'por el tenant',
  admin: 'por el administrador',
  system: 'por caducidad',
};

/** Descarga el PDF de un mandato (el vigente o uno anterior). Lleva el IBAN completo. */
export async function downloadSepaMandatePdf(
  tenantId: string,
  mandate: Pick<PlatformSepaMandateDto, 'id' | 'reference'>,
  reason?: string,
): Promise<void> {
  try {
    const params = new URLSearchParams({ mandateId: mandate.id });
    if (reason) params.set('reason', reason);
    const blob = await adminApiFetchBlob(
      `/admin/tenants/${tenantId}/sepa-mandate/document?${params.toString()}`,
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mandato-${mandate.reference}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  } catch {
    toast.error('No se pudo descargar el mandato.');
  }
}

/**
 * Mandatos SEPA del tenant en su ficha: el vigente y los anteriores
 * (cancelados, sustituidos o caducados), con su PDF —la prueba ante una
 * reclamación, que el deudor puede hacer hasta 13 meses después—, cancelar el
 * vigente (pasa a pago manual en el mismo paso) y volver a incluirlo en las
 * remesas si salió tras dos devoluciones.
 */
export function SepaMandateHistory({
  tenantId,
  showEmpty = false,
}: {
  tenantId: string;
  /** Sin mandatos, dice «Sin mandatos SEPA» en vez de no pintar nada. */
  showEmpty?: boolean;
}) {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const history = useAdminTenantSepaMandates(tenantId);
  const rows = useAdminPlatformSepaMandates();
  const cancel = useCancelTenantSepaMandate();
  const reinclude = useReincludePlatformSepaTenant();
  const excluded = rows.data?.find((r) => r.tenantId === tenantId)?.excludedFromRemittances;
  const mandates = history.data ?? [];

  async function handleCancel() {
    const ok = await confirm({
      title: 'Cancelar el mandato SEPA',
      description:
        'Si su cuota se domicilia, pasa a pago manual en el mismo paso y el adeudo que tenga en una remesa sin confirmar sale de ella. El mandato se conserva con su PDF.',
      confirmLabel: 'Cancelar mandato',
      destructive: true,
      input: {
        label: 'Motivo',
        placeholder: 'Lo pide el cliente, cuenta cerrada…',
        required: true,
      },
    });
    if (!ok) return;
    try {
      await cancel.mutateAsync({ id: tenantId, reason: ok.value });
      toast.success('Mandato cancelado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cancelar el mandato.');
    }
  }

  /**
   * Tenant anonimizado: la prueba se conserva 14 meses por si reclama un adeudo;
   * descargarla pide el motivo, que queda en el registro de acciones.
   */
  async function handleRetainedPdf(m: PlatformSepaMandateDto) {
    const ok = await confirm({
      title: 'Descargar la prueba del mandato',
      description:
        'El tenant está anonimizado. Su mandato se guarda solo como prueba ante una reclamación del adeudo y la descarga queda registrada.',
      confirmLabel: 'Descargar',
      input: {
        label: 'Motivo',
        placeholder: 'Reclamación del adeudo del…',
        required: true,
      },
    });
    if (!ok) return;
    if (ok.value.trim().length < 5) {
      toast.error('Escribe un motivo de al menos 5 caracteres.');
      return;
    }
    await downloadSepaMandatePdf(tenantId, m, ok.value.trim());
  }

  async function handleReinclude() {
    const ok = await confirm({
      title: 'Volver a incluir en las remesas',
      description:
        'Su banco devolvió dos adeudos seguidos. Si ya está resuelto (otra cuenta, saldo), la próxima remesa volverá a domiciliar su cuota.',
      confirmLabel: 'Volver a incluir',
    });
    if (!ok) return;
    try {
      await reinclude.mutateAsync(tenantId);
      toast.success('Vuelve a entrar en las remesas.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo.');
    }
  }

  if (history.isError) {
    return <p className="text-xs text-destructive">No se pudo cargar el historial de mandatos.</p>;
  }
  if (mandates.length === 0 && !excluded) {
    return showEmpty && history.isSuccess ? (
      <p className="text-sm text-muted-foreground">Sin mandatos SEPA.</p>
    ) : null;
  }

  return (
    <div className="space-y-2">
      {excluded && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <span>
            Fuera de las remesas SEPA: su banco devolvió dos adeudos seguidos. Su cuota cuenta como
            impago.
          </span>
          {canEdit && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handleReinclude()}
              disabled={reinclude.isPending}
            >
              <RotateCcw className="mr-1 h-3.5 w-3.5" /> Volver a incluir en remesas
            </Button>
          )}
        </div>
      )}
      {mandates.length > 0 && (
        <ul className="divide-y rounded-md border text-xs">
          {mandates.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 p-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">Cuenta ····{m.ibanLast4}</span>
                  <Badge variant={m.status === 'active' ? 'default' : 'outline'}>
                    {m.replaced ? 'Sustituido' : STATUS[m.status]}
                  </Badge>
                  <span className="text-muted-foreground">{m.reference}</span>
                </div>
                <p className="text-muted-foreground">
                  Firmado el {formatDate(m.signedAt)}
                  {m.signedByName ? ` · titular ${m.signedByName}` : ''}
                  {m.lastCollectedAt ? ` · último adeudo ${formatDate(m.lastCollectedAt)}` : ''}
                  {m.status === 'active' ? ` · caduca el ${formatDate(m.expiresOn)}` : ''}
                  {m.cancelledAt
                    ? m.replaced
                      ? ` · sustituido por otra cuenta el ${formatDate(m.cancelledAt)}`
                      : ` · cancelado el ${formatDate(m.cancelledAt)} ${CANCELLED_BY[m.cancelledBy ?? ''] ?? ''}`
                    : ''}
                </p>
                {m.evidenceRetainedUntil && (
                  <p className="text-muted-foreground">
                    Tenant anonimizado: la prueba se conserva hasta el{' '}
                    {formatDate(m.evidenceRetainedUntil)} y después se borra sola.
                  </p>
                )}
                {m.evidencePurgedAt && (
                  <p className="text-muted-foreground">
                    La prueba se borró el {formatDate(m.evidencePurgedAt)} (14 meses tras el último
                    adeudo).
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {m.hasDocument && canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void (m.evidenceRetainedUntil
                        ? handleRetainedPdf(m)
                        : downloadSepaMandatePdf(tenantId, m))
                    }
                  >
                    <Download className="mr-1 h-3.5 w-3.5" /> PDF
                  </Button>
                )}
                {m.status === 'active' && canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void handleCancel()}
                    disabled={cancel.isPending}
                  >
                    <XCircle className="mr-1 h-3.5 w-3.5" /> Cancelar
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
