'use client';

import {
  LEGAL_ACCEPTANCE_STATUS_LABELS,
  LEGAL_REMINDER_COOLDOWN_DAYS,
  type LegalAcceptanceRowDto,
  type LegalReminderResultDto,
  type LegalSlug,
} from '@storageos/shared';
import { Download, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { adminApiFetchBlob } from '@/lib/admin/api';
import { useLegalAcceptances, useRemindLegal } from '@/lib/admin/legal-acceptance-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatDateTime } from '@/lib/format';

type Filter = 'pending' | 'done';

function resultText(r: LegalReminderResultDto): string {
  const parts = [
    r.tenants === 1
      ? 'Recordatorio enviado a 1 tenant'
      : `Recordatorio enviado a ${r.tenants} tenants`,
  ];
  const recent = r.skipped.filter((s) => s.reason === 'recently_reminded').length;
  const nobody = r.skipped.length - recent;
  if (recent > 0) parts.push(`${recent} ya avisados hace poco`);
  if (nobody > 0) parts.push(`${nobody} sin un correo al que escribir`);
  return `${parts.join(' · ')}.`;
}

/** Quién ha aceptado una versión y quién falta, con recordatorio y CSV. */
export function LegalAcceptancesDialog({
  slug,
  versionId,
  canEdit,
  onClose,
}: {
  slug: LegalSlug;
  versionId: string;
  canEdit: boolean;
  onClose: () => void;
}) {
  const data = useLegalAcceptances(slug, versionId);
  const remind = useRemindLegal(slug, versionId);
  const confirm = useConfirm();
  const [filter, setFilter] = useState<Filter | null>(null);

  const rows = data.data?.rows ?? [];
  const active: Filter = filter ?? ((data.data?.pending ?? 0) > 0 ? 'pending' : 'done');
  const shown = rows.filter((r) => (r.status === 'pending') === (active === 'pending'));
  const remindable = rows.filter(
    (r) => r.status === 'pending' && r.recipients > 0 && !r.remindableFrom,
  );

  async function send(targets: LegalAcceptanceRowDto[]) {
    const [first] = targets;
    if (!first) return;
    const ok = await confirm({
      title:
        targets.length === 1
          ? `¿Recordárselo a ${first.tenantName}?`
          : `¿Enviar el recordatorio a ${targets.length} tenants?`,
      description: `Reciben un correo sus propietarios. No se puede repetir al mismo tenant en ${LEGAL_REMINDER_COOLDOWN_DAYS} días.`,
      confirmLabel: 'Enviar',
    });
    if (!ok) return;
    try {
      toast.success(resultText(await remind.mutateAsync(targets.map((t) => t.tenantId))));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar.');
    }
  }

  async function download() {
    try {
      const blob = await adminApiFetchBlob(
        `/admin/platform/legal/${slug}/versions/${versionId}/acceptances/export`,
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `aceptaciones-${slug}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('No se pudo descargar.');
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[85vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle>Quién ha aceptado</DialogTitle>
          <DialogDescription>
            {data.data
              ? `${data.data.title} · versión del ${formatDate(data.data.createdAt)}. Sin la cuenta de demostración ni las dadas de baja.`
              : 'Cargando…'}
          </DialogDescription>
        </DialogHeader>
        {data.isError ? (
          <AdminError onRetry={() => void data.refetch()} />
        ) : !data.data ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant={active === 'pending' ? 'default' : 'outline'}
                  onClick={() => setFilter('pending')}
                >
                  Faltan ({data.data.pending})
                </Button>
                <Button
                  size="sm"
                  variant={active === 'done' ? 'default' : 'outline'}
                  onClick={() => setFilter('done')}
                >
                  Han aceptado ({data.data.accepted})
                </Button>
              </div>
              <div className="flex flex-wrap gap-1">
                <Button size="sm" variant="outline" onClick={() => void download()}>
                  <Download className="mr-1 size-4" />
                  CSV
                </Button>
                {canEdit && data.data.requested && remindable.length > 0 && (
                  <Button
                    size="sm"
                    disabled={remind.isPending}
                    onClick={() => void send(remindable)}
                  >
                    Recordar a {remindable.length}
                  </Button>
                )}
              </div>
            </div>
            {!data.data.requested && data.data.pending > 0 && (
              <p className="text-xs text-muted-foreground">
                Hay una petición posterior: los recordatorios se envían desde la más reciente.
              </p>
            )}
            <ul className="min-h-0 flex-1 divide-y overflow-y-auto rounded-md border text-sm">
              {shown.length === 0 && (
                <li className="p-3 text-muted-foreground">
                  {active === 'pending' ? 'No falta nadie.' : 'Todavía no la ha aceptado nadie.'}
                </li>
              )}
              {shown.map((r) => (
                <li key={r.tenantId} className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <span className="min-w-0 flex-1">
                    <Link href={`/admin/tenants/${r.tenantId}`} className="hover:underline">
                      {r.tenantName}
                    </Link>
                    <span className="block text-xs text-muted-foreground">
                      {r.status === 'pending'
                        ? r.recipients === 0
                          ? 'Sin un correo al que escribir (cuenta sin activar)'
                          : r.lastReminderAt
                            ? `Recordado el ${formatDateTime(r.lastReminderAt)}`
                            : 'Sin recordatorios'
                        : [
                            LEGAL_ACCEPTANCE_STATUS_LABELS[r.status],
                            r.acceptedAt && formatDateTime(r.acceptedAt),
                            r.acceptedBy,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                    </span>
                  </span>
                  {canEdit &&
                    data.data?.requested &&
                    r.status === 'pending' &&
                    r.recipients > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs"
                        disabled={remind.isPending || !!r.remindableFrom}
                        title={
                          r.remindableFrom
                            ? `Se podrá repetir el ${formatDate(r.remindableFrom)}`
                            : undefined
                        }
                        onClick={() => void send([r])}
                      >
                        Recordar
                      </Button>
                    )}
                </li>
              ))}
            </ul>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
