'use client';

import {
  PLATFORM_SEPA_EXCLUDED_REASON_LABELS,
  type PlatformSepaEligibleTenantDto,
  type PlatformSepaInstallmentDto,
  type PlatformSepaRemittanceDto,
  type PlatformSepaRemittanceItemDto,
  type PlatformSepaRemittancePreviewDto,
} from '@storageos/shared';
import { type ColumnDef } from '@tanstack/react-table';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileText,
  MinusCircle,
  Plus,
  Undo2,
  XCircle,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { DataTable } from '@/components/data-table';
import { DateSelect } from '@/components/month-year-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  downloadPlatformSepaRemittanceXml,
  useAdminPlatformSepaRemittance,
  useAdminPlatformSepaRemittances,
  useAdminPlatformSepaSettings,
  useBouncePlatformSepaRemittanceItem,
  useCancelPlatformSepaRemittance,
  useConfirmPlatformSepaRemittance,
  useCreatePlatformSepaRemittance,
  usePlatformSepaRemittancePreview,
  useRemovePlatformSepaRemittanceItem,
  useRetryPlatformSepaPrenotices,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';

/** Hoy en hora de España (YYYY-MM-DD). */
function madridToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
}

function statusOf(r: PlatformSepaRemittanceDto): {
  label: string;
  variant: 'default' | 'secondary' | 'outline' | 'destructive';
} {
  if (r.status === 'generated') return { label: 'Sin confirmar', variant: 'secondary' };
  if (r.status === 'cancelled') return { label: 'Cancelada', variant: 'outline' };
  if (r.collectedCount === 0 && r.bouncedCount > 0) {
    return { label: 'Devuelta', variant: 'destructive' };
  }
  return { label: 'Cobrada', variant: 'default' };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function installmentsText(list: PlatformSepaInstallmentDto[]): string {
  return list.map((i) => `${formatDate(i.date)} (${formatEur(i.amount)})`).join(' · ');
}

export default function PlatformSepaRemittancesPage() {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const list = useAdminPlatformSepaRemittances();
  const settings = useAdminPlatformSepaSettings();
  const cancelMut = useCancelPlatformSepaRemittance();
  const [detailId, setDetailId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  // Los avisos al super admin enlazan a una remesa concreta (`?id=`).
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('id');
    if (id) setDetailId(id);
  }, []);

  async function handleCancel(id: string) {
    const ok = await confirm({
      title: 'Cancelar la remesa',
      description:
        'Úsalo si no la has subido al banco, si el banco la rechazó entera o si algún preaviso no llegó a tiempo. Se avisa a los tenants de que ese cargo no se hará y sus cuotas se podrán domiciliar en otra remesa.',
      confirmLabel: 'Cancelar remesa',
      destructive: true,
    });
    if (!ok) return;
    try {
      await cancelMut.mutateAsync(id);
      toast.success('Remesa cancelada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cancelar.');
    }
  }

  const columns: ColumnDef<PlatformSepaRemittanceDto>[] = [
    {
      accessorKey: 'name',
      header: 'Nombre',
      cell: ({ row }) => (
        <div className="min-w-0">
          <span className="font-medium">{row.original.name}</span>
          {row.original.automatic && (
            <span className="block text-xs text-muted-foreground">Preparada sola</span>
          )}
          {row.original.creditorMayBeStale && (
            <p className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-3 w-3 shrink-0" /> Los datos de la cuenta cambiaron tras
              generarla: cancélala y genera otra
            </p>
          )}
          {row.original.status === 'generated' && row.original.fileChangedAt && (
            <p className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-3 w-3 shrink-0" /> Se quitó un adeudo: descarga el fichero
              nuevo
            </p>
          )}
        </div>
      ),
    },
    {
      accessorKey: 'collectionDate',
      header: 'Fecha de cobro',
      cell: ({ row }) => (
        <span className="whitespace-nowrap">{formatDate(row.original.collectionDate)}</span>
      ),
    },
    {
      accessorKey: 'itemCount',
      header: 'Adeudos',
      cell: ({ row }) => {
        const r = row.original;
        return (
          <div className="text-sm">
            {r.itemCount}
            {r.status === 'confirmed' && (
              <p className="text-xs text-muted-foreground">
                {r.collectedCount} cobrados
                {r.bouncedCount > 0 && (
                  <span className="text-destructive"> · {r.bouncedCount} devueltos</span>
                )}
              </p>
            )}
            {r.removedCount > 0 && r.status !== 'cancelled' && (
              <p className="text-xs text-muted-foreground">{r.removedCount} quitados</p>
            )}
          </div>
        );
      },
    },
    {
      accessorKey: 'total',
      header: 'Total',
      cell: ({ row }) => <span className="whitespace-nowrap">{formatEur(row.original.total)}</span>,
    },
    {
      accessorKey: 'status',
      header: 'Estado',
      cell: ({ row }) => {
        const s = statusOf(row.original);
        return <Badge variant={s.variant}>{s.label}</Badge>;
      },
    },
    {
      id: 'actions',
      header: '',
      cell: ({ row }) => (
        <div className="flex flex-wrap gap-1">
          {canEdit && row.original.status !== 'cancelled' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void downloadPlatformSepaRemittanceXml(row.original.id).catch(() =>
                  toast.error('No se pudo descargar.'),
                )
              }
            >
              <Download className="mr-1 h-4 w-4" /> Fichero
            </Button>
          )}
          {canEdit &&
            (row.original.status === 'generated' ||
              (row.original.status === 'confirmed' && row.original.pendingCount > 0)) && (
              <Button variant="outline" size="sm" onClick={() => setConfirmId(row.original.id)}>
                <CheckCircle2 className="mr-1 h-4 w-4" />
                {row.original.status === 'generated' ? 'Confirmar cobro' : 'Terminar de confirmar'}
              </Button>
            )}
          {canEdit && row.original.status === 'generated' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleCancel(row.original.id)}
              disabled={cancelMut.isPending}
            >
              <XCircle className="mr-1 h-4 w-4" /> Cancelar
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => setDetailId(row.original.id)}>
            <Eye className="mr-1 h-4 w-4" /> Ver detalle
          </Button>
        </div>
      ),
    },
  ];

  const configured = settings.data?.configured && settings.data.enabled;

  return (
    <div className="min-w-0 space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Remesas SEPA</h1>
        <p className="text-sm text-muted-foreground">
          Genera el fichero de adeudos (pain.008) que domicilia la cuota de los tenants que pagan
          por domiciliación y confirma el cobro cuando el banco lo cargue.
        </p>
      </div>

      {settings.data && !configured && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-200">
          Configura y activa primero la cuenta en <strong>Cobros → Cuenta SEPA (BBVA)</strong> para
          poder generar remesas.
        </div>
      )}

      {list.isError ? (
        <AdminError onRetry={() => void list.refetch()} />
      ) : (
        <DataTable
          columns={columns}
          data={list.data ?? []}
          isLoading={list.isLoading}
          searchPlaceholder="Buscar remesa..."
          emptyText="Aún no se ha generado ninguna remesa."
          toolbarRight={configured && canEdit ? <CreateRemittanceDialog /> : null}
        />
      )}

      <RemittanceDetailDialog id={detailId} onClose={() => setDetailId(null)} />
      <ConfirmRemittanceDialog id={confirmId} onClose={() => setConfirmId(null)} />
    </div>
  );
}

