'use client';

import {
  platformInvoiceNet,
  platformInvoiceStatusLabel,
  platformInvoiceTotals,
  platformInvoiceTypeLabel,
  type PlatformInvoiceDto,
} from '@storageos/shared';
import { AlertTriangle, Download, FileText, Loader2, Mail, Settings } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { RectifyDialog } from '@/app/admin/tenants/[id]/platform-invoices-card';
import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useRequestFiscalData } from '@/lib/admin/dunning-hooks';
import {
  fetchPlatformInvoicePdf,
  useAdminPlatformInvoices,
  useAdminPlatformInvoicesReview,
  useGenerateMissingPlatformPdfs,
  useIssuePlatformInvoice,
  useResendPlatformInvoice,
  useRetryPlatformCredit,
  useSubstituteOwnPlatformInvoice,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { downloadCsv } from '@/lib/csv';
import { formatEur } from '@/lib/format';

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('es-ES', { timeZone: 'Europe/Madrid' });
const monthKey = (iso: string) =>
  new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' }).slice(0, 7);
/** «Diciembre de 2026» (con `capitalize` salía «Diciembre De 2026»). */
const monthLabel = (key: string) => {
  const s = new Date(`${key}-15T12:00:00Z`).toLocaleDateString('es-ES', {
    month: 'long',
    year: 'numeric',
  });
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const errMsg = (err: unknown, fallback: string) =>
  err instanceof ApiError ? err.body.message : fallback;
const PROVIDERS: Record<string, string> = {
  stripe: 'Stripe',
  sepa: 'Remesa SEPA',
  redsys: 'Tarjeta (Redsys)',
  bank_transfer: 'Transferencia',
  cash: 'Efectivo',
  paypal: 'PayPal',
  other: 'Otro',
};

/** Neto de una factura con la regla común (la de Finanzas y el IVA del trimestre). */
const netOf = (i: PlatformInvoiceDto) =>
  platformInvoiceNet({
    baseAmount: i.baseAmount,
    taxAmount: i.taxAmount,
    total: i.total,
    correctionMethod: i.correctionMethod,
    rectifies: i.rectifies,
  });

/**
 * Todas las facturas de suscripción que emite TrasterOS a los tenants: lo que
 * hay que revisar (cobros sin factura, abonos pendientes, PDF que faltan),
 * buscar, abrir el PDF, reenviarla, rectificarla y los totales por mes con la
 * misma regla que Finanzas.
 */
export default function PlatformInvoicesPage() {
  const year = new Date().getFullYear();
  const [selectedYear, setSelectedYear] = useState(String(year));
  const [search, setSearch] = useState('');
  const [target, setTarget] = useState<PlatformInvoiceDto | null>(null);
  const [fixTarget, setFixTarget] = useState<PlatformInvoiceDto | null>(null);
  const canEdit = useIsSuperadmin();
  const resend = useResendPlatformInvoice();
  const list = useAdminPlatformInvoices(`${selectedYear}-01-01`, `${selectedYear}-12-31`);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = [...(list.data ?? [])].reverse();
    if (!q) return all;
    return all.filter((i) =>
      [i.fullNumber, i.tenantName, i.tenantTaxId ?? '', i.concept ?? '', i.planName ?? '']
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [list.data, search]);

  const byMonth = useMemo(() => {
    const map = new Map<string, PlatformInvoiceDto[]>();
    for (const i of rows) {
      const k = monthKey(i.issuedAt);
      map.set(k, [...(map.get(k) ?? []), i]);
    }
    return [...map.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([k, invs]) => [k, platformInvoiceTotals(invs)] as const);
  }, [rows]);
  const totals = useMemo(() => platformInvoiceTotals(rows), [rows]);

  if (list.isError) return <AdminError onRetry={() => void list.refetch()} />;

  async function openPdf(id: string) {
    try {
      window.open(await fetchPlatformInvoicePdf(id), '_blank', 'noopener,noreferrer');
    } catch (err) {
      toast.error(errMsg(err, 'No se pudo abrir el PDF'));
    }
  }

  async function doResend(inv: PlatformInvoiceDto) {
    try {
      const res = await resend.mutateAsync(inv.id);
      toast.success(`Factura ${inv.fullNumber} reenviada a ${res.sentTo}.`);
    } catch (err) {
      toast.error(errMsg(err, 'No se pudo reenviar.'));
    }
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Facturas emitidas</h1>
          <p className="text-sm text-muted-foreground">
            Facturas de suscripción que TrasterOS emite a los tenants.
          </p>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link href="/admin/platform-billing">
            <Settings className="mr-2 size-4" />
            Datos del emisor y exportación
          </Link>
        </Button>
      </div>

      <ReviewCard canEdit={canEdit} />

      <div className="flex flex-wrap items-center gap-2">
        <Select value={selectedYear} onValueChange={setSelectedYear}>
          <SelectTrigger className="h-9 w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Array.from({ length: 6 }, (_, i) => String(year - i)).map((y) => (
              <SelectItem key={y} value={y}>
                {y}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          className="h-9 max-w-xs"
          placeholder="Buscar por número, tenant o NIF"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          // Mismo dato que la exportación del servidor: solo el rol superadmin.
          disabled={rows.length === 0 || !canEdit}
          title={canEdit ? undefined : 'Solo el rol superadmin descarga las facturas'}
          onClick={() =>
            downloadCsv(`facturas-suscripcion-${selectedYear}.csv`, [
              [
                'Número',
                'Tipo',
                'Rectifica a',
                'Fecha',
                'Tenant',
                'NIF',
                'Concepto',
                'Base',
                'IVA',
                'Total',
                'Base neta',
                'IVA neto',
                'Total neto',
                'Estado',
              ],
              ...rows.map((i) => {
                const net = netOf(i);
                return [
                  i.fullNumber,
                  platformInvoiceTypeLabel(i),
                  i.rectifies?.fullNumber ?? '',
                  day(i.issuedAt),
                  i.tenantName,
                  i.tenantTaxId ?? '',
                  i.concept ?? (i.planName ? `Suscripción ${i.planName}` : ''),
                  i.baseAmount,
                  i.taxAmount,
                  i.total,
                  net.base,
                  net.tax,
                  net.total,
                  platformInvoiceStatusLabel(i.status),
                ];
              }),
            ])
          }
        >
          <Download className="mr-2 size-4" />
          CSV
        </Button>
      </div>

      {byMonth.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              Por mes · {totals.invoiced.count} facturas · neto {formatEur(totals.net.total)}
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              Misma regla que Finanzas y el IVA del trimestre: una factura sustituida cuenta en su
              fecha, su sustitutiva solo la diferencia y los abonos restan.
            </p>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1 pr-3 font-normal">Mes</th>
                  <th className="py-1 pr-3 text-right font-normal">Facturas</th>
                  <th className="py-1 pr-3 text-right font-normal">Facturado</th>
                  <th className="py-1 pr-3 text-right font-normal">Abonos</th>
                  <th className="py-1 pr-3 text-right font-normal">Base neta</th>
                  <th className="py-1 pr-3 text-right font-normal">IVA neto</th>
                  <th className="py-1 text-right font-normal">Neto</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {byMonth.map(([k, m]) => (
                  <tr key={k} className="border-t">
                    <td className="py-1 pr-3">{monthLabel(k)}</td>
                    <td className="py-1 pr-3 text-right">{m.invoiced.count}</td>
                    <td className="py-1 pr-3 text-right">{formatEur(m.invoiced.total)}</td>
                    <td className="py-1 pr-3 text-right">{formatEur(m.credited.total)}</td>
                    <td className="py-1 pr-3 text-right">{formatEur(m.net.base)}</td>
                    <td className="py-1 pr-3 text-right">{formatEur(m.net.tax)}</td>
                    <td className="py-1 text-right font-medium">{formatEur(m.net.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}

      {list.isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : rows.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {search ? 'Ninguna factura coincide con la búsqueda.' : 'No hay facturas este año.'}
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="divide-y p-0">
            {rows.map((inv) => {
              const rect = inv.invoiceType !== 'F1';
              const isCredit = inv.correctionMethod === 'differences';
              // La que vale: una factura sin sustituir o una sustitutiva.
              const current =
                inv.status === 'issued' && (!rect || inv.correctionMethod === 'substitution');
              const own = Boolean(inv.ownTenantInvoiceId);
              const canRectify = canEdit && current && !own;
              const canFix = canEdit && current && own && inv.missing.length > 0;
              const substitutedBy = inv.rectifiedBy.find(
                (r) => r.correctionMethod === 'substitution',
              );
              return (
                <div
                  key={inv.id}
                  className="flex flex-col gap-2 p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{inv.fullNumber}</span>
                      {rect ? (
                        <Badge variant="outline">
                          {platformInvoiceTypeLabel(inv)}
                          {inv.rectifies ? ` de ${inv.rectifies.fullNumber}` : ''}
                        </Badge>
                      ) : null}
                      {inv.status === 'rectified' ? (
                        <Badge variant="outline">
                          Sustituida{substitutedBy ? ` por ${substitutedBy.fullNumber}` : ''}
                        </Badge>
                      ) : inv.status !== 'issued' ? (
                        <Badge variant="outline">{platformInvoiceStatusLabel(inv.status)}</Badge>
                      ) : null}
                      {inv.missing.length > 0 && current && (
                        <Badge variant="outline" className="text-amber-700 dark:text-amber-400">
                          Falta {inv.missing.join(' y ')}
                        </Badge>
                      )}
                      {inv.creditPending && (
                        <Badge variant="outline" className="text-red-700 dark:text-red-400">
                          Abono pendiente {formatEur(inv.creditPending.amount)}
                        </Badge>
                      )}
                      {inv.correctionMethod === 'substitution' && !netOf(inv).counts && (
                        <span className="text-xs text-muted-foreground">
                          (no suma: mismos importes que la sustituida)
                        </span>
                      )}
                    </div>
                    <p className="text-muted-foreground">
                      <Link
                        href={`/admin/tenants/${inv.tenantId}?tab=payments`}
                        className="hover:underline"
                      >
                        {inv.tenantName}
                      </Link>{' '}
                      · {day(inv.issuedAt)} ·{' '}
                      {inv.concept ?? (inv.planName ? `Suscripción ${inv.planName}` : '')}
                    </p>
                    {own && current && !isCredit && (
                      <p className="text-xs text-muted-foreground">
                        Emitida por el negocio propio: los abonos se hacen desde sus Facturas y
                        aparecen aquí solos.
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <span className="mr-1 font-semibold tabular-nums">{formatEur(inv.total)}</span>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={inv.hasPdf ? 'Ver PDF' : 'Generar y ver el PDF'}
                      title={inv.hasPdf ? 'Ver PDF' : 'Sin PDF todavía: se genera al abrirlo'}
                      onClick={() => void openPdf(inv.id)}
                    >
                      <FileText className={inv.hasPdf ? 'size-4' : 'size-4 opacity-50'} />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Reenviar por correo"
                      title="Reenviar por correo (al email de facturación actual)"
                      disabled={resend.isPending}
                      onClick={() => void doResend(inv)}
                    >
                      <Mail className="size-4" />
                    </Button>
                    {canRectify && (
                      <Button size="sm" variant="outline" onClick={() => setTarget(inv)}>
                        Rectificar
                      </Button>
                    )}
                    {canFix && (
                      <Button size="sm" variant="outline" onClick={() => setFixTarget(inv)}>
                        Corregir datos
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {target && (
        <RectifyDialog
          tenantId={target.tenantId}
          invoice={target}
          onClose={() => setTarget(null)}
        />
      )}
      {fixTarget && <FixOwnDialog invoice={fixTarget} onClose={() => setFixTarget(null)} />}
    </div>
  );
}

/**
 * Lo que hay que revisar: cobros sin factura (con el motivo y «Emitir»), abonos
 * pendientes («Reintentar») y facturas sin PDF. No se pinta si no hay nada.
 */
function ReviewCard({ canEdit }: { canEdit: boolean }) {
  const review = useAdminPlatformInvoicesReview();
  const issue = useIssuePlatformInvoice();
  const retry = useRetryPlatformCredit();
  const pdfs = useGenerateMissingPlatformPdfs();
  const askData = useRequestFiscalData();
  const data = review.data;
  if (!data) return null;
  const empty =
    data.uninvoiced.length === 0 && data.pendingCredits.length === 0 && data.withoutPdf === 0;
  if (empty) return null;

  return (
    <Card className="border-amber-300 dark:border-amber-800">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <AlertTriangle className="size-4 text-amber-600" />
          Para revisar
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {data.uninvoiced.length > 0 && (
          <div className="space-y-1">
            <p className="font-medium">Cobros sin factura ({data.uninvoiced.length})</p>
            <p className="text-xs text-muted-foreground">
              Se reintentan solos cada hora y al completar el tenant sus datos fiscales.
            </p>
            <ul className="divide-y">
              {data.uninvoiced.map((u) => (
                <li
                  key={u.paymentId}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <div className="min-w-0">
                    <Link
                      href={`/admin/tenants/${u.tenantId}?tab=payments`}
                      className="font-medium hover:underline"
                    >
                      {u.tenantName}
                    </Link>{' '}
                    <span className="text-muted-foreground">
                      · {formatEur(u.amount)} · {PROVIDERS[u.provider] ?? u.provider}
                      {u.paidAt ? ` · ${day(u.paidAt)}` : ''}
                      {u.refundedAmount > 0
                        ? ` · devuelto ${formatEur(u.refundedAmount)} (al emitir, con su abono)`
                        : ''}
                    </span>
                    <p className="text-xs text-amber-700 dark:text-amber-400">
                      {u.error ?? 'Sin intentar (la facturación no estaba activada al cobrarlo)'}
                    </p>
                    {(u.fiscalMissing?.length ?? 0) > 0 && (
                      <p className="text-xs text-muted-foreground">
                        Le faltan: {u.fiscalMissing!.join(', ')}.
                      </p>
                    )}
                  </div>
                  {canEdit && (u.fiscalMissing?.length ?? 0) > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={askData.isPending}
                      onClick={async () => {
                        try {
                          const r = await askData.mutateAsync(u.tenantId);
                          toast.success(
                            `Datos pedidos por correo a ${r.recipients} ${r.recipients === 1 ? 'dirección' : 'direcciones'}.`,
                          );
                        } catch (err) {
                          toast.error(errMsg(err, 'No se pudieron pedir los datos.'));
                        }
                      }}
                    >
                      Pedir datos
                    </Button>
                  )}
                  {canEdit && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={issue.isPending}
                      onClick={async () => {
                        try {
                          const inv = await issue.mutateAsync(u.paymentId);
                          toast.success(`Factura ${inv.fullNumber} emitida.`);
                        } catch (err) {
                          toast.error(errMsg(err, 'No se pudo emitir la factura.'));
                        }
                      }}
                    >
                      Emitir
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {data.pendingCredits.length > 0 && (
          <div className="space-y-1">
            <p className="font-medium">Abonos pendientes ({data.pendingCredits.length})</p>
            <p className="text-xs text-muted-foreground">
              Dinero devuelto cuya factura aún no tiene su rectificativa.
            </p>
            <ul className="divide-y">
              {data.pendingCredits.map((c) => (
                <li
                  key={c.invoiceId}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <div className="min-w-0">
                    <span className="font-medium">{c.fullNumber}</span>{' '}
                    <span className="text-muted-foreground">
                      · {c.tenantName} · {formatEur(c.amount)}
                    </span>
                    {c.error && <p className="text-xs text-red-700 dark:text-red-400">{c.error}</p>}
                  </div>
                  {canEdit && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={retry.isPending}
                      onClick={async () => {
                        try {
                          await retry.mutateAsync(c.invoiceId);
                          toast.success('Abono emitido.');
                        } catch (err) {
                          toast.error(errMsg(err, 'No se pudo emitir el abono.'));
                        }
                      }}
                    >
                      Reintentar
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {data.withoutPdf > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p>
              <span className="font-medium">{data.withoutPdf} facturas sin PDF.</span>{' '}
              <span className="text-muted-foreground">Se generan solas cada hora.</span>
            </p>
            {canEdit && (
              <Button
                size="sm"
                variant="outline"
                disabled={pdfs.isPending}
                onClick={async () => {
                  try {
                    const r = await pdfs.mutateAsync();
                    toast.success(
                      `${r.generated} PDF generados${r.remaining > 0 ? `; quedan ${r.remaining}` : ''}${
                        r.failed > 0 ? ` (${r.failed} fallaron)` : ''
                      }.`,
                    );
                  } catch (err) {
                    toast.error(errMsg(err, 'No se pudieron generar los PDF.'));
                  }
                }}
              >
                Generar los PDF que faltan
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** «Corregir datos» de una factura emitida por el negocio propio (sustitución). */
function FixOwnDialog({ invoice, onClose }: { invoice: PlatformInvoiceDto; onClose: () => void }) {
  const fix = useSubstituteOwnPlatformInvoice();
  const [reason, setReason] = useState(`Faltaban ${invoice.missing.join(' y ')} del cliente`);
  async function submit() {
    try {
      const res = await fix.mutateAsync({ id: invoice.id, reason });
      toast.success(`Factura ${res.fullNumber} emitida con los datos corregidos.`);
      onClose();
    } catch (err) {
      toast.error(errMsg(err, 'No se pudo corregir la factura.'));
    }
  }
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Corregir datos de {invoice.fullNumber}</DialogTitle>
          <DialogDescription>
            El negocio propio emite una rectificativa por sustitución con los mismos importes y los
            datos de facturación actuales del tenant (complétalos antes en su ficha). El cobro pasa
            a la nueva factura y se envía al tenant.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1">
          <Label>Motivo</Label>
          <Textarea value={reason} rows={2} onChange={(e) => setReason(e.target.value)} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={fix.isPending || reason.trim().length < 3}
          >
            Emitir la sustitutiva
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
