'use client';

import {
  PRICE_CHANGE_MIN_DAYS,
  PRICE_CHANGE_NOTICE_LABELS,
  PRICE_CHANGE_SKIP_LABELS,
  type PriceChangeDto,
  type PriceChangeKind,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { DateSelect } from '@/components/month-year-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  useCancelPriceChange,
  usePriceChangeDetail,
  usePriceChangePreview,
  usePriceChanges,
  useRetryPriceChangeStripe,
  useSchedulePriceChange,
} from '@/lib/admin/price-changes';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';

const STATUS: Record<PriceChangeDto['status'], { label: string; tone: string }> = {
  scheduled: { label: 'Programado', tone: 'text-amber-700 dark:text-amber-300' },
  applied: { label: 'Aplicado', tone: 'text-emerald-700 dark:text-emerald-400' },
  cancelled: { label: 'Anulado', tone: 'text-muted-foreground' },
};

const MODE: Record<string, string> = {
  manual: 'A mano',
  stripe: 'Stripe',
  sepa: 'Domiciliación',
  redsys: 'Tarjeta (Redsys)',
};

/**
 * Llevar el precio de hoy del catálogo a quienes ya tienen el plan o el extra,
 * con fecha (≥ 30 días) y aviso (mejora 5 de «Catálogo y precios»). Enseña el
 * impacto (cuentas, MRR antes y después, quién paga por Stripe), deja dejar
 * fuera cuentas (p. ej. con un precio pactado) y lista los cambios programados
 * y los ya aplicados, con anular y reintentar en Stripe.
 */