const ITEM_STATUS: Record<PlatformSepaRemittanceItemDto['itemStatus'], string> = {
  pending: 'Pendiente',
  collected: 'Cobrado',
  bounced: 'Devuelto',
  cancelled: 'Quitado',
};
const PRENOTICE: Record<NonNullable<PlatformSepaRemittanceItemDto['prenoticeStatus']>, string> = {
  sent: 'Preaviso enviado',
  failed: 'Preaviso no enviado (error)',
  no_email: 'Preaviso no enviado (sin email)',
};

/** Detalle de una remesa: cada adeudo con su cuenta, cuotas y preaviso. */
function RemittanceDetailDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const detail = useAdminPlatformSepaRemittance(id ?? '', id !== null);
  const bounce = useBouncePlatformSepaRemittanceItem();
  const remove = useRemovePlatformSepaRemittanceItem();
  const retry = useRetryPlatformSepaPrenotices();

  async function handleBounce(item: PlatformSepaRemittanceItemDto) {
    const ok = await confirm({
      title: `Devolución del adeudo de ${item.tenantName}`,
      description:
        'Se deshace el cobro (su factura recibe el abono) y se le avisa. Si su periodo ya venció, la cuota pasa a impago. A la segunda devolución seguida deja de entrar en las remesas.',
      confirmLabel: 'Marcar como devuelto',
      destructive: true,
      input: { label: 'Motivo (opcional)', placeholder: 'AM04, MD06, cuenta cancelada…' },
    });
    if (!ok) return;
    try {
      await bounce.mutateAsync({
        itemId: item.id,
        remittanceId: id!,
        reason: ok.value || undefined,
      });
      toast.success('Adeudo marcado como devuelto.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo.');
    }
  }

  async function handleRemove(item: PlatformSepaRemittanceItemDto) {
    const ok = await confirm({
      title: `Quitar el adeudo de ${item.tenantName}`,
      description:
        'Se genera otro fichero sin ese adeudo y se avisa al tenant de que el cargo no se hará. Si ya subiste el fichero al banco, anula allí ese adeudo.',
      confirmLabel: 'Quitar adeudo',
      destructive: true,
      input: { label: 'Motivo', placeholder: 'Ha pagado por transferencia…', required: true },
    });
    if (!ok) return;
    try {
      await remove.mutateAsync({ itemId: item.id, remittanceId: id!, reason: ok.value });
      toast.success('Adeudo quitado. Descarga el fichero nuevo.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo.');
    }
  }

  const items = detail.data?.items ?? [];
  const missingPrenotices = items.filter(
    (i) => i.itemStatus === 'pending' && i.prenoticeStatus !== 'sent',
  ).length;

  async function handleRetryPrenotices() {
    try {
      const r = await retry.mutateAsync(id!);
      if (r.failed + r.noEmail === 0) toast.success(`Preavisos enviados: ${r.sent}`);
      else
        toast.warning(
          `Enviados ${r.sent}; sin enviar ${r.failed + r.noEmail}. Revisa el email de facturación de esos tenants.`,
        );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo.');
    }
  }

  const notFound = detail.error instanceof ApiError && detail.error.statusCode === 404;

  return (
    <Dialog open={id !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{detail.data ? detail.data.name : 'Detalle de la remesa'}</DialogTitle>
          {detail.data && (
            <DialogDescription>
              Cobro el {formatDate(detail.data.collectionDate)} ·{' '}
              {plural(detail.data.itemCount, 'adeudo', 'adeudos')} · {formatEur(detail.data.total)}{' '}
              · {statusOf(detail.data).label}
            </DialogDescription>
          )}
        </DialogHeader>
        {notFound ? (
          <p className="py-4 text-center text-sm text-muted-foreground">Esa remesa no existe.</p>
        ) : detail.isError ? (
          <AdminError onRetry={() => void detail.refetch()} />
        ) : detail.isLoading ? (
          <p className="py-4 text-center text-sm text-muted-foreground">Cargando…</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {items.map((item) => (
              <li key={item.id} className="space-y-1 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">{item.tenantName}</span>
                  <span className="text-sm font-semibold tabular-nums">
                    {formatEur(item.amount)}
                  </span>
                </div>
                <p className="text-muted-foreground">
                  Cuenta ····{item.ibanLast4} · mandato {item.mandateReference} ·{' '}
                  {item.sequenceType === 'FRST' ? 'primer adeudo' : 'recurrente'} ·{' '}
                  {item.endToEndId}
                </p>
                <p className="text-muted-foreground">
                  {item.periods > 1
                    ? `${item.periods} cuotas: ${installmentsText(item.installments)}`
                    : `Cuota del ${formatDate(item.periodCovered)}`}
                </p>
                <p>
                  <span className="font-medium">{ITEM_STATUS[item.itemStatus]}</span>
                  {item.itemStatus === 'bounced' && item.bounceReason && ` · ${item.bounceReason}`}
                  {item.itemStatus === 'cancelled' &&
                    item.removedReason &&
                    ` · ${item.removedReason}`}
                </p>
                <p
                  className={
                    item.prenoticeStatus === 'sent'
                      ? 'text-muted-foreground'
                      : 'text-amber-700 dark:text-amber-400'
                  }
                >
                  {item.prenoticeStatus ? PRENOTICE[item.prenoticeStatus] : 'Preaviso pendiente'}
                  {item.prenoticeStatus === 'sent' && item.prenoticeRecipients
                    ? ` a ${item.prenoticeRecipients}`
                    : ''}
                  {item.prenoticeSentAt ? ` el ${formatDate(item.prenoticeSentAt)}` : ''}
                </p>
                {canEdit && (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {item.itemStatus === 'collected' && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void handleBounce(item)}
                        disabled={bounce.isPending}
                      >
                        <Undo2 className="mr-1 h-4 w-4" /> Marcar como devuelto
                      </Button>
                    )}
                    {item.itemStatus === 'pending' && detail.data?.status === 'generated' && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void handleRemove(item)}
                        disabled={remove.isPending}
                      >
                        <MinusCircle className="mr-1 h-4 w-4" /> Quitar de la remesa
                      </Button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {detail.data?.status === 'generated' && missingPrenotices > 0 && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            {missingPrenotices === 1
              ? 'A 1 tenant no le ha llegado el preaviso.'
              : `A ${missingPrenotices} tenants no les ha llegado el preaviso.`}{' '}
            Sin preaviso a tiempo pueden devolver el cargo: reenvíalo o cancela la remesa.
          </p>
        )}
        <DialogFooter className="flex-wrap gap-2">
          {canEdit && detail.data?.status === 'generated' && missingPrenotices > 0 && (
            <Button
              variant="outline"
              onClick={() => void handleRetryPrenotices()}
              disabled={retry.isPending}
            >
              Reenviar preavisos
            </Button>
          )}
          <Button variant="outline" onClick={onClose}>
            Cerrar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Confirmar el cobro: solo a partir del día del cargo, marcando los adeudos que
 * el banco rechazó (esos no se registran ni se facturan).
 */
function ConfirmRemittanceDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const detail = useAdminPlatformSepaRemittance(id ?? '', id !== null);
  const confirmMut = useConfirmPlatformSepaRemittance();
  const [rejected, setRejected] = useState<Set<string>>(new Set());
  useEffect(() => setRejected(new Set()), [id]);

  const r = detail.data;
  const pending = (r?.items ?? []).filter((i) => i.itemStatus === 'pending');
  const tooEarly = !!r && r.status === 'generated' && madridToday() < r.collectionDate;
  const collectTotal = pending.filter((i) => !rejected.has(i.id)).reduce((s, i) => s + i.amount, 0);

  async function submit() {
    if (!id) return;
    try {
      const res = await confirmMut.mutateAsync({ id, rejectedItemIds: [...rejected] });
      if (res.skipped && res.skipped.length > 0) {
        toast.warning(
          `Confirmada. ${plural(res.skipped.length, 'adeudo no se ha registrado', 'adeudos no se han registrado')} porque ya no procedían: si el banco los cobró, devuélvelos.`,
        );
      } else {
        toast.success('Remesa confirmada.');
      }
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo confirmar.');
    }
  }

  return (
    <Dialog open={id !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Confirmar el cobro{r ? ` de «${r.name}»` : ''}</DialogTitle>
          <DialogDescription>
            Hazlo cuando el banco haya cargado la remesa. Marca los adeudos que el banco rechazó: no
            se registran ni se facturan. Los cobrados se registran con fecha del día del cargo.
          </DialogDescription>
        </DialogHeader>
        {detail.isError ? (
          <AdminError onRetry={() => void detail.refetch()} />
        ) : !r ? (
          <p className="py-4 text-center text-sm text-muted-foreground">Cargando…</p>
        ) : (
          <>
            {tooEarly && (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                El banco la carga el {formatDate(r.collectionDate)}: se puede confirmar a partir de
                ese día.
              </p>
            )}
            <ul className="divide-y rounded-md border">
              {pending.map((i) => (
                <li key={i.id} className="flex items-center justify-between gap-2 p-2 text-sm">
                  <label className="flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={rejected.has(i.id)}
                      onChange={(e) =>
                        setRejected((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(i.id);
                          else next.delete(i.id);
                          return next;
                        })
                      }
                    />
                    <span className="truncate">{i.tenantName}</span>
                  </label>
                  <span className="whitespace-nowrap text-xs">
                    {rejected.has(i.id) ? 'Rechazado' : formatEur(i.amount)}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-sm">
              Se registran {plural(pending.length - rejected.size, 'cobro', 'cobros')} por{' '}
              <strong>{formatEur(collectTotal)}</strong>
              {rejected.size > 0 ? ` · ${plural(rejected.size, 'rechazado', 'rechazados')}` : ''}.
            </p>
          </>
        )}
        <DialogFooter className="flex-wrap gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={!r || tooEarly || confirmMut.isPending || pending.length === 0}
          >
            {confirmMut.isPending ? 'Confirmando…' : 'Confirmar cobro'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateRemittanceDialog() {
  const [open, setOpen] = useState(false);
  const preview = usePlatformSepaRemittancePreview();
  const create = useCreatePlatformSepaRemittance();
  const submitting = useRef(false);
  const [data, setData] = useState<PlatformSepaRemittancePreviewDto | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [name, setName] = useState('');
  const [collectionDate, setCollectionDate] = useState<string | undefined>(undefined);

  async function load() {
    setPreviewError(false);
    try {
      const res = await preview.mutateAsync();
      setData(res);
      setSelected(new Set(res.eligible.map((e) => e.tenantId)));
      setCollectionDate((d) =>
        d && d >= res.earliestCollectionDate ? d : res.earliestCollectionDate,
      );
    } catch {
      setPreviewError(true);
    }
  }

  function onOpenChange(o: boolean) {
    setOpen(o);
    if (o) void load();
    else setData(null);
  }

  function toggle(tenantId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(tenantId)) next.delete(tenantId);
      else next.add(tenantId);
      return next;
    });
  }

  const selectedTotal =
    data?.eligible
      .filter((e: PlatformSepaEligibleTenantDto) => selected.has(e.tenantId))
      .reduce((s, e) => s + e.amount, 0) ?? 0;
  const tooSoon = !!data && !!collectionDate && collectionDate < data.earliestCollectionDate;

  async function submit() {
    if (submitting.current) return;
    if (!name.trim() || !collectionDate) {
      toast.error('Completa el nombre y la fecha de cobro.');
      return;
    }
    if (selected.size === 0) {
      toast.error('Selecciona al menos un tenant.');
      return;
    }
    submitting.current = true;
    try {
      await create.mutateAsync({ name, collectionDate, tenantIds: [...selected] });
      toast.success('Remesa generada. Descarga el fichero y súbelo al banco.');
      setOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo generar.');
    } finally {
      submitting.current = false;
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button>
          <Plus className="mr-1 h-4 w-4" /> Nueva remesa
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Nueva remesa SEPA</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="rem-name">Nombre</Label>
              <Input
                id="rem-name"
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
                placeholder="Remesa de junio"
              />
            </div>
            <div className="space-y-1">
              <Label>Fecha de cobro</Label>
              <DateSelect value={collectionDate} onChange={setCollectionDate} future />
              {data && (
                <p
                  className={tooSoon ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
                >
                  Como pronto el {formatDate(data.earliestCollectionDate)}: el mandato pacta{' '}
                  {data.prenoticeDays} días de preaviso. Al crear la remesa se avisa por correo a
                  cada tenant del importe y la fecha.
                </p>
              )}
            </div>
          </div>

          {previewError ? (
            <AdminError onRetry={() => void load()} message="No se pudo calcular la remesa." />
          ) : preview.isPending || !data ? (
            <p className="py-4 text-center text-sm text-muted-foreground">Calculando tenants…</p>
          ) : (
            <>
              <ul className="max-h-72 divide-y overflow-auto rounded-md border">
                {data.eligible.map((e) => (
                  <li key={e.tenantId} className="flex items-start gap-2 p-2 text-xs">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      aria-label={`Incluir ${e.tenantName}`}
                      checked={selected.has(e.tenantId)}
                      onChange={() => toggle(e.tenantId)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium">{e.tenantName}</span>
                        <span className="text-sm tabular-nums">{formatEur(e.amount)}</span>
                      </div>
                      <p className="text-muted-foreground">
                        ····{e.ibanLast4} · {e.mandateReference} ·{' '}
                        {e.sequenceType === 'FRST' ? 'primer adeudo' : 'recurrente'}
                        {e.retry && ' · reintento tras una devolución'}
                      </p>
                      <p className="text-muted-foreground">
                        {e.periods > 1
                          ? `${e.periods} cuotas: ${installmentsText(e.installments)}`
                          : `Cuota del ${formatDate(e.periodCovered)}`}
                      </p>
                    </div>
                  </li>
                ))}
                {data.eligible.length === 0 && (
                  <li className="py-4 text-center text-sm text-muted-foreground">
                    No hay tenants domiciliables con mandato activo.
                  </li>
                )}
              </ul>
              {(data.excluded.length > 0 || data.withoutMandate.length > 0) && (
                <div className="space-y-1 rounded-md border bg-muted/30 p-2 text-xs">
                  <p className="flex items-center gap-1 font-medium">
                    <FileText className="h-3 w-3" /> No incluidos
                  </p>
                  <ul className="space-y-0.5 text-muted-foreground">
                    {data.withoutMandate.map((w) => (
                      <li key={w.tenantId}>
                        {w.tenantName}:{' '}
                        {w.expiredMandate
                          ? 'mandato caducado (36 meses sin adeudos)'
                          : w.pendingSignature
                            ? 'mandato sin firmar'
                            : 'sin mandato'}
                      </li>
                    ))}
                    {data.excluded.map((x) => (
                      <li key={x.tenantId}>
                        {x.tenantName}: {PLATFORM_SEPA_EXCLUDED_REASON_LABELS[x.reason]}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="text-sm">
                Seleccionados: <strong>{selected.size}</strong> · Total{' '}
                <strong className="text-emerald-600 dark:text-emerald-400">
                  {formatEur(selectedTotal)}
                </strong>
              </p>
            </>
          )}
        </div>
        <DialogFooter className="flex-wrap gap-2">
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancelar
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={create.isPending || selected.size === 0 || tooSoon}
          >
            {create.isPending ? 'Generando…' : 'Generar remesa'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
