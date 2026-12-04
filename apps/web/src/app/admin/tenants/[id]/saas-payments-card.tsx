'use client';

import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { hasInstallments, InstallmentPaymentForm } from './installment-payment-form';

import type { AdminTenantAccountDto, SaasPaymentProviderValue } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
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
import { adminApiFetch } from '@/lib/admin/api';
import {
  fetchPlatformInvoicePdf,
  useAddManualPaymentDeps,
  useAddManualSaasPayment,
  useAdminTenantAccount,
  useAdminTenantPlatformInvoices,
  useAdminTenantSaasPayments,
  useIssuePlatformInvoice,
  useRecordRedsysRefund,
  useSyncTenantSaasPayments,
} from '@/lib/admin/hooks';
import { useVoidSaasPayment } from '@/lib/admin/tenant-lifecycle-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { parseAmount } from '@/lib/format';

function fmtDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString('es-ES') : '—';
}

function fmtMoney(amount: number, currency: string): string {
  return amount.toLocaleString('es-ES', { style: 'currency', currency: currency || 'EUR' });
}

/** Periodo cubierto + duración legible (p. ej. "1 mes", "1 año"). */
function fmtPeriod(start: string | null, end: string | null): string {
  if (!start || !end) return '—';
  const s = new Date(start);
  const e = new Date(end);
  const months = Math.max(1, Math.round((e.getTime() - s.getTime()) / (30.4 * 24 * 3600 * 1000)));
  const dur = months >= 12 ? `${Math.round(months / 12)} año(s)` : `${months} mes(es)`;
  return `${fmtDate(start)} → ${fmtDate(end)} · ${dur}`;
}

const STATUS_LABELS: Record<string, string> = {
  paid: 'Pagado',
  failed: 'Fallido',
  pending: 'Pendiente',
  void: 'Anulado',
  voided: 'Anulado',
  refunded: 'Devuelto',
  partially_refunded: 'Devuelto en parte',
};

const PROVIDER_LABELS: Record<string, string> = {
  stripe: 'Stripe',
  paypal: 'PayPal',
  cash: 'Efectivo',
  bank_transfer: 'Transferencia',
  redsys: 'Tarjeta o Bizum (Redsys)',
  sepa: 'Domiciliación SEPA',
  coupon: 'Cuota a 0 € por cupón',
  other: 'Otro',
};

const PROVIDER_OPTIONS: { value: SaasPaymentProviderValue; label: string }[] = [
  { value: 'cash', label: 'Efectivo' },
  { value: 'bank_transfer', label: 'Transferencia' },
  { value: 'paypal', label: 'PayPal' },
  { value: 'stripe', label: 'Stripe' },
  { value: 'other', label: 'Otro' },
];