export function PriceChangesDialog({
  kind,
  item,
  canWrite,
  onClose,
}: {
  kind: PriceChangeKind;
  item: { id: string; name: string } | null;
  canWrite: boolean;
  onClose: () => void;
}) {
  const confirm = useConfirm();
  const list = usePriceChanges(kind, item?.id ?? null);
  const preview = usePriceChangePreview(kind, item?.id ?? null);
  const schedule = useSchedulePriceChange();
  const cancel = useCancelPriceChange();
  const retry = useRetryPriceChangeStripe();
  const [date, setDate] = useState<string | undefined>(undefined);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const detail = usePriceChangeDetail(openId);
  const p = preview.data;

  useEffect(() => {
    setExcluded(new Set());
    setOpenId(null);
    setDate(undefined);
  }, [item?.id]);
  useEffect(() => {
    if (p && !date) setDate(p.earliestDate);
  }, [p, date]);

  const chosen = (p?.targets ?? []).filter((t) => !excluded.has(t.tenantId));
  const mrrBefore = chosen.filter((t) => !t.exempt).reduce((s, t) => s + t.monthlyNetBefore, 0);
  const mrrAfter = chosen.filter((t) => !t.exempt).reduce((s, t) => s + t.monthlyNetAfter, 0);
  const tooSoon = !!(p && date && date < p.earliestDate);
  /** Empezar a aplicar los tramos de la domiciliación SEPA a las cuentas actuales. */
  const sepa = kind === 'sepa_tiers';

  async function onSchedule() {
    if (!item || !p || !date) return;
    const ok = await confirm({
      title: sepa
        ? '¿Aplicar los tramos de domiciliación a las cuentas actuales?'
        : `¿Programar el precio nuevo de «${item.name}»?`,
      description: sepa
        ? `Se avisará ya a ${chosen.length} ${chosen.length === 1 ? 'cuenta' : 'cuentas'} por correo y en su panel, con su derecho a darse de baja antes del ${formatDate(date)}. Desde ese día pagan el tramo que les toque según sus clientes domiciliados (se cuenta antes de cada cobro${p.stripeCount ? ', también en Stripe' : ''}).`
        : `Se avisará ya a ${chosen.length} ${chosen.length === 1 ? 'cuenta' : 'cuentas'} por correo y en su panel, con su derecho a darse de baja antes del ${formatDate(date)}. Ese día se les aplicará ${formatEur(p.newPriceMonthly)} al mes${p.newPriceYearly ? ` (${formatEur(p.newPriceYearly)} al año)` : ''}${p.stripeCount ? ', también en Stripe' : ''}.`,
      confirmLabel: 'Programar y avisar',
    });
    if (!ok) return;
    try {
      await schedule.mutateAsync({
        kind,
        itemId: item.id,
        effectiveDate: date,
        excludedTenantIds: [...excluded],
      });
      toast.success('Cambio programado. Los avisos salen ahora.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido programar.');
    }
  }

  async function onCancel(c: PriceChangeDto) {
    const ok = await confirm({
      title: '¿Anular el cambio de precio?',
      description:
        c.notices.sent > 0
          ? `A las ${c.notices.sent} cuentas ya avisadas se les dirá que se anula.`
          : 'Aún no se ha avisado a nadie.',
      confirmLabel: 'Anular',
      destructive: true,
    });
    if (!ok) return;
    try {
      await cancel.mutateAsync(c.id);
      toast.success('Cambio anulado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido anular.');
    }
  }

  async function onRetry(c: PriceChangeDto) {
    try {
      const res = await retry.mutateAsync(c.id);
      toast.success(
        res.result.stripeFailed === 0
          ? 'Ya está aplicado también en Stripe.'
          : `Siguen ${res.result.stripeFailed} con fallo en Stripe.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido reintentar.');
    }
  }

  const scheduled = p?.scheduled ?? null;
  return (
    <Dialog open={!!item} onOpenChange={(o) => (!o ? onClose() : undefined)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {sepa
              ? 'Tramos de domiciliación a las cuentas actuales'
              : `Precio a los actuales · ${item?.name ?? ''}`}
          </DialogTitle>
          <DialogDescription>
            {sepa
              ? `Las cuentas que ya tenían la domiciliación SEPA (el extra o un plan que la incluye) conservan su precio sin tramos. Aquí les empiezas a aplicar los tramos de hoy, con fecha (al menos ${PRICE_CHANGE_MIN_DAYS} días después) y aviso. Exentas y negocio propio, nunca.`
              : `El precio va congelado en cada ${kind === 'plan' ? 'suscripción' : 'extra contratado'}: el del catálogo solo vale para las altas. Aquí lo llevas también a quien ya lo tiene, con fecha (al menos ${PRICE_CHANGE_MIN_DAYS} días después) y aviso.`}
          </DialogDescription>
        </DialogHeader>

        {preview.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : preview.isError ? (
          <AdminError onRetry={() => void preview.refetch()} />
        ) : p && !scheduled ? (
          p.targets.length === 0 ? (
            <p className="rounded-md border bg-muted/40 p-3 text-sm">
              {sepa
                ? 'Todas las cuentas con domiciliación SEPA tienen ya los tramos del catálogo.'
                : `Todas las cuentas (${p.alreadyAtPrice}) pagan ya el precio del catálogo (${formatEur(p.newPriceMonthly)} al mes). Cambia antes el precio del catálogo.`}
            </p>
          ) : (
            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {sepa ? (
                  <Figure
                    label="Pagarían un suplemento"
                    value={String(chosen.filter((t) => t.newMonthly > 0).length)}
                    hint="con sus clientes de hoy"
                  />
                ) : (
                  <Figure
                    label="Precio nuevo"
                    value={`${formatEur(p.newPriceMonthly)}/mes`}
                    hint={p.newPriceYearly ? `${formatEur(p.newPriceYearly)}/año` : undefined}
                  />
                )}
                <Figure
                  label="Cuentas"
                  value={String(chosen.length)}
                  hint={`${p.alreadyAtPrice} ya lo pagan`}
                />
                <Figure
                  label="Pagan por Stripe"
                  value={String(chosen.filter((t) => t.viaStripe).length)}
                  hint="se cambia allí también"
                />
                <Figure
                  label="MRR después (sin IVA ni cupones)"
                  value={formatEur(mrrAfter)}
                  hint={`antes ${formatEur(mrrBefore)}`}
                />
              </div>
              <div className="max-h-64 overflow-y-auto rounded-md border">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-muted text-left">
                    <tr>
                      <th className="p-2">Aplicar</th>
                      <th className="p-2">Cuenta</th>
                      <th className="p-2">{sepa ? 'Domiciliados · suplemento' : 'Paga hoy'}</th>
                      <th className="hidden p-2 sm:table-cell">Cobro</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.targets.map((t) => (
                      <tr key={`${t.tenantId}-${t.tenantAddonId ?? ''}`} className="border-t">
                        <td className="p-2">
                          <input
                            type="checkbox"
                            aria-label={`Aplicar a ${t.tenantName}`}
                            checked={!excluded.has(t.tenantId)}
                            onChange={(e) =>
                              setExcluded((s) => {
                                const n = new Set(s);
                                if (e.target.checked) n.delete(t.tenantId);
                                else n.add(t.tenantId);
                                return n;
                              })
                            }
                          />
                        </td>
                        <td className="p-2">
                          {t.tenantName}
                          {t.exempt && (
                            <Badge variant="outline" className="ml-1">
                              exenta
                            </Badge>
                          )}
                        </td>
                        <td className="p-2 tabular-nums">
                          {sepa
                            ? `${t.quantity} · ${formatEur(t.currentMonthly)} → ${formatEur(t.newMonthly)}/mes`
                            : null}
                          {sepa
                            ? null
                            : t.cycle === 'yearly' && t.currentYearly
                              ? `${formatEur(t.currentYearly)}/año`
                              : `${formatEur(t.currentMonthly)}/mes`}
                          {!sepa && t.quantity > 1 ? ` × ${t.quantity}` : ''}
                        </td>
                        <td className="hidden p-2 sm:table-cell">
                          {MODE[t.billingMode] ?? t.billingMode}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="space-y-1">
                <p className="font-medium">Entra en vigor el</p>
                <DateSelect value={date} onChange={setDate} future years={3} />
                {tooSoon ? (
                  <p className="text-xs text-red-600">
                    Como pronto el {formatDate(p.earliestDate)} ({PRICE_CHANGE_MIN_DAYS} días de
                    preaviso).
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Hasta esa fecha pagan lo de siempre; lo ya pagado no cambia. Cada cuenta recibe
                    hoy un correo y un aviso en su panel con el precio nuevo, la fecha y que puede
                    darse de baja antes sin penalización.
                  </p>
                )}
              </div>
              {canWrite ? (
                <Button
                  onClick={() => void onSchedule()}
                  disabled={!date || tooSoon || chosen.length === 0 || schedule.isPending}
                >
                  {schedule.isPending ? 'Programando…' : 'Programar y avisar'}
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">Solo el superadmin lo programa.</p>
              )}
            </div>
          )
        ) : null}

        {scheduled && (
          <p className="rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">
            Ya hay un cambio programado: solo puede haber uno a la vez. Anúlalo para programar otro.
          </p>
        )}
        <div className="space-y-2">
          <p className="text-sm font-medium">Cambios programados y anteriores</p>
          {list.isLoading ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : list.isError ? (
            <AdminError onRetry={() => void list.refetch()} />
          ) : (list.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">Ninguno.</p>
          ) : (
            <ul className="divide-y rounded-md border text-sm">
              {(list.data ?? []).map((c) => (
                <li key={c.id} className="space-y-1 p-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <span className={`font-medium ${STATUS[c.status].tone}`}>
                        {STATUS[c.status].label}
                      </span>{' '}
                      · {formatEur(c.newPriceMonthly)}/mes
                      {c.newPriceYearly ? ` · ${formatEur(c.newPriceYearly)}/año` : ''} · desde el{' '}
                      {formatDate(c.effectiveDate)}
                    </span>
                    <span className="flex gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setOpenId(openId === c.id ? null : c.id)}
                      >
                        {openId === c.id ? 'Ocultar' : 'Cuentas'}
                      </Button>
                      {canWrite && c.status === 'scheduled' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={cancel.isPending}
                          onClick={() => void onCancel(c)}
                        >
                          Anular
                        </Button>
                      )}
                      {canWrite && c.result.stripeFailed > 0 && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={retry.isPending}
                          onClick={() => void onRetry(c)}
                        >
                          Reintentar en Stripe
                        </Button>
                      )}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {c.targetsCount} {c.targetsCount === 1 ? 'cuenta' : 'cuentas'} · avisadas{' '}
                    {c.notices.sent}
                    {c.notices.pending ? ` · por avisar ${c.notices.pending}` : ''}
                    {c.notices.noRecipients + c.notices.failed
                      ? ` · sin aviso ${c.notices.noRecipients + c.notices.failed}`
                      : ''}
                    {c.status === 'applied'
                      ? ` · aplicadas ${c.result.applied}${c.result.skipped ? ` · saltadas ${c.result.skipped}` : ''}${c.result.stripeFailed ? ` · fallo en Stripe ${c.result.stripeFailed}` : ''}`
                      : ''}
                  </p>
                  {openId === c.id && (
                    <div className="rounded-md bg-muted/40 p-2 text-xs">
                      {detail.isLoading ? (
                        <Loader2 className="size-4 animate-spin text-muted-foreground" />
                      ) : (
                        <ul className="space-y-0.5">
                          {(detail.data?.targets ?? []).map((t) => (
                            <li key={t.id} className="flex flex-wrap justify-between gap-2">
                              <span>{t.tenantName}</span>
                              <span className="text-muted-foreground">
                                {PRICE_CHANGE_NOTICE_LABELS[t.noticeStatus] ?? t.noticeStatus}
                                {t.status === 'applied'
                                  ? ' · aplicado'
                                  : t.status === 'skipped'
                                    ? ` · ${PRICE_CHANGE_SKIP_LABELS[t.skipReason ?? ''] ?? 'saltada'}`
                                    : ''}
                                {t.stripeStatus === 'failed'
                                  ? ` · Stripe: ${t.stripeError ?? 'falló'}`
                                  : t.stripeStatus === 'updated'
                                    ? ' · Stripe al día'
                                    : ''}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-md border p-2">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className="font-semibold tabular-nums">{value}</p>
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}
