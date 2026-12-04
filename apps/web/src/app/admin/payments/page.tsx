'use client';

import { useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { ApplicationFeeReport } from '@/components/admin/application-fee-report';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  useAdminPaymentSettings,
  useAdminTenants,
  useSetTenantApplicationFee,
  useTenantApplicationFees,
  useUpdateAdminPaymentSettings,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatNumber, formatPct, parseAmount, plural } from '@/lib/format';

/** «2,5 %», sin ceros de más («2 %», «1,25 %»). */
function feeLabel(pct: number): string {
  return formatPct(pct, Number.isInteger(pct) ? 0 : Number.isInteger(pct * 10) ? 1 : 2);
}

/**
 * Lee el porcentaje escrito («2,5», «2.5 %»). Devuelve el número o el motivo
 * por el que no vale: vacío no es 0 (dejaría de cobrarse la comisión sin querer).
 */
function readFee(text: string): { value: number } | { error: string } {
  if (!text.trim()) return { error: 'Escribe la comisión (0 si no quieres cobrar ninguna).' };
  const value = parseAmount(text);
  if (value === null) return { error: 'La comisión tiene que ser un número.' };
  if (value < 0 || value > 10) return { error: 'La comisión debe estar entre 0 y 10 %.' };
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
    return { error: 'La comisión admite como mucho dos decimales.' };
  }
  return { value };
}

/** Comisión de la plataforma sobre los cobros con tarjeta de los tenants (Stripe Connect). */
export default function AdminPaymentsPage() {
  const settings = useAdminPaymentSettings();
  const update = useUpdateAdminPaymentSettings();
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const [fee, setFee] = useState('');
  const s = settings.data;
  const loadedFee = s?.applicationFeePct;
  useEffect(() => {
    if (loadedFee !== undefined) setFee(formatNumber(loadedFee, 2).replace(/,?0+$/, ''));
  }, [loadedFee]);

  async function save() {
    if (!s) return;
    const read = readFee(fee);
    if ('error' in read) {
      toast.error(read.error);
      return;
    }
    if (read.value === s.applicationFeePct) {
      toast.info('La comisión no ha cambiado.');
      return;
    }
    const ok = await confirm({
      title: `¿Cambiar la comisión general a ${feeLabel(read.value)}?`,
      description:
        s.generalFeeTenants === 0
          ? 'Ahora mismo ningún tenant cobra con su Stripe usando la comisión general. Se aplicará a los que lo activen.'
          : `Se aplicará a los cobros nuevos de ${plural(
              s.generalFeeTenants,
              'tenant que cobra',
              'tenants que cobran',
            )} con su Stripe sin comisión propia (ahora pagan ${feeLabel(
              s.applicationFeePct,
            )}). Los cobros ya hechos no cambian.`,
      confirmLabel: 'Cambiar la comisión',
    });
    if (!ok) return;
    try {
      await update.mutateAsync({ applicationFeePct: read.value });
      toast.success('Comisión guardada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar');
    }
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Comisión por cobros con tarjeta</h1>
        <p className="text-sm text-muted-foreground">
          Los tenants pueden conectar su propia cuenta de Stripe para cobrar con tarjeta a sus
          inquilinos. El dinero va a su cuenta; la plataforma se queda una comisión por cobro. Esta
          cuenta de Stripe es distinta de la que cobra las suscripciones.
        </p>
      </div>
      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle className="text-base">Comisión por cobro</CardTitle>
          <CardDescription>
            Porcentaje de cada cobro con tarjeta que se queda la plataforma, además de la tarifa de
            Stripe. Aplica a los cobros nuevos.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {settings.isError ? (
            <AdminError onRetry={() => void settings.refetch()} />
          ) : (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label htmlFor="fee">Comisión (%)</Label>
                  <Input
                    id="fee"
                    inputMode="decimal"
                    className="w-32"
                    value={fee}
                    disabled={!canEdit}
                    onChange={(e) => setFee(e.target.value)}
                  />
                </div>
                <Button
                  onClick={() => void save()}
                  disabled={!canEdit || update.isPending || !s}
                  title={canEdit ? undefined : 'Solo el rol superadmin puede cambiarla'}
                >
                  Guardar
                </Button>
              </div>
              {s && (
                <p className="text-sm text-muted-foreground">
                  {s.connectedTenants === 0
                    ? 'Ningún tenant cobra la tarjeta con su Stripe ahora mismo.'
                    : `${plural(s.connectedTenants, 'tenant cobra', 'tenants cobran')} la tarjeta con su Stripe; ${plural(
                        s.generalFeeTenants,
                        'paga',
                        'pagan',
                      )} la comisión general.`}
                </p>
              )}
              <div className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
                <p className="font-medium text-foreground">Qué cobros llevan comisión</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  <li>
                    Solo los cobros con tarjeta hechos con la cuenta de Stripe del tenant, cuando la
                    ha elegido para la tarjeta en Configuración → Cobros.
                  </li>
                  <li>
                    No llevan comisión los cobros por Redsys (tarjeta o Bizum), GoCardless,
                    domiciliación SEPA, transferencia o en el local, ni las fianzas.
                  </li>
                  <li>
                    Si el cobro se devuelve desde la app, la comisión se devuelve en la misma
                    proporción; en un contracargo la plataforma la conserva.
                  </li>
                </ul>
              </div>
            </>
          )}
        </CardContent>
      </Card>
      <TenantFeesCard generalPct={s?.applicationFeePct ?? null} />
      <ApplicationFeeReport />
    </div>
  );
}