export function SaasPaymentsCard({
  tenantId,
  readOnly = false,
}: {
  tenantId: string;
  /** Tenant anonimizado: solo se ve. */
  readOnly?: boolean;
}) {
  const canEdit = useIsSuperadmin() && !readOnly;
  const ask = useConfirm();
  const voidPayment = useVoidSaasPayment(tenantId);
  const refundPayment = useRecordRedsysRefund(tenantId);

  /**
   * Devolución o contracargo de un pago con tarjeta del TPV hecho en el panel
   * del banco: el banco no avisa a la aplicación, se registra aquí.
   */
  async function onRefund(paymentId: string, left: number, currency: string) {
    const amountRes = await ask({
      title: 'Registrar devolución del pago con tarjeta',
      description: `Para una devolución o un contracargo hecho en el panel del banco (el banco no avisa a la aplicación). Si se devuelve todo (${fmtMoney(left, currency)}), se deshace el periodo que dio y el cupón recupera su uso; la factura recibe su rectificativa.`,
      confirmLabel: 'Siguiente',
      input: {
        label: 'Importe devuelto (€)',
        required: true,
        defaultValue: String(left).replace('.', ','),
      },
    });
    if (!amountRes) return;
    const amount = parseAmount(amountRes.value);
    if (amount === null || !(amount > 0) || amount > left + 0.001) {
      toast.error(`El importe debe estar entre 0,01 y ${fmtMoney(left, currency)}.`);
      return;
    }
    const reasonRes = await ask({
      title: 'Motivo de la devolución',
      confirmLabel: 'Registrar la devolución',
      destructive: true,
      input: {
        label: 'Motivo',
        required: true,
        placeholder: 'Devolución pedida por el cliente, contracargo…',
      },
    });
    if (!reasonRes) return;
    try {
      await refundPayment.mutateAsync({
        paymentId,
        reason: reasonRes.value,
        ...(Math.abs(amount - left) < 0.005 ? {} : { amount }),
      });
      toast.success('Devolución registrada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo registrar.');
    }
  }

  async function onVoid(paymentId: string, amount: string) {
    const res = await ask({
      title: 'Anular el pago',
      description: `Se anula el pago de ${amount}: se deshace la ampliación del periodo que dio, el cupón recupera su uso y su factura recibe la rectificativa. Si después debe y el periodo ya venció, vuelve a pago pendiente.`,
      confirmLabel: 'Anular el pago',
      destructive: true,
      input: { label: 'Motivo', required: true },
    });
    if (!res) return;
    try {
      await voidPayment.mutateAsync({ paymentId, reason: res.value });
      toast.success('Pago anulado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo anular.');
    }
  }
  const payments = useAdminTenantSaasPayments(tenantId);
  const sync = useSyncTenantSaasPayments();
  const platformInvoices = useAdminTenantPlatformInvoices(tenantId);
  const issueInvoice = useIssuePlatformInvoice(tenantId);
  const invoiceByPayment = useMemo(
    () => new Map((platformInvoices.data ?? []).map((inv) => [inv.paymentId, inv])),
    [platformInvoices.data],
  );
  const [manualOpen, setManualOpen] = useState(false);

  async function onIssue(paymentId: string) {
    try {
      await issueInvoice.mutateAsync(paymentId);
      toast.success('Factura emitida.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }
  async function onDownload(invoiceId: string) {
    try {
      const url = await fetchPlatformInvoicePdf(invoiceId);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Sin PDF disponible');
    }
  }

  async function onSync() {
    try {
      const res = await sync.mutateAsync(tenantId);
      toast.success(`Sincronizados ${res.synced} pagos desde Stripe.`);
    } catch {
      toast.error('No se pudieron sincronizar los pagos.');
    }
  }

  const rows = payments.data ?? [];
  // Neto de lo devuelto (también los pagos devueltos en parte o del todo).
  const totalPaid = rows
    .filter((p) => ['paid', 'partially_refunded', 'refunded'].includes(p.status))
    .reduce((s, p) => s + p.amount - (p.refundedAmount ?? 0), 0);

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-base">Historial de pagos (suscripción)</CardTitle>
        <div className="flex flex-wrap justify-end gap-2">
          {canEdit && (
            <Button variant="outline" size="sm" onClick={onSync} disabled={sync.isPending}>
              {sync.isPending ? 'Sincronizando…' : 'Sincronizar con Stripe'}
            </Button>
          )}
          {!readOnly && (
            <Button size="sm" onClick={() => setManualOpen(true)} disabled={!canEdit}>
              Añadir pago manual
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {payments.isLoading ? (
          <p className="text-sm text-muted-foreground">Cargando…</p>
        ) : payments.isError ? (
          <AdminError onRetry={() => void payments.refetch()} />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Sin pagos registrados. Los cobros de Stripe se guardan aquí automáticamente; también
            puedes «Añadir pago manual» (efectivo, transferencia, PayPal…).
          </p>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Total cobrado:{' '}
              <span className="font-medium text-foreground">
                {fmtMoney(totalPaid, rows[0]?.currency ?? 'EUR')}
              </span>{' '}
              · {rows.length} pago(s)
            </p>
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="p-2">Fecha</th>
                    <th className="p-2">Origen</th>
                    <th className="p-2">Periodo</th>
                    <th className="p-2">Plan</th>
                    <th className="p-2 text-right">Importe</th>
                    <th className="p-2">Estado</th>
                    <th className="p-2">Factura</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => {
                    const inv = invoiceByPayment.get(p.id);
                    const lines = inv?.lines ?? [];
                    return (
                      <Fragment key={p.id}>
                        <tr className="border-t">
                          <td className="p-2 whitespace-nowrap">
                            {fmtDate(p.paidAt ?? p.createdAt)}
                          </td>
                          <td className="p-2">{PROVIDER_LABELS[p.provider] ?? p.provider}</td>
                          <td className="p-2 text-xs text-muted-foreground">
                            {fmtPeriod(p.periodStart, p.periodEnd)}
                          </td>
                          <td className="p-2">{p.planName ?? p.planSlug ?? '—'}</td>
                          <td className="p-2 text-right tabular-nums">
                            {fmtMoney(p.amount, p.currency)}
                            {p.discount ? (
                              <span className="block text-xs text-muted-foreground">
                                −{fmtMoney(p.discount, p.currency)} desc.
                              </span>
                            ) : null}
                          </td>
                          <td className="p-2">
                            {STATUS_LABELS[p.status] ?? p.status}
                            {p.disputed && (
                              <span className="ml-1 text-xs text-destructive">· contracargo</span>
                            )}
                            {p.voidReason && (
                              <span className="block text-xs text-muted-foreground">
                                {p.voidReason}
                              </span>
                            )}
                            {canEdit && p.refundable && (
                              <button
                                type="button"
                                className="block text-xs text-destructive hover:underline"
                                disabled={refundPayment.isPending}
                                onClick={() =>
                                  void onRefund(
                                    p.id,
                                    Math.round((p.amount - p.refundedAmount) * 100) / 100,
                                    p.currency,
                                  )
                                }
                              >
                                Registrar devolución
                              </button>
                            )}
                            {canEdit && p.voidable && (
                              <button
                                type="button"
                                className="block text-xs text-destructive hover:underline"
                                disabled={voidPayment.isPending}
                                onClick={() => void onVoid(p.id, fmtMoney(p.amount, p.currency))}
                              >
                                Anular
                              </button>
                            )}
                          </td>
                          <td className="space-x-2 p-2">
                            {p.invoiceUrl && (
                              <a
                                href={p.invoiceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-primary hover:underline"
                              >
                                Stripe
                              </a>
                            )}
                            {(() => {
                              if (inv) {
                                return (
                                  <button
                                    type="button"
                                    className="text-primary hover:underline"
                                    onClick={() => onDownload(inv.id)}
                                  >
                                    {inv.fullNumber}
                                    {inv.missing.length > 0 && (
                                      <span
                                        className="ml-1 text-amber-600 dark:text-amber-400"
                                        title={`Falta: ${inv.missing.join(', ')}`}
                                      >
                                        (incompleta)
                                      </span>
                                    )}
                                  </button>
                                );
                              }
                              // También un cobro devuelto antes de facturarse: la
                              // factura del cobro sale con el abono de lo devuelto.
                              if (
                                p.amount > 0 &&
                                (p.status === 'paid' ||
                                  p.status === 'refunded' ||
                                  p.status === 'partially_refunded')
                              ) {
                                return (
                                  <button
                                    type="button"
                                    className="text-muted-foreground hover:underline"
                                    disabled={issueInvoice.isPending}
                                    title={
                                      p.status === 'paid'
                                        ? undefined
                                        : 'Se emite la factura del cobro y el abono de lo devuelto'
                                    }
                                    onClick={() => onIssue(p.id)}
                                  >
                                    {p.status === 'paid' ? 'Emitir' : 'Emitir con su abono'}
                                  </button>
                                );
                              }
                              return !p.invoiceUrl ? '—' : null;
                            })()}
                          </td>
                        </tr>
                        {lines.length > 1 && (
                          <tr className="bg-muted/20 text-xs text-muted-foreground">
                            <td className="px-2 pb-2" colSpan={7}>
                              <span className="mr-2 font-medium">Desglose:</span>
                              {lines.map((l, idx) => (
                                <span key={l.id} className="whitespace-nowrap">
                                  {idx > 0 && ' · '}
                                  {l.description}
                                  {l.quantity > 1 && ` ×${l.quantity}`} (
                                  {fmtMoney(l.total, inv?.currency ?? p.currency)})
                                </span>
                              ))}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </CardContent>

      <AddManualPaymentDialog
        tenantId={tenantId}
        open={manualOpen}
        onClose={() => setManualOpen(false)}
      />
    </Card>
  );
}

export function AddManualPaymentDialog({
  tenantId,
  open,
  onClose,
  defaultAmount,
  periodAmount,
}: {
  tenantId: string;
  open: boolean;
  onClose: () => void;
  /** Importe propuesto (p. ej. lo que debe, desde Cobros pendientes). */
  defaultAmount?: number;
  /** Lo que cuesta una cuota con lo que va en el cargo (para proponer la duración). */
  periodAmount?: number;
}) {
  const add = useAddManualSaasPayment(tenantId);
  const qc = useQueryClient();
  // Solo con el diálogo abierto (la tarjeta también sale en la ficha de un
  // tenant anonimizado, que ya no tiene estado de cuenta).
  const account = useAdminTenantAccount(tenantId, open);
  const { planPriceMonthly, effectiveMonthly, planCurrency, periodEnd, hasStripe } =
    useAddManualPaymentDeps(tenantId);
  const overdue = account.data?.overdue ?? null;
  // Cliente de Stripe con la cuota impagada que paga por otra vía: se puede
  // pasar a pago a mano y dar por saldada la cuota (si no, el pago se apunta y
  // la deuda sigue, y Stripe sigue reintentando).
  const stripeOwed = hasStripe && account.data?.billingMode === 'stripe' && !!overdue;
  // Meses de cada cuota (12 en la anual): la duración se propone en meses.
  const periodMonths = overdue?.periodMonths ?? (account.data?.cycle === 'yearly' ? 12 : 1);
  const currentCycle = account.data?.cycle ?? 'monthly';

  const [provider, setProvider] = useState<SaasPaymentProviderValue>('bank_transfer');
  const [amount, setAmount] = useState('');
  const [discount, setDiscount] = useState('');
  const [durationMonths, setDurationMonths] = useState(1);
  const [durationTouched, setDurationTouched] = useState(false);
  // Si el tenant paga el plan por Stripe y está al día, por defecto NO se
  // extiende el periodo (el pago manual será típicamente un extra aparte).
  const [extendsPeriod, setExtendsPeriod] = useState(!hasStripe);
  const [extendsTouched, setExtendsTouched] = useState(false);
  const [switchToManual, setSwitchToManual] = useState(false);
  const [switchTouched, setSwitchTouched] = useState(false);
  const [cycle, setCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [cycleTouched, setCycleTouched] = useState(false);
  const [paidAt, setPaidAt] = useState('');
  const [description, setDescription] = useState('');
  const [couponCode, setCouponCode] = useState('');
  const [couponTouched, setCouponTouched] = useState(false);
  // Con cuotas vencidas, por defecto se marcan las que paga; «Otro pago» abre
  // el registro libre (por adelantado, otro importe…).
  const [freeMode, setFreeMode] = useState(false);
  const byInstallments = !freeMode && !!account.data && hasInstallments(account.data);

  const amountNum = Number(amount) || 0;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' });
  // Lo que se escribe es lo cobrado de verdad, con el IVA: la factura saca de
  // ahí la base y la cuota. Con precios «+IVA» es fácil escribir el precio de
  // lista sin IVA; se dice cuánto IVA lleva lo escrito.
  const taxRate = account.data?.taxRate ?? 21;
  const pricesIncludeVat = account.data?.pricesIncludeVat ?? true;
  const vatHint = useMemo(() => {
    const plusVat = pricesIncludeVat
      ? null
      : `Los precios del catálogo son sin IVA: escribe lo cobrado con el ${taxRate} % de IVA.`;
    if (amountNum <= 0) return plusVat;
    const base = Math.round((amountNum / (1 + taxRate / 100)) * 100) / 100;
    const vat = Math.round((amountNum - base) * 100) / 100;
    const split = `Base ${fmtMoney(base, planCurrency)} + IVA ${fmtMoney(vat, planCurrency)}.`;
    return plusVat ? `${plusVat} ${split}` : split;
  }, [amountNum, taxRate, pricesIncludeVat, planCurrency]);

  useEffect(() => {
    if (!switchTouched) setSwitchToManual(stripeOwed);
  }, [stripeOwed, switchTouched]);

  useEffect(() => {
    if (!extendsTouched) setExtendsPeriod(!hasStripe || switchToManual);
  }, [hasStripe, extendsTouched, switchToManual]);

  useEffect(() => {
    if (!cycleTouched) setCycle(currentCycle);
  }, [currentCycle, cycleTouched]);

  // Con un cupón vigente se propone su código y el precio de lista de lo que
  // debe (el servidor descuenta lo que le toque); si no, lo que debe.
  useEffect(() => {
    if (!open) return;
    if (overdue?.coupon && !couponTouched) {
      setCouponCode(overdue.coupon.code);
      setAmount(String(Math.round(overdue.periodGross * overdue.periods * 100) / 100));
      return;
    }
    if (defaultAmount && defaultAmount > 0) setAmount(String(defaultAmount));
  }, [open, defaultAmount, overdue, couponTouched]);

  // Lo que cuesta una cuota (sin cupón si se ha puesto el cupón: el importe es
  // entonces el precio de lista).
  const cuota = couponCode.trim()
    ? (overdue?.periodGross ?? account.data?.nextCharge?.total ?? null)
    : (periodAmount ??
      overdue?.periodAmount ??
      account.data?.nextCharge?.total ??
      planPriceMonthly ??
      effectiveMonthly);
  // Propone la duración en MESES: cuotas que paga × meses de cada cuota.
  const suggested = useMemo(() => {
    if (!cuota || amountNum <= 0) return null;
    return Math.max(1, Math.round(amountNum / cuota)) * periodMonths;
  }, [cuota, amountNum, periodMonths]);

  useEffect(() => {
    if (!durationTouched && suggested) setDurationMonths(Math.min(36, suggested));
  }, [suggested, durationTouched]);

  // Un pago que no llega a lo que cubre se da igualmente por los meses
  // indicados: se avisa antes de registrarlo.
  const expected = cuota ? Math.round((durationMonths / periodMonths) * cuota * 100) / 100 : null;
  const short =
    extendsPeriod && expected != null && amountNum + (Number(discount) || 0) < expected - 0.01;

  function reset() {
    setProvider('bank_transfer');
    setAmount('');
    setDiscount('');
    setDurationMonths(1);
    setDurationTouched(false);
    setExtendsTouched(false);
    setSwitchTouched(false);
    setCycleTouched(false);
    setPaidAt('');
    setDescription('');
    setCouponCode('');
    setCouponTouched(false);
    setFreeMode(false);
  }

  function close() {
    reset();
    onClose();
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (amountNum <= 0) {
      toast.error('Indica el importe cobrado.');
      return;
    }
    if (durationMonths < 1) {
      toast.error('La duración debe ser de al menos 1 mes.');
      return;
    }
    if (paidAt && paidAt > today) {
      toast.error('La fecha del pago no puede ser posterior a hoy.');
      return;
    }
    const discountNum = Number(discount) || 0;
    try {
      const payment = await add.mutateAsync({
        provider,
        amount: amountNum,
        ...(discountNum > 0 ? { discount: discountNum } : {}),
        currency: planCurrency,
        durationMonths,
        extendsPeriod,
        ...(paidAt ? { paidAt: new Date(`${paidAt}T12:00:00`).toISOString() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(couponCode.trim() ? { couponCode: couponCode.trim().toUpperCase() } : {}),
        ...(extendsPeriod && cycle !== currentCycle ? { billingCycle: cycle } : {}),
        ...(extendsPeriod && switchToManual ? { switchToManual: true } : {}),
      });
      if (payment.deduplicated) {
        toast.info('Ese pago ya se había registrado hace un momento: no se ha duplicado.');
      } else if (!extendsPeriod) {
        toast.success('Cobro registrado (sin extender el periodo).');
      } else {
        // Un moroso de varias cuotas puede seguir debiendo tras pagar una.
        const after = await qc
          .fetchQuery({
            queryKey: ['admin', 'tenants', tenantId, 'account'],
            queryFn: () =>
              adminApiFetch<AdminTenantAccountDto>(`/admin/tenants/${tenantId}/account`),
            staleTime: 0,
          })
          .catch(() => null);
        const owed = after?.overdue?.periods ?? 0;
        if (owed > 0) {
          toast.warning(`Pago registrado; aún debe ${owed} ${owed === 1 ? 'cuota' : 'cuotas'}.`);
        } else {
          toast.success('Pago registrado y periodo extendido.');
        }
      }
      close();
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('No se pudo registrar el pago.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{byInstallments ? 'Registrar pago' : 'Añadir pago manual'}</DialogTitle>
          <DialogDescription>
            {byInstallments
              ? 'Marca las cuotas que paga (de la más antigua a la más reciente). Se dan por pagadas exactamente esas: la suscripción y cada extra.'
              : 'Registra un pago de la suscripción (efectivo, transferencia, PayPal…). Extiende el periodo igual que un cobro de Stripe.'}
          </DialogDescription>
        </DialogHeader>
        {byInstallments && account.data ? (
          <InstallmentPaymentForm
            tenantId={tenantId}
            account={account.data}
            onDone={close}
            onCancel={close}
            onFreeMode={() => setFreeMode(true)}
          />
        ) : (
          <form onSubmit={onSubmit} className="space-y-4">
            {stripeOwed ? (
              <label className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={switchToManual}
                  onChange={(e) => {
                    setSwitchTouched(true);
                    setSwitchToManual(e.target.checked);
                  }}
                />
                <span>
                  Pasar a pago a mano y dar por pagada la cuota que debe
                  <span className="block text-xs">
                    Cancela su suscripción de Stripe (deja de reintentar la tarjeta) y el pago salda
                    la cuota desde el {fmtDate(overdue?.since ?? null)}. Sin marcar, el pago se
                    apunta pero la deuda de Stripe sigue.
                  </span>
                </span>
              </label>
            ) : hasStripe ? (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                Este tenant también se cobra por Stripe. Este pago se{' '}
                <strong>sumará por encima</strong> de la renovación de Stripe (no la pisa): el
                tiempo manual es un crédito permanente.
              </p>
            ) : null}
            {overdue?.sepaInProgress ? (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                Hay un adeudo SEPA de esta cuota en el banco: si además registras este pago, al
                confirmar la remesa se extenderá otro periodo.
              </p>
            ) : null}
            {overdue?.collecting === 'redsys_charging' ||
            overdue?.collecting === 'redsys_unanswered' ? (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                Hay un cobro con su tarjeta guardada sin respuesta del banco.
              </p>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Origen</Label>
                <Select
                  value={provider}
                  onValueChange={(v) => setProvider(v as SaasPaymentProviderValue)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PROVIDER_OPTIONS.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">
                  {couponCode.trim() ? 'Precio de lista, con IVA' : 'Importe cobrado, con IVA'} (
                  {planCurrency})
                </Label>
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="29.00"
                />
                {vatHint ? <p className="text-xs text-muted-foreground">{vatHint}</p> : null}
              </div>
              <div className={`space-y-1.5 ${couponCode.trim() ? 'hidden' : ''}`}>
                <Label className="text-xs text-muted-foreground">Descuento (opcional)</Label>
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  value={discount}
                  onChange={(e) => setDiscount(e.target.value)}
                  placeholder="0.00"
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Duración (meses)</Label>
                <Input
                  type="number"
                  min={1}
                  max={36}
                  value={durationMonths}
                  disabled={!extendsPeriod}
                  onChange={(e) => {
                    setDurationTouched(true);
                    setDurationMonths(Math.max(1, Math.floor(Number(e.target.value) || 1)));
                  }}
                />
                {suggested && !durationTouched && extendsPeriod ? (
                  <p className="text-xs text-muted-foreground">
                    Sugerido por importe: {suggested}
                    {periodMonths > 1 ? ` (${suggested / periodMonths} cuota anual)` : ''}.
                  </p>
                ) : null}
              </div>
              {extendsPeriod ? (
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">Ciclo de la cuota</Label>
                  <Select
                    value={cycle}
                    onValueChange={(v) => {
                      setCycleTouched(true);
                      setCycle(v as 'monthly' | 'yearly');
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="monthly">Mensual</SelectItem>
                      <SelectItem value="yearly">Anual</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Fecha del pago</Label>
                <Input
                  type="date"
                  max={today}
                  value={paidAt}
                  onChange={(e) => setPaidAt(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Nota (opcional)</Label>
                <Textarea
                  rows={1}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Nº de recibo, referencia…"
                />
              </div>
              <div className="col-span-2 space-y-1.5">
                <Label className="text-xs text-muted-foreground">Código de cupón (opcional)</Label>
                <Input
                  value={couponCode}
                  onChange={(e) => {
                    setCouponTouched(true);
                    setCouponCode(e.target.value.toUpperCase());
                  }}
                  placeholder="BLACKFRIDAY"
                />
                <p className="text-xs text-muted-foreground">
                  Con cupón, pon el precio de lista: se registra y factura el precio menos el
                  descuento del cupón.
                  {overdue?.coupon && !couponTouched
                    ? ` Tiene el cupón ${overdue.coupon.code} vigente.`
                    : ''}
                </p>
              </div>
            </div>
            {!switchToManual ? (
              <label className="flex items-start gap-2 rounded-md border p-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={!extendsPeriod}
                  onChange={(e) => {
                    setExtendsTouched(true);
                    setExtendsPeriod(!e.target.checked);
                  }}
                />
                <span>
                  Solo cobro (no extender el periodo)
                  <span className="block text-xs text-muted-foreground">
                    Para un extra/add-on cobrado aparte cuando el tenant ya paga el plan por Stripe.
                  </span>
                </span>
              </label>
            ) : null}
            {short ? (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                El importe no llega a {fmtMoney(expected!, planCurrency)}, lo que cuestan{' '}
                {durationMonths} {durationMonths === 1 ? 'mes' : 'meses'}: se darán igualmente por
                pagados. Si es un pago parcial, ajusta la duración.
              </p>
            ) : null}
            <p className="rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
              {extendsPeriod && stripeOwed && switchToManual ? (
                <>
                  Al pasar a pago a mano el periodo vuelve al{' '}
                  <span className="font-medium">{fmtDate(overdue?.since ?? null)}</span> y este pago
                  cubre {durationMonths} {durationMonths === 1 ? 'mes' : 'meses'} desde ese día.
                </>
              ) : (
                <>
                  Periodo actual hasta <span className="font-medium">{fmtDate(periodEnd)}</span>
                  {extendsPeriod
                    ? ` · tras el pago se extiende ${durationMonths} ${durationMonths === 1 ? 'mes' : 'meses'}.`
                    : ' · el pago NO modifica el periodo (solo registra el ingreso + factura).'}
                </>
              )}
            </p>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={close}>
                Cancelar
              </Button>
              <Button type="submit" disabled={add.isPending}>
                {add.isPending ? 'Guardando…' : 'Registrar pago'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
