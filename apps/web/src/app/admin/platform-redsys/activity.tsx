'use client';

import {
  REDSYS_ORDER_STATUS_LABELS,
  REDSYS_ORDER_VIEW_STATUSES,
  type PlatformRedsysActivityDto,
  type PlatformRedsysAutoChargeTenantDto,
  type PlatformRedsysOrderDto,
  type RedsysOrderViewStatus,
} from '@storageos/shared';
import { AlertTriangle, CheckCircle2, CreditCard, Loader2, Search } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAdminPlatformRedsysActivity,
  useAdminPlatformRedsysOrders,
  useResolveRedsysCharge,
  type PlatformRedsysOrdersFilters,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatDateTime, formatEur } from '@/lib/format';

const BRANDS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  diners: 'Diners',
  jcb: 'JCB',
};

type Tone = 'red' | 'amber' | 'green' | 'neutral';

const TONE: Record<Tone, string> = {
  red: 'border-red-300 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300',
  amber:
    'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200',
  green:
    'border-green-300 bg-green-50 text-green-800 dark:border-green-900/60 dark:bg-green-950/50 dark:text-green-300',
  neutral: 'border-border bg-muted/40 text-muted-foreground',
};

function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${TONE[tone]}`}
    >
      {children}
    </span>
  );
}

const STATE_LABELS: Record<PlatformRedsysAutoChargeTenantDto['state'], string> = {
  scheduled: 'Al día',
  due: 'Vencida: se cobra en la próxima pasada',
  retrying: 'Rechazada: se reintenta',
  charging: 'Cobrando',
  unanswered: 'Sin respuesta del banco',
  unregistered: 'Cobrado sin registrar',
  exhausted: 'Tres rechazos: en impago',
  paused: 'Parado: TPV o pago por referencia apagados',
  promise: 'Promesa de pago: no se intenta',
  cancel_scheduled: 'Baja programada: no se cobra',
};

const STATE_TONE: Record<PlatformRedsysAutoChargeTenantDto['state'], Tone> = {
  scheduled: 'green',
  due: 'amber',
  retrying: 'amber',
  charging: 'amber',
  unanswered: 'red',
  unregistered: 'red',
  exhausted: 'red',
  paused: 'amber',
  promise: 'neutral',
  cancel_scheduled: 'neutral',
};

const STATUS_TONE: Record<RedsysOrderViewStatus, Tone> = {
  pending: 'neutral',
  charging: 'amber',
  unanswered: 'red',
  paid: 'green',
  unregistered: 'red',
  failed: 'red',
  replaced: 'neutral',
};

const NOTIFICATION_LABELS: Record<
  NonNullable<PlatformRedsysActivityDto['lastNotification']>['result'],
  { text: string; tone: Tone }
> = {
  approved: { text: 'pago aprobado', tone: 'green' },
  denied: { text: 'pago denegado', tone: 'amber' },
  bad_signature: { text: 'firma que no cuadra con la clave', tone: 'red' },
  unknown_order: { text: 'pedido desconocido', tone: 'amber' },
  mismatch: { text: 'importe o comercio que no cuadra', tone: 'red' },
  no_key: { text: 'sin una clave válida para comprobarlo', tone: 'red' },
};

function cardName(card: PlatformRedsysAutoChargeTenantDto['card']): string {
  const brand = card.brand ? (BRANDS[card.brand] ?? card.brand) : 'Tarjeta';
  return card.last4 ? `${brand} ···· ${card.last4}` : brand;
}

function cardExpiry(card: PlatformRedsysAutoChargeTenantDto['card']): string | null {
  if (!card.expMonth || !card.expYear) return null;
  return `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)}`;
}

function tenantLink(id: string, name: string) {
  return (
    <Link href={`/admin/tenants/${id}?tab=payments`} className="font-medium hover:underline">
      {name}
    </Link>
  );
}

/** Actividad del TPV: lo que cobra, lo que falla y lo que hay que mirar. */
export function RedsysActivity() {
  const activity = useAdminPlatformRedsysActivity();

  if (activity.isPending) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        Cargando la actividad del TPV…
      </div>
    );
  }
  if (activity.isError || !activity.data) {
    return (
      <AdminError
        message="No se pudo cargar la actividad del TPV."
        onRetry={() => void activity.refetch()}
      />
    );
  }
  const a = activity.data;
  const s = a.summary;
  const notification = a.lastNotification ? NOTIFICATION_LABELS[a.lastNotification.result] : null;

  return (
    <div className="space-y-6">
      <Card>
        <CardContent className="space-y-2 pt-6 text-sm">
          <p className="flex flex-wrap items-center gap-2">
            {a.autoChargeRunning ? (
              <Pill tone="green">Cobro automático activo</Pill>
            ) : (
              <Pill tone="amber">Cobro automático parado</Pill>
            )}
            <span className="text-muted-foreground">
              {a.autoChargeRunning
                ? `Próxima pasada: ${formatDateTime(a.nextRunAt)} (hora de España).`
                : 'Con el TPV o el pago por referencia apagados no se cobra a nadie solo.'}
            </span>
          </p>
          <p className="text-muted-foreground">
            Último aviso del banco:{' '}
            {a.lastNotification && notification ? (
              <>
                <span className="text-foreground">{formatDateTime(a.lastNotification.at)}</span> ·{' '}
                <Pill tone={notification.tone}>{notification.text}</Pill>
                {a.lastNotification.order ? (
                  <span className="font-mono text-xs"> · {a.lastNotification.order}</span>
                ) : null}
                {a.lastNotification.tenantId && a.lastNotification.tenantName ? (
                  <> · {tenantLink(a.lastNotification.tenantId, a.lastNotification.tenantName)}</>
                ) : null}
              </>
            ) : (
              'aún no ha llegado ninguno.'
            )}
          </p>
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={`Cobrado (${s.days} días)`} value={formatEur(s.paidAmount)}>
          {s.paidCount === 1 ? '1 pago' : `${s.paidCount} pagos`}
        </Kpi>
        <Kpi label={`Rechazados (${s.days} días)`} value={String(s.failedCount)} />
        <Kpi label="En cobro automático" value={String(s.autoChargeTenants)}>
          {s.upcomingCount > 0
            ? `${s.upcomingCount} en 7 días · ${formatEur(s.upcomingAmount)}`
            : 'Nada en los próximos 7 días'}
        </Kpi>
        <Kpi
          label="Por revisar"
          value={String(s.unansweredCount + s.unregisteredCount)}
          tone={s.unansweredCount + s.unregisteredCount > 0 ? 'red' : 'neutral'}
        >
          {`${s.unansweredCount} sin respuesta · ${s.unregisteredCount} sin registrar${
            s.chargingCount ? ` · ${s.chargingCount} cobrando` : ''
          }`}
        </Kpi>
      </div>

      {a.attention.length > 0 ? (
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-destructive" aria-hidden />
              Necesita atención
            </CardTitle>
            <CardDescription>
              Cobros esperando al banco, sin respuesta (más de 48 h) o cobrados cuyo pago no se ha
              podido registrar. Nunca se vuelven a cobrar solos.
            </CardDescription>
          </CardHeader>
          <CardContent className="divide-y">
            {a.attention.map((o) => (
              <AttentionRow key={o.order} order={o} />
            ))}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Tenants en cobro automático</CardTitle>
          <CardDescription>
            Se cobran solos con su tarjeta guardada el día que vence la cuota (hasta 3 intentos,
            cada 2 días). Avisamos al tenant al primer rechazo y 30 días antes de que caduque la
            tarjeta.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {a.autoChargeTenants.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Ningún tenant tiene la tarjeta guardada para el cobro automático.
            </p>
          ) : (
            <ul className="divide-y">
              {a.autoChargeTenants.map((t) => (
                <AutoChargeTenantRow key={t.tenantId} tenant={t} />
              ))}
            </ul>
          )}
          {s.autoChargeTenants > a.autoChargeTenants.length ? (
            <p className="mt-2 text-xs text-muted-foreground">
              Se enseñan {a.autoChargeTenants.length} de {s.autoChargeTenants}.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Rechazos de los últimos {s.days} días</CardTitle>
          <CardDescription>Por motivo, tal como respondió el banco.</CardDescription>
        </CardHeader>
        <CardContent>
          {a.rejections.length === 0 ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <CheckCircle2 className="size-4 text-green-600" aria-hidden />
              Ningún rechazo.
            </p>
          ) : (
            <ul className="divide-y text-sm">
              {a.rejections.map((r) => (
                <li key={r.outcome} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2">
                  <span className="min-w-0 flex-1">{r.outcome}</span>
                  <span className="font-medium tabular-nums">
                    {r.count === 1 ? '1 vez' : `${r.count} veces`}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    último el {formatDate(r.lastAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <RedsysOrdersCard />
    </div>
  );
}

function Kpi({
  label,
  value,
  tone = 'neutral',
  children,
}: {
  label: string;
  value: string;
  tone?: Tone;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-xl border bg-card p-3 shadow-card">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={`mt-1 text-lg font-semibold tabular-nums ${tone === 'red' ? 'text-destructive' : ''}`}
      >
        {value}
      </p>
      {children ? <p className="mt-0.5 text-xs text-muted-foreground">{children}</p> : null}
    </div>
  );
}

function AutoChargeTenantRow({ tenant: t }: { tenant: PlatformRedsysAutoChargeTenantDto }) {
  const exp = cardExpiry(t.card);
  return (
    <li className="flex flex-col gap-1 py-3 text-sm sm:flex-row sm:items-start sm:gap-4">
      <div className="min-w-0 sm:w-56">
        {tenantLink(t.tenantId, t.tenantName)}
        <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <CreditCard className="size-3.5" aria-hidden />
          {cardName(t.card)}
          {exp ? ` · caduca ${exp}` : ''}
          {t.card.expiry === 'soon' ? <Pill tone="amber">Caduca pronto</Pill> : null}
          {t.card.expiry === 'expired' ? <Pill tone="red">Caducada</Pill> : null}
        </p>
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="flex flex-wrap items-center gap-2">
          <Pill tone={STATE_TONE[t.state]}>{STATE_LABELS[t.state]}</Pill>
          {t.failedAttempts > 0 && t.state !== 'exhausted' ? (
            <span className="text-xs text-muted-foreground">
              {t.failedAttempts === 1 ? '1 rechazo' : `${t.failedAttempts} rechazos`} de esta cuota
            </span>
          ) : null}
        </p>
        <p className="text-muted-foreground">
          {t.nextChargeAt
            ? `${t.state === 'retrying' ? 'Reintento' : 'Próximo cobro'}: ${formatDate(t.nextChargeAt)}${
                t.amount !== null ? ` · ${formatEur(t.amount)}` : ''
              }`
            : t.amount !== null
              ? `Cuota: ${formatEur(t.amount)}`
              : 'Sin cuota que cobrar'}
        </p>
      </div>
      <div className="min-w-0 sm:w-72">
        {t.lastResult ? (
          <>
            <p className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted-foreground">Último cobro automático:</span>
              <Pill tone={STATUS_TONE[t.lastResult.status]}>
                {REDSYS_ORDER_STATUS_LABELS[t.lastResult.status]}
              </Pill>
            </p>
            <p className="text-xs text-muted-foreground">
              {formatDate(t.lastResult.at)} · {formatEur(t.lastResult.amount)}
              {t.lastResult.outcome ? ` · ${t.lastResult.outcome}` : ''}
            </p>
          </>
        ) : (
          <p className="text-xs text-muted-foreground">Aún sin cobros automáticos.</p>
        )}
      </div>
    </li>
  );
}

function AttentionRow({ order: o }: { order: PlatformRedsysOrderDto }) {
  const resolve = useResolveRedsysCharge();
  const canResolve = useIsSuperadmin();
  const ask = useConfirm();
  async function mark(charged: boolean) {
    const ok = await ask({
      title: charged ? 'El banco lo cobró' : 'El banco no lo cobró',
      description: charged
        ? `Se registra el pago de ${formatEur(o.amount)} (pedido ${o.order}): extiende el periodo y emite la factura.`
        : `El pedido ${o.order} queda como no cobrado y cuenta como un intento: la tarjeta se vuelve a intentar en el siguiente cobro automático.`,
      confirmLabel: charged ? 'Registrar el pago' : 'Marcar como no cobrado',
      destructive: !charged,
    });
    if (!ok) return;
    resolve.mutate(
      { order: o.order, charged },
      {
        onSuccess: () => toast.success(charged ? 'Pago registrado.' : 'Marcado como no cobrado.'),
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.body.message : 'No se pudo marcar'),
      },
    );
  }
  return (
    <div className="flex flex-col gap-2 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2">
          {tenantLink(o.tenantId, o.tenantName)}
          <Pill tone={STATUS_TONE[o.status]}>{REDSYS_ORDER_STATUS_LABELS[o.status]}</Pill>
        </p>
        <p className="text-xs text-muted-foreground">
          {formatEur(o.amount)} · pedido <span className="font-mono">{o.order}</span> ·{' '}
          {formatDateTime(o.createdAt)}
          {o.outcome ? ` · ${o.outcome}` : ''}
        </p>
      </div>
      {o.status === 'unanswered' && canResolve ? (
        <div className="flex shrink-0 gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={resolve.isPending}
            onClick={() => void mark(true)}
          >
            Se cobró
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={resolve.isPending}
            onClick={() => void mark(false)}
          >
            No se cobró
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const ALL = 'all';

/** Últimos pedidos del TPV con filtros. */
function RedsysOrdersCard() {
  const [status, setStatus] = useState<string>(ALL);
  const [kind, setKind] = useState<string>(ALL);
  const [payMethod, setPayMethod] = useState<string>(ALL);
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchText.trim()), 300);
    return () => window.clearTimeout(t);
  }, [searchText]);

  const filters: PlatformRedsysOrdersFilters = {
    status: status === ALL ? undefined : (status as RedsysOrderViewStatus),
    kind: kind === ALL ? undefined : (kind as 'redirect' | 'auto'),
    payMethod: payMethod === ALL ? undefined : (payMethod as 'card' | 'bizum'),
    search: search || undefined,
  };
  const orders = useAdminPlatformRedsysOrders(filters);
  const items = orders.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Pedidos</CardTitle>
        <CardDescription>
          Cada pago con tarjeta o Bizum y cada cobro automático, con lo que respondió el banco.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground"
              aria-hidden
            />
            <Input
              aria-label="Buscar por pedido o tenant"
              placeholder="Pedido o tenant"
              className="pl-8"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger aria-label="Estado">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Todos los estados</SelectItem>
              {REDSYS_ORDER_VIEW_STATUSES.map((st) => (
                <SelectItem key={st} value={st}>
                  {REDSYS_ORDER_STATUS_LABELS[st]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={kind} onValueChange={setKind}>
            <SelectTrigger aria-label="Tipo">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Todos los tipos</SelectItem>
              <SelectItem value="redirect">Pago en el TPV</SelectItem>
              <SelectItem value="auto">Cobro automático</SelectItem>
            </SelectContent>
          </Select>
          <Select value={payMethod} onValueChange={setPayMethod}>
            <SelectTrigger aria-label="Forma de pago">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Tarjeta y Bizum</SelectItem>
              <SelectItem value="card">Tarjeta</SelectItem>
              <SelectItem value="bizum">Bizum</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {orders.isPending ? (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Cargando pedidos…
          </div>
        ) : orders.isError ? (
          <AdminError
            message="No se pudieron cargar los pedidos."
            onRetry={() => void orders.refetch()}
          />
        ) : items.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground">Ningún pedido con estos filtros.</p>
        ) : (
          <ul className="divide-y">
            {items.map((o) => (
              <li
                key={o.order}
                className="flex flex-col gap-1 py-3 text-sm sm:flex-row sm:items-start sm:gap-4"
              >
                <div className="min-w-0 sm:w-56">
                  {tenantLink(o.tenantId, o.tenantName)}
                  <p className="font-mono text-xs text-muted-foreground">{o.order}</p>
                </div>
                <div className="min-w-0 sm:w-56">
                  <p>
                    <span className="font-medium tabular-nums">{formatEur(o.amount)}</span>
                    {o.months > 1 ? ` · ${o.months} meses` : ''}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {o.kind === 'auto' ? 'Cobro automático' : 'Pago en el TPV'}
                    {o.payMethod === 'bizum'
                      ? ' · Bizum'
                      : o.payMethod === 'card'
                        ? ' · Tarjeta'
                        : ''}
                    {o.saveCard ? ' · guarda la tarjeta' : ''}
                  </p>
                </div>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2">
                    <Pill tone={STATUS_TONE[o.status]}>{REDSYS_ORDER_STATUS_LABELS[o.status]}</Pill>
                    <span className="text-xs text-muted-foreground">
                      {formatDateTime(o.createdAt)}
                    </span>
                  </p>
                  {o.outcome ? <p className="text-xs text-muted-foreground">{o.outcome}</p> : null}
                  {o.notifiedAt ? (
                    <p className="text-xs text-muted-foreground">
                      Aviso del banco: {formatDateTime(o.notifiedAt)}
                      {o.dsResponse && /^\d{4}$/.test(o.dsResponse) ? ` (${o.dsResponse})` : ''}
                    </p>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        {orders.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            disabled={orders.isFetchingNextPage}
            onClick={() => void orders.fetchNextPage()}
          >
            {orders.isFetchingNextPage ? <Loader2 className="mr-1 size-4 animate-spin" /> : null}
            Cargar más
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