/** Comisión propia de algunos tenants (sustituye a la general). */
function TenantFeesCard({ generalPct }: { generalPct: number | null }) {
  const list = useTenantApplicationFees();
  const setFee = useSetTenantApplicationFee();
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [tenant, setTenant] = useState<{ id: string; name: string } | null>(null);
  const [pct, setPct] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);
  const found = useAdminTenants(debounced.length >= 2 ? { search: debounced } : {});
  const options = debounced.length >= 2 ? (found.data?.pages[0]?.items ?? []).slice(0, 6) : [];

  async function save(tenantId: string, value: number | null) {
    try {
      await setFee.mutateAsync({ tenantId, pct: value });
      // Cambia a cuántos tenants afecta la comisión general.
      void qc.invalidateQueries({ queryKey: ['admin', 'payment-settings'], exact: true });
      toast.success(value == null ? 'Vuelve a la comisión general.' : 'Comisión guardada.');
      setTenant(null);
      setPct('');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar');
    }
  }

  async function remove(t: { tenantId: string; tenantName: string; applicationFeePct: number }) {
    const ok = await confirm({
      title: `¿Quitar la comisión propia de ${t.tenantName}?`,
      description: `Pasará de ${feeLabel(t.applicationFeePct)} a la comisión general${
        generalPct != null ? ` (${feeLabel(generalPct)})` : ''
      } en sus cobros nuevos.`,
      confirmLabel: 'Quitar',
      destructive: true,
    });
    if (ok) void save(t.tenantId, null);
  }

  function add() {
    if (!tenant) return;
    const read = readFee(pct);
    if ('error' in read) {
      toast.error(read.error);
      return;
    }
    void save(tenant.id, read.value);
  }

  return (
    <Card className="max-w-xl">
      <CardHeader>
        <CardTitle className="text-base">Comisión de un tenant concreto</CardTitle>
        <CardDescription>
          Sustituye a la general{generalPct != null ? ` (${feeLabel(generalPct)})` : ''} para ese
          tenant (por ejemplo, un acuerdo negociado). Aplica a los cobros nuevos.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {list.isError && <AdminError onRetry={() => void list.refetch()} />}
        {(list.data ?? []).length > 0 && (
          <ul className="divide-y rounded-md border text-sm">
            {list.data!.map((t) => (
              <li key={t.tenantId} className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <Link href={`/admin/tenants/${t.tenantId}`} className="hover:underline">
                    {t.tenantName}
                  </Link>
                  {!t.chargesWithStripe && (
                    <Badge
                      variant="outline"
                      className="text-xs font-normal text-amber-700 dark:text-amber-300"
                      title="No se aplica hasta que cobre la tarjeta con su Stripe"
                    >
                      No cobra con su Stripe
                    </Badge>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="tabular-nums">{feeLabel(t.applicationFeePct)}</span>
                  {canEdit && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Quitar la comisión propia de ${t.tenantName}`}
                      title="Volver a la general"
                      disabled={setFee.isPending}
                      onClick={() => void remove(t)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        {canEdit &&
          (tenant ? (
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex-1 space-y-1">
                <Label>Tenant</Label>
                <div className="flex h-9 items-center justify-between rounded-md border px-3 text-sm">
                  {tenant.name}
                  <button
                    type="button"
                    className="text-xs text-muted-foreground hover:underline"
                    onClick={() => setTenant(null)}
                  >
                    Cambiar
                  </button>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="tenant-fee">Comisión (%)</Label>
                <Input
                  id="tenant-fee"
                  inputMode="decimal"
                  className="w-24"
                  value={pct}
                  onChange={(e) => setPct(e.target.value)}
                />
              </div>
              <Button onClick={add} disabled={setFee.isPending || pct.trim() === ''}>
                Guardar
              </Button>
            </div>
          ) : (
            <div className="space-y-1">
              <Label htmlFor="tenant-fee-search">Añadir un tenant</Label>
              <Input
                id="tenant-fee-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Busca el tenant…"
              />
              {options.length > 0 && (
                <ul className="divide-y rounded-md border text-sm">
                  {options.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        className="w-full px-3 py-2 text-left hover:bg-accent"
                        onClick={() => {
                          setTenant({ id: t.id, name: t.name });
                          setSearch('');
                        }}
                      >
                        {t.name} <span className="text-xs text-muted-foreground">{t.slug}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
      </CardContent>
    </Card>
  );
}
